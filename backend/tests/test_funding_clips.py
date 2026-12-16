"""Pinned external financing excerpts: use only the suite's disposable PG."""
import copy
import json
import socket
import uuid

import pytest

from backend.db import Jsonb, connection
import scripts.import_funding_clips as clips


def add_company(conn, website='https://www.vitaura.cn/'):
    cid = uuid.uuid4()
    conn.execute('''INSERT INTO companies(id,slug,name_zh,name_en,track,region,official_website,priority)
      VALUES(%s,'vitaura','百曜科技','Vitaura','AI与模型数据','中国',%s,'P0')''', (cid, website))
    return cid


def counts(conn):
    return {table: conn.execute('SELECT count(*) AS n FROM ' + table).fetchone()['n']
            for table in ['companies', 'sources', 'raw_items', 'verification_reviews', 'industry_candidates',
                          'events', 'relations', 'seed_imports', 'audit_log']}


def write_manifest(tmp_path, data):
    path = tmp_path / 'clips.json'
    path.write_text(json.dumps(data, ensure_ascii=False))
    return path


def test_sealed_manifest_exact_quote_dates_and_transport():
    data, checksum = clips.load_manifest()
    assert len(checksum) == 64
    by_key = {c['clip_key']: c for c in data['clips']}
    assert by_key['sina-20261214']['published_at'] == '2026-12-14T16:56:00+08:00'
    assert by_key['ncsti-20260610']['published_at'] == '2026-06-10T10:32:15+08:00'
    assert by_key['sina-20261214']['excerpt'].count('。') == 1
    assert by_key['ncsti-20260610']['excerpt'].count('。') == 2
    assert by_key['ncsti-20260610']['excerpt'].endswith('老股东峰瑞资本与BV百度风投追加投资。')
    assert all(c['observed_at'].startswith('2026-12-16T08:46:') for c in data['clips'])
    assert all(c['publisher'] in ('新浪科技', '国际科技创新中心·转载') for c in data['clips'])


@pytest.mark.parametrize('change', [
    lambda d: d['company'].update(slug='baidu'),
    lambda d: d['company'].update(official_website='https://vitaura.example/'),
    lambda d: d['clips'][0].update(url='https://finance.sina.com.cn/another.shtml'),
    lambda d: d['clips'][0].update(url='https://evil.example/doc-inkeaxam4658504.shtml'),
    lambda d: d['clips'][0].update(published_on='2026-12-15'),
    lambda d: d['clips'][0].update(body_sha256='0' * 64),
    lambda d: d['clips'][0].update(excerpt='融资金额近2亿元。'),
    lambda d: d['clips'][0].update(official_company_source=True),
    lambda d: d['clips'][0].update(adapter='official_html', enabled=True),
    lambda d: d['clips'][0].update(cloud_runtime_enabled=True),
    lambda d: d['clips'][0].update(topic_ids=[]),
    lambda d: d.update(clips=d['clips'][:1]),
])
def test_tampering_is_rejected_before_database(tmp_path, change):
    data, _ = clips.load_manifest()
    data = copy.deepcopy(data)
    change(data)
    with pytest.raises(ValueError):
        clips.import_clips(None, write_manifest(tmp_path, data))


def test_default_cli_is_offline_and_does_not_load_credentials(monkeypatch, capsys):
    import scripts.manage as manage
    monkeypatch.setattr('sys.argv', ['import_funding_clips.py'])
    monkeypatch.setattr(manage, 'load_env', lambda: pytest.fail('Dry run loaded credentials'))
    monkeypatch.setattr(clips, 'connection', lambda: pytest.fail('Dry run connected to DB'))
    monkeypatch.setattr(socket, 'create_connection', lambda *a, **k: pytest.fail('Dry run used network'))
    clips.main()
    result = json.loads(capsys.readouterr().out)
    assert result['status'] == 'dry_run'
    assert not result['loads_credentials'] and not result['uses_network']
    assert not result['writes_raw_records'] and not result['writes_events'] and not result['writes_relationships']


def test_remote_apply_requires_explicit_permission(monkeypatch):
    import scripts.manage as manage
    monkeypatch.setattr('sys.argv', ['import_funding_clips.py', '--apply'])
    monkeypatch.setattr(manage, 'load_env', lambda: None)
    # A URL's local hostname cannot mask an overriding remote host query.
    monkeypatch.setenv('DATABASE_URL', 'postgresql://localhost/bioai?host=remote.example')
    monkeypatch.setattr(clips, 'connection', lambda: pytest.fail('Remote apply reached DB'))
    with pytest.raises(ValueError, match='--apply --allow-remote'):
        clips.main()


def test_import_only_adds_disabled_external_sources_raw_quotes_and_pending_candidates():
    data, _ = clips.load_manifest()
    with connection() as conn:
        cid = add_company(conn)
        before = counts(conn)
        result = clips.import_clips(conn)
        assert result['sources_created'] == result['raw_records_created'] == result['candidates_created'] == 2
        after = counts(conn)
        assert after['companies'] == before['companies']
        assert after['events'] == before['events'] and after['relations'] == before['relations']
        sources = conn.execute("SELECT * FROM sources WHERE source_type='funding_clip' ORDER BY registry_key").fetchall()
        assert len(sources) == 2
        for source in sources:
            assert source['company_id'] == cid and source['verified'] and source['verification_status'] == 'verified'
            assert not source['enabled'] and source['adapter'] == 'unsupported' and source['next_poll_at'] is None
            assert source['config']['cloud_runtime_enabled'] is False
            assert source['config']['official_industry_source'] is False
            assert source['config']['official_company_source'] is False
        rows = conn.execute('''SELECT r.*,q.status,q.suggested_type FROM raw_items r
          JOIN industry_candidates q ON q.raw_item_id=r.id WHERE r.source_id=ANY(%s)''',
          ([s['id'] for s in sources],)).fetchall()
        by_url = {c['url']: c for c in data['clips']}
        for row in rows:
            clip = by_url[row['canonical_url']]
            assert row['title'] == clip['title'] and row['content_text'] == clip['excerpt']
            assert row['status'] == 'pending' and row['suggested_type'] == 'funding'
            assert row['published_at'] == clips.stamp(clip['published_at'])
            assert row['fetched_at'] == clips.stamp(clip['observed_at'])
            payload = row['raw_payload']
            assert payload['retained_evidence_span'] == {'start': 0, 'end': len(clip['excerpt'])}
            assert payload['content_is_full_text'] is False and payload['official_company_source'] is False
            assert payload['industry_classification']['relevant'] and payload['industry_classification']['ai_related']
            assert payload['classification']['topic_ids'] == ['virtual-cell']
            assert payload['original_http_observation']['body_sha256'] == clip['body_sha256']
        reviews = conn.execute('SELECT * FROM verification_reviews WHERE reviewer=%s', (clips.ACTOR,)).fetchall()
        assert len(reviews) == 2 and all(r['method'] == 'manual_review' for r in reviews)
        assert all(json.loads(r['evidence_text'])['company_official_source'] is False for r in reviews)
        assert clips.import_clips(conn)['status'] == 'already_imported'
        assert counts(conn) == after


def test_rerun_preserves_source_rejection_raw_edits_and_dismissed_candidate():
    sina_url = clips.load_manifest()[0]['clips'][0]['url']
    with connection() as conn:
        add_company(conn)
        clips.import_clips(conn)
        conn.execute("UPDATE sources SET verified=false,verification_status='rejected',name='Operator title' WHERE registry_key=%s",
                     ('vitaura-funding-clip-sina-20261214',))
        conn.execute("UPDATE industry_candidates SET status='dismissed' WHERE canonical_url=%s", (sina_url,))
        conn.execute("UPDATE raw_items SET title='Operator correction' WHERE canonical_url=%s", (sina_url,))
        before = counts(conn)
        assert clips.import_clips(conn)['status'] == 'already_imported'
        assert counts(conn) == before
        assert conn.execute("SELECT name,verified FROM sources WHERE registry_key=%s", ('vitaura-funding-clip-sina-20261214',)).fetchone() == {'name': 'Operator title', 'verified': False}
        assert conn.execute("SELECT status FROM industry_candidates WHERE canonical_url=%s", (sina_url,)).fetchone()['status'] == 'dismissed'
        assert conn.execute("SELECT title FROM raw_items WHERE canonical_url=%s", (sina_url,)).fetchone()['title'] == 'Operator correction'


def test_first_import_rejected_source_rolls_back_other_insertions():
    with connection() as conn:
        cid = add_company(conn)
        # Reject the second source, after the first clip would have been inserted.
        clip = clips.load_manifest()[0]['clips'][1]
        conn.execute('''INSERT INTO sources(id,company_id,registry_key,name,source_type,url,poll_profile,verification_status)
          VALUES(%s,%s,%s,'Rejected clip','funding_clip',%s,'P0','rejected')''',
          (uuid.uuid4(), cid, clip['registry_key'], clip['url']))
        before = counts(conn)
        with pytest.raises(ValueError, match='source rejection'):
            clips.import_clips(conn)
        assert counts(conn) == before


@pytest.mark.parametrize('website', [None, 'https://www.bio-compass.ai/', 'https://other.example/'])
def test_existing_company_identity_is_required(website):
    with connection() as conn:
        add_company(conn, website)
        before = counts(conn)
        with pytest.raises(ValueError, match='existing|Existing Vitaura'):
            clips.import_clips(conn)
        assert counts(conn) == before


def test_audit_failure_rolls_back_whole_clip_import(monkeypatch):
    with connection() as conn:
        add_company(conn)
        before = counts(conn)
        original = clips.audit
        def fail(conn, actor, action, kind, entity_id, before=None, after=None):
            if action == 'import_pending_funding_clip':
                raise RuntimeError('Injected clip audit failure')
            return original(conn, actor, action, kind, entity_id, before=before, after=after)
        monkeypatch.setattr(clips, 'audit', fail)
        with pytest.raises(RuntimeError, match='Injected clip audit failure'):
            clips.import_clips(conn)
        assert counts(conn) == before


def test_public_release_does_not_need_private_html(tmp_path, monkeypatch):
    monkeypatch.setattr(clips, 'ROOT', tmp_path)
    data, checksum = clips.load_manifest()
    assert len(data['clips']) == 2 and checksum == clips.MANIFEST_SHA256
    with pytest.raises(ValueError, match='Incomplete HTTP snapshot'):
        clips.load_manifest(require_captures=True)
