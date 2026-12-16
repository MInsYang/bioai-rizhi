"""Financing sweep: offline evidence and the suite's disposable local PG only."""
import copy
import json
from pathlib import Path
import socket
import uuid

import pytest

from backend.db import Jsonb, connection
from backend.public_api import FUNDING_TITLE_PATTERN, FUNDING_NOISE_PATTERN
import scripts.import_finance_sweep as sweep


def counts(conn):
    return {table: conn.execute('SELECT count(*) AS n FROM ' + table).fetchone()['n']
            for table in ('companies', 'sources', 'raw_items', 'industry_candidates', 'events', 'relations',
                          'verification_reviews', 'seed_imports', 'audit_log')}


def test_pinned_metadata_matches_funding_and_preserves_cumulative_boundary():
    data, checksum = sweep.load_manifest()
    assert checksum == sweep.MANIFEST_SHA256 and len(data['clips']) == 8
    assert len(data['companies']) == 7
    assert {'genemind-biosciences', 'iambic-therapeutics'}.isdisjoint(c['company_slug'] for c in data['clips'])
    assert all(sweep.title_is_funding(c['title']) for c in data['clips'])
    molecule = next(c for c in data['clips'] if c['company_slug'] == 'moleculemind')
    assert molecule['amount_basis'] == 'cumulative_not_round' and '累计融资金额' in molecule['excerpt']
    assert molecule['interpretation_note'] and 'amount' not in molecule
    assert all(not any(k.startswith('snapshot') for k in c) for c in data['clips'])
    assert '<html' not in json.dumps(data).lower()


@pytest.mark.parametrize('field,value', [('body_sha256', '0' * 64), ('company_slug', 'xtalpi'),
                                         ('excerpt', 'invented financing'), ('published_on', '2026-12-16'),
                                         ('title', 'Routine investor relations conference')])
def test_changed_manifest_cannot_reach_database(tmp_path, field, value):
    data, _ = sweep.load_manifest()
    data = copy.deepcopy(data); data['clips'][0][field] = value
    altered = tmp_path / 'altered.json'; altered.write_text(json.dumps(data, ensure_ascii=False))
    with pytest.raises(ValueError, match='Pinned finance manifest'):
        sweep.import_sweep(None, altered)


def test_cli_never_fetches_or_loads_credentials(monkeypatch, capsys):
    import scripts.manage as manage
    monkeypatch.setattr('sys.argv', ['import_finance_sweep.py'])
    monkeypatch.setattr(manage, 'load_env', lambda: pytest.fail('Offline CLI loaded credentials'))
    monkeypatch.setattr(socket, 'create_connection', lambda *a, **kw: pytest.fail('Offline CLI connected'))
    monkeypatch.setattr(sweep, 'import_sweep', lambda *a, **kw: pytest.fail('Offline CLI applied writes'))
    sweep.main()
    result = json.loads(capsys.readouterr().out)
    assert result['clip_count'] == 8 and result['status'] == 'dry_run'
    assert not any(result[k] for k in ('loads_credentials', 'uses_network', 'writes_database', 'writes_events', 'writes_relationships'))


def test_private_captures_optional_and_missing_captures_fail(tmp_path):
    data, _ = sweep.load_manifest()
    with pytest.raises(ValueError, match='Private capture missing'):
        sweep.verify_captures(data, tmp_path)


def test_import_creates_only_sources_short_excerpts_and_pending_candidates():
    data, _ = sweep.load_manifest()
    with connection() as conn:
        before = counts(conn)
        result = sweep.import_sweep(conn)
        assert result['sources_created'] == result['raw_records_created'] == result['candidates_created'] == 8
        after = counts(conn)
        assert after['companies'] == before['companies'] and after['events'] == before['events'] and after['relations'] == before['relations']
        rows = conn.execute('''SELECT r.*,s.enabled,s.adapter,s.next_poll_at,s.verified,s.config,s.company_id,c.slug,q.status
          FROM raw_items r JOIN sources s ON s.id=r.source_id JOIN companies c ON c.id=s.company_id
          JOIN industry_candidates q ON q.raw_item_id=r.id WHERE s.config->>'manifest_version'=%s''', (sweep.VERSION,)).fetchall()
        assert len(rows) == 8
        by_url = {c['url']: c for c in data['clips']}
        for row in rows:
            clip = by_url[row['canonical_url']]
            assert row['slug'] == clip['company_slug'] and row['title'] == clip['title'] and row['content_text'] == clip['excerpt']
            assert row['published_at'] == sweep.stamp(clip['published_at']) and row['fetched_at'] == sweep.stamp(clip['observed_at'])
            assert row['verified'] and not row['enabled'] and row['adapter'] == 'unsupported' and row['next_poll_at'] is None
            assert row['config']['cloud_runtime_enabled'] is False
            assert row['config']['official_company_source'] == clip['is_official'] and row['status'] == 'pending'
            payload = row['raw_payload']
            assert not payload['content_is_full_text'] and payload['content_level'] == 'short_excerpt'
            assert payload['review_status'] == 'pending' and payload['amount_basis'] == clip['amount_basis']
            assert payload['original_http_observation']['body_sha256'] == clip['body_sha256']
            assert not any(k.startswith('snapshot') for k in payload['original_http_observation'])
            assert payload['retained_evidence_span'] == {'start': 0, 'end': len(clip['excerpt'])}
            assert 'amount' not in payload and 'investors' not in payload
        # The exact public read predicates must select every imported original title.
        visible = conn.execute('''SELECT count(*) AS n FROM public_resources r WHERE
          r.registry_key=ANY(%s) AND r.title ~* %s AND r.title !~* %s
          AND r.raw_payload->'industry_classification'->>'relevant'='true'
          AND r.raw_payload->>'content_level' IS DISTINCT FROM 'index_metadata' ''',
          ([c['registry_key'] for c in data['clips']], FUNDING_TITLE_PATTERN, FUNDING_NOISE_PATTERN)).fetchone()['n']
        assert visible == 8
        assert sweep.import_sweep(conn)['status'] == 'already_imported' and counts(conn) == after


def test_rerun_preserves_rejections_raw_corrections_and_dismissals():
    clip = sweep.load_manifest()[0]['clips'][0]
    with connection() as conn:
        sweep.import_sweep(conn)
        conn.execute("UPDATE sources SET name='Operator source',verified=false,verification_status='rejected' WHERE registry_key=%s", (clip['registry_key'],))
        conn.execute("UPDATE raw_items SET title='Operator correction' WHERE canonical_url=%s", (clip['url'],))
        conn.execute("UPDATE industry_candidates SET status='dismissed' WHERE canonical_url=%s", (clip['url'],))
        before = counts(conn)
        assert sweep.import_sweep(conn)['status'] == 'already_imported' and counts(conn) == before
        assert conn.execute('SELECT name,verification_status FROM sources WHERE registry_key=%s', (clip['registry_key'],)).fetchone() == {'name': 'Operator source', 'verification_status': 'rejected'}
        assert conn.execute('SELECT title FROM raw_items WHERE canonical_url=%s', (clip['url'],)).fetchone()['title'] == 'Operator correction'
        assert conn.execute('SELECT status FROM industry_candidates WHERE canonical_url=%s', (clip['url'],)).fetchone()['status'] == 'dismissed'


def test_existing_source_conflict_changes_nothing():
    clip = sweep.load_manifest()[0]['clips'][-1]
    with connection() as conn:
        cid = conn.execute('SELECT id FROM companies WHERE slug=%s', (clip['company_slug'],)).fetchone()['id']
        sid = uuid.uuid4()
        conn.execute('''INSERT INTO sources(id,company_id,registry_key,name,source_type,url,poll_profile,verification_status)
          VALUES(%s,%s,%s,'Operator source','funding_clip',%s,'P0','rejected')''', (sid, cid, clip['registry_key'], clip['url']))
        before = counts(conn)
        with pytest.raises(ValueError, match='Existing source conflict'):
            sweep.import_sweep(conn)
        assert counts(conn) == before
        assert conn.execute('SELECT name,verification_status FROM sources WHERE id=%s', (sid,)).fetchone() == {'name': 'Operator source', 'verification_status': 'rejected'}


def test_existing_raw_url_from_another_source_blocks_duplication():
    clip = sweep.load_manifest()[0]['clips'][-1]
    with connection() as conn:
        sid = conn.execute('SELECT s.id FROM sources s JOIN companies c ON c.id=s.company_id WHERE c.slug=%s LIMIT 1', (clip['company_slug'],)).fetchone()['id']
        rid = uuid.uuid4()
        conn.execute('''INSERT INTO raw_items(id,source_id,canonical_url,title,content_text,content_hash)
          VALUES(%s,%s,%s,'Operator record','Preserve me','existing-operator-hash')''', (rid, sid, clip['url']))
        before = counts(conn)
        with pytest.raises(ValueError, match='Existing raw URL conflict'):
            sweep.import_sweep(conn)
        assert counts(conn) == before
        assert conn.execute('SELECT title,content_text FROM raw_items WHERE id=%s', (rid,)).fetchone() == {'title': 'Operator record', 'content_text': 'Preserve me'}


def test_import_obeys_caller_rollback_and_does_not_commit():
    with connection() as conn:
        before = counts(conn)
        with pytest.raises(RuntimeError, match='caller abort'):
            with conn.transaction():
                assert sweep.import_sweep(conn)['raw_records_created'] == 8
                raise RuntimeError('caller abort')
        assert counts(conn) == before
        assert sweep.import_sweep(conn)['status'] == 'imported'


def test_audit_failure_rolls_back_whole_import(monkeypatch):
    with connection() as conn:
        before = counts(conn)
        def fail(*args, **kwargs):
            raise RuntimeError('injected audit failure')
        monkeypatch.setattr(sweep, 'audit', fail)
        with pytest.raises(RuntimeError, match='injected audit failure'):
            sweep.import_sweep(conn)
        assert counts(conn) == before


def test_company_identity_conflict_preserves_database():
    with connection() as conn:
        conn.execute("UPDATE companies SET official_website='https://operator-corrected.example/' WHERE slug='mindrank'")
        before = counts(conn)
        with pytest.raises(ValueError, match='Existing company identity mismatch: mindrank'):
            sweep.import_sweep(conn)
        assert counts(conn) == before
