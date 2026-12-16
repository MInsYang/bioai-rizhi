"""Funding facts: fixtures and assertions only, never a real upstream or DB."""
import concurrent.futures
import copy
import datetime as dt
import hashlib
import json
import os
import psycopg
from psycopg.rows import dict_row
from psycopg.pq import TransactionStatus
import socket
import uuid

from fastapi.testclient import TestClient
import pytest

from backend.app import app
from backend.db import connection, Jsonb
from backend.identity import normalize
import scripts.import_funding_relations as funding

client = TestClient(app)
TABLES = ('companies','company_aliases','sources','raw_items','events','event_evidence',
          'event_entities','relations','industry_candidates','seed_imports','audit_log')


@pytest.fixture(autouse=True)
def funding_event_isolation(reset_data):
    # The shared reset truncates source/company FKs; generic event endpoints
    # deliberately have no company FK and therefore need explicit isolation.
    with connection() as conn: conn.execute('TRUNCATE events CASCADE')
    yield
    with connection() as conn: conn.execute('TRUNCATE events CASCADE')


def counts(conn):
    return {t: conn.execute('SELECT count(*) n FROM ' + t).fetchone()['n'] for t in TABLES}


def seed_existing_records(conn):
    """Synthetic prior records from the reviewed facts, in a disposable DB only."""
    data, _ = funding.load_manifest()
    entities = {e['slug']: e for e in data['entities']}
    for source in data['sources']:
        company = conn.execute('SELECT id FROM companies WHERE slug=%s', (source['company_slug'],)).fetchone()
        if not company:
            entity = entities[source['company_slug']]
            company = {'id': uuid.uuid4()}
            conn.execute('''INSERT INTO companies(id,slug,name_zh,name_en,track,priority)
                VALUES(%s,%s,%s,%s,'生物医药','P0')''',
                (company['id'], entity['slug'], entity['name_zh'], entity['name_en']))
        row = conn.execute('SELECT id FROM sources WHERE registry_key=%s', (source['registry_key'],)).fetchone()
        if not row:
            row = {'id': uuid.uuid4()}
            conn.execute('''INSERT INTO sources(id,company_id,registry_key,name,source_type,url,poll_profile,
                verified,verification_status,enabled,config) VALUES(%s,%s,%s,%s,%s,%s,'P0',true,'verified',false,%s)''',
                (row['id'], company['id'], source['registry_key'], source['publisher'], source['source_type'],
                 source['url'], Jsonb({'fixture': True, 'cloud_runtime_enabled': False})))
        # Prior clips have shorter factual lists. Official records have the saved
        # quote already; this exercises both append and preserve paths.
        content = source.get('prior_excerpt', source['excerpt'])
        raw_id = uuid.uuid4()
        conn.execute('''INSERT INTO raw_items(id,source_id,external_id,canonical_url,title,published_at,fetched_at,
            content_text,content_hash,raw_payload) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)''',
            (raw_id, row['id'], 'fixture:' + source['key'], source['url'], source['title'],
             funding.stamp(source['published_at']), funding.stamp(source['observed_at']) - dt.timedelta(hours=1),
             content, hashlib.sha256(('fixture:' + source['key']).encode()).hexdigest(),
             Jsonb({'classification': {'in_scope': True}, 'industry_classification': {'relevant': True, 'event_types': ['funding']},
                    'content_level': 'short_excerpt'})))
        conn.execute("INSERT INTO industry_candidates(raw_item_id,canonical_url,suggested_type,status) VALUES(%s,%s,'funding','pending')",(raw_id,source['url']))
    return data


def existing_event(conn, round_key='isomorphic-2026-05-b', status='approved', stage=None):
    data, _ = funding.load_manifest(); item = next(r for r in data['rounds'] if r['key'] == round_key)
    source = next(s for s in data['sources'] if s['key'] == item['source_keys'][0])
    raw = conn.execute('SELECT * FROM raw_items WHERE canonical_url=%s', (source['url'],)).fetchone()
    cid = conn.execute('SELECT id FROM companies WHERE slug=%s', (item['recipient_slug'],)).fetchone()['id']
    eid = uuid.uuid4()
    conn.execute('''INSERT INTO events(id,event_type,title,summary,published_at,confidence,review_status,details)
        VALUES(%s,'funding','Operator approved title','Operator summary',%s,0.800,%s,%s)''',
        (eid, funding.stamp(item['published_at']), status,
         Jsonb({'stage': item['stage'] if stage is None else stage, 'amount': item['amount'], 'operator_note': 'keep'})))
    conn.execute("INSERT INTO event_entities VALUES(%s,'company',%s,'recipient')", (eid, cid))
    conn.execute('INSERT INTO event_evidence VALUES(%s,%s,%s,0,%s)', (eid, raw['id'], raw['content_text'], len(raw['content_text'])))
    return eid


def test_reviewed_inventory_deduplicates_rounds_and_keeps_evidence_boundaries():
    data, checksum = funding.load_manifest()
    assert checksum == funding.MANIFEST_SHA256
    assert (len(data['inventory']), len(data['sources']), len(data['rounds']), data['metadata']['relation_count']) == (20,16,15,99)
    assert len({r['key'] for r in data['rounds'] if r['investors']}) == 14
    by_key = {r['key']: r for r in data['rounds']}
    assert len(by_key['isomorphic-2026-05-b']['source_keys']) == 2
    assert by_key['moleculemind-2026-06-a-series']['amount'] == ''
    assert by_key['moleculemind-2026-06-a-series']['amount_basis'] == 'cumulative_not_round'
    combined = by_key['vitaura-2026-12-combined']
    assert combined['individual_rounds_unresolved'] and combined['disclosed_round_count'] == 2
    assert '合并' in combined['amount'] and len(combined['investors']) == 5
    assert len(by_key['vitaura-2026-06-undisclosed']['investors']) == 5
    assert not by_key['insilico-2025-03-e']['investors']
    names = {p['evidence_name'] for r in data['rounds'] for p in r['investors']}
    assert {'凯乘资本','明德资本','点石资本','NVIDIA','Value Partners Group','ADIA'}.isdisjoint(names)
    assert {'NVentures','Alphabet','GV','CapitalG','Sequoia Capital','红杉中国'} <= names
    assert all(p['role'] == 'participant' for p in by_key['meta-2026-12-a2']['investors'])
    assert len([x for x in data['inventory'] if x['disposition'] != 'reviewed_group']) == 4
    assert not any('snapshot' in s for s in data['sources'])
    for source in data['sources']:
        if any('\u4e00' <= c <= '\u9fff' for c in source['excerpt']):
            assert sum(len(q) for q in source['excerpt_spans']) <= 180
        else:
            assert sum(len(q.split()) for q in source['excerpt_spans']) <= 25
        assert set(source['investor_facts']) == {n for context in source['fact_contexts'] for n in context['investor_names']}


def test_changed_manifest_fails_before_database(tmp_path):
    data, _ = funding.load_manifest(); data = copy.deepcopy(data)
    data['rounds'][0]['investors'][0]['evidence_name'] = 'Invented Investor'
    path = tmp_path/'unreviewed.json'; path.write_text(json.dumps(data))
    with pytest.raises(ValueError, match='Pinned funding relations manifest'):
        funding.import_relations(None, path)


def test_cli_is_offline_and_cannot_apply(monkeypatch, capsys):
    import scripts.manage as manage
    monkeypatch.setattr(manage, 'load_env', lambda: pytest.fail('CLI loaded credentials'))
    monkeypatch.setattr(socket, 'create_connection', lambda *a, **k: pytest.fail('CLI connected'))
    monkeypatch.setattr(funding, 'import_relations', lambda *a, **k: pytest.fail('CLI wrote database'))
    monkeypatch.setattr('sys.argv', ['import_funding_relations.py'])
    funding.main(); result = json.loads(capsys.readouterr().out)
    assert result['investment_relations_planned'] == 99
    assert not any(result[k] for k in ('writes_database','loads_credentials','uses_network','changes_source_verification','enables_sources'))
    monkeypatch.setattr('sys.argv', ['import_funding_relations.py','--apply'])
    with pytest.raises(SystemExit): funding.main()


def test_import_is_idempotent_preserves_sources_directory_and_old_raw_and_public_graph():
    with connection() as conn:
        data = seed_existing_records(conn)
        wall_before = conn.execute('SELECT count(*) n FROM companies WHERE include_in_company_wall').fetchone()['n']
        sources_before = conn.execute('SELECT * FROM sources ORDER BY id').fetchall()
        raw_before = conn.execute('SELECT * FROM raw_items ORDER BY id').fetchall()
        queue_before = conn.execute('SELECT * FROM industry_candidates ORDER BY id').fetchall()
        result = funding.import_relations(conn)
        assert result['events_created'] == 15 and result['relations_created'] == 99
        assert result['directory_entries_added'] == result['sources_changed'] == result['candidates_changed'] == 0
        assert result['raw_evidence_created'] > 0
        assert conn.execute('SELECT count(*) n FROM companies WHERE include_in_company_wall').fetchone()['n'] == wall_before
        assert conn.execute('SELECT * FROM sources ORDER BY id').fetchall() == sources_before
        assert conn.execute('SELECT * FROM industry_candidates ORDER BY id').fetchall() == queue_before
        assert conn.execute('SELECT * FROM raw_items WHERE id=ANY(%s) ORDER BY id', ([r['id'] for r in raw_before],)).fetchall() == raw_before
        assert conn.execute('SELECT count(*) n FROM public_events WHERE extraction_version=%s', (funding.VERSION,)).fetchone()['n'] == 15
        assert conn.execute("SELECT count(*) n FROM events WHERE extraction_version=%s AND occurred_at IS NOT NULL", (funding.VERSION,)).fetchone()['n'] == 0
        before = counts(conn)
        assert funding.import_relations(conn)['status'] == 'already_imported' and counts(conn) == before
    graph = client.get('/api/graph', params={'predicate':'invests_in','days':0}).json()
    assert len(graph['edges']) == 99
    named = {n['id']: n for n in graph['nodes']}
    for edge in graph['edges']:
        assert edge['event_type'] == 'funding' and edge['evidence_count'] >= 1
        assert edge['subject_id'] != edge['object_id'] and edge['object_id'] in named
        assert named[edge['object_id']]['slug'] != 'xtalpi'
    baiyao = client.get('/api/graph',params={'predicate':'invests_in','days':0,'q':'百曜'}).json()
    assert len(baiyao['edges']) == 10
    iso_b = client.get('/api/graph',params={'predicate':'invests_in','days':0,'q':'Isomorphic','start':'2026-05-12','end':'2026-05-12'}).json()
    assert len(iso_b['edges']) == 7 and len({e['event_id'] for e in iso_b['edges']}) == 1
    assert all(e['evidence_count'] >= 2 for e in iso_b['edges'])
    records = client.get('/api/records', params={'industry_event':'funding','academic':'false','days':0,'limit':100}).json()
    assert records['total'] == 16
    assert all(len(r['funding_event_ids']) == 1 for r in records['items'])


@pytest.mark.parametrize('blocking', ['withdrawn_source','dismissed_candidate','corrected_title','scope_excluded'])
def test_editorial_withdrawals_and_corrections_abort_before_first_write(blocking):
    with connection() as conn:
        data = seed_existing_records(conn); source = data['sources'][-1]
        raw = conn.execute('SELECT * FROM raw_items WHERE canonical_url=%s', (source['url'],)).fetchone()
        if blocking == 'withdrawn_source':
            conn.execute("UPDATE sources SET verified=false,verification_status='rejected' WHERE id=%s", (raw['source_id'],))
        elif blocking == 'dismissed_candidate':
            conn.execute("UPDATE industry_candidates SET status='dismissed' WHERE canonical_url=%s",(source['url'],))
        elif blocking == 'corrected_title':
            conn.execute("UPDATE raw_items SET title='Operator corrected title' WHERE id=%s",(raw['id'],))
        else:
            conn.execute("UPDATE raw_items SET raw_payload=%s WHERE id=%s",(Jsonb({'classification':{'in_scope':False}}),raw['id']))
        before = counts(conn)
        with pytest.raises(ValueError): funding.import_relations(conn)
        assert counts(conn) == before


def test_existing_approved_round_is_reused_without_overwriting_operator_fields():
    with connection() as conn:
        seed_existing_records(conn); eid = existing_event(conn)
        prior = conn.execute('SELECT * FROM events WHERE id=%s',(eid,)).fetchone()
        result = funding.import_relations(conn)
        assert result['events_created'] == 14 and result['events_reused'] == 1
        assert conn.execute('SELECT * FROM events WHERE id=%s',(eid,)).fetchone() == prior
        assert conn.execute('SELECT count(*) n FROM relations WHERE event_id=%s',(eid,)).fetchone()['n'] == 7
        assert conn.execute('SELECT count(*) n FROM public_events').fetchone()['n'] == 15


@pytest.mark.parametrize('status,stage', [('pending',None),('rejected',None),('approved','Series A')])
def test_existing_unpublished_or_conflicting_round_preserved(status, stage):
    with connection() as conn:
        seed_existing_records(conn); eid = existing_event(conn,status=status,stage=stage)
        before = counts(conn)
        with pytest.raises(ValueError): funding.import_relations(conn)
        assert counts(conn) == before
        assert conn.execute('SELECT review_status FROM events WHERE id=%s',(eid,)).fetchone()['review_status'] == status


def test_ambiguous_investor_alias_cannot_create_or_merge_identity():
    with connection() as conn:
        seed_existing_records(conn)
        owners = conn.execute('SELECT id FROM companies LIMIT 2').fetchall()
        for owner in owners:
            conn.execute("INSERT INTO company_aliases(company_id,alias,normalized,alias_type,verification_status) VALUES(%s,'Thrive Capital',%s,'alias','manual_reviewed')",(owner['id'],normalize('Thrive Capital')))
        before = counts(conn)
        with pytest.raises(ValueError,match='Ambiguous|identity conflict'): funding.import_relations(conn)
        assert counts(conn) == before


def test_caller_rollback_and_audit_failure_are_atomic(monkeypatch):
    with connection() as conn:
        seed_existing_records(conn); before = counts(conn)
        with pytest.raises(RuntimeError,match='caller abort'):
            with conn.transaction():
                assert funding.import_relations(conn)['relations_created'] == 99
                raise RuntimeError('caller abort')
        assert counts(conn) == before
        def fail(*a,**k): raise RuntimeError('injected audit failure')
        monkeypatch.setattr(funding,'audit',fail)
        with pytest.raises(RuntimeError,match='injected audit failure'): funding.import_relations(conn)
        assert counts(conn) == before


def test_pinned_rerun_never_reinstates_operator_changes():
    with connection() as conn:
        seed_existing_records(conn); funding.import_relations(conn)
        conn.execute("UPDATE events SET review_status='pending',title='Operator correction' WHERE extraction_version=%s",(funding.VERSION,))
        conn.execute('DELETE FROM relations WHERE event_id IN (SELECT id FROM events WHERE extraction_version=%s)',(funding.VERSION,))
        before = counts(conn)
        assert funding.import_relations(conn)['status'] == 'already_imported'
        assert counts(conn) == before
        assert conn.execute('SELECT count(*) n FROM public_events').fetchone()['n'] == 0


def test_revoking_one_source_hides_only_its_unbacked_events_and_graph():
    with connection() as conn:
        data = seed_existing_records(conn); funding.import_relations(conn)
        conn.execute("UPDATE sources SET verified=false,verification_status='rejected' WHERE registry_key='vitaura-funding-clip-sina-20261214'")
    graph = client.get('/api/graph',params={'predicate':'invests_in','days':0,'q':'百曜'}).json()
    assert len(graph['edges']) == 5
    assert all('6月' in e['title'] or '新一轮' in e['title'] for e in graph['edges'])
    with connection() as conn:
        # Isomorphic B has two independent saved versions; one source registry
        # backs both here, so invalidating one evidence span still leaves one.
        eid = funding.stable('event','isomorphic-2026-05-b')
        row = conn.execute('SELECT * FROM event_evidence WHERE event_id=%s LIMIT 1',(eid,)).fetchone()
        conn.execute("UPDATE event_evidence SET evidence_text='No longer an exact quote' WHERE event_id=%s AND raw_item_id=%s",(eid,row['raw_item_id']))
        assert conn.execute('SELECT evidence_count FROM public_events WHERE id=%s',(eid,)).fetchone()['evidence_count'] >= 1


def test_concurrent_imports_serialize_to_one_receipt():
    with connection() as conn: seed_existing_records(conn)
    def apply_once():
        with connection() as conn: return funding.import_relations(conn)['status']
    with concurrent.futures.ThreadPoolExecutor(max_workers=2) as pool:
        statuses = list(pool.map(lambda _:apply_once(),range(2)))
    assert sorted(statuses) == ['already_imported','imported']
    with connection() as conn:
        assert conn.execute('SELECT count(*) n FROM relations').fetchone()['n'] == 99
        assert conn.execute('SELECT count(*) n FROM seed_imports WHERE filename=%s',(funding.DEFAULT_MANIFEST.name,)).fetchone()['n'] == 1


def test_private_fact_clause_verification_detects_tampering(tmp_path):
    text='Funding closed. Explicit participants Alpha Capital and Beta Fund.'
    payload=('<html><body>'+text+'</body></html>').encode()
    body=tmp_path/'capture.html'; body.write_bytes(payload)
    source={'key':'synthetic','body_sha256':hashlib.sha256(payload).hexdigest(),
            'excerpt_spans':['Funding closed.'], 'fact_contexts':[
            {'normalized_start':16,'normalized_end':len(text),'context_sha256':hashlib.sha256(text[16:].encode()).hexdigest(),
             'investor_names':['Alpha Capital','Beta Fund']}]}
    index={'synthetic':{'path':'capture.html','body_sha256':source['body_sha256'],
                       'normalized_sha256':hashlib.sha256(text.encode()).hexdigest()}}
    path=tmp_path/'index.json';path.write_text(json.dumps(index))
    assert funding.verify_captures({'sources':[source]},path,root=tmp_path)==1
    source['fact_contexts'][0]['context_sha256']='0'*64
    with pytest.raises(ValueError,match='clause hash mismatch'):
        funding.verify_captures({'sources':[source]},path,root=tmp_path)


def test_preexisting_duplicate_same_round_events_abort_without_collapsing_history():
    with connection() as conn:
        seed_existing_records(conn);existing_event(conn);existing_event(conn)
        before=counts(conn)
        with pytest.raises(ValueError,match='Multiple existing funding events'):
            funding.import_relations(conn)
        assert counts(conn)==before


def test_idle_connection_never_commits_and_requires_non_autocommit():
    with connection() as conn:
        seed_existing_records(conn)
        before=counts(conn)
    conn=psycopg.connect(os.environ['DATABASE_URL'],row_factory=dict_row)
    try:
        assert conn.info.transaction_status==TransactionStatus.IDLE
        assert funding.import_relations(conn)['relations_created']==99
        assert conn.info.transaction_status==TransactionStatus.INTRANS
        conn.rollback()
    finally:conn.close()
    with connection() as conn:assert counts(conn)==before
    with psycopg.connect(os.environ['DATABASE_URL'],autocommit=True,row_factory=dict_row) as conn:
        with pytest.raises(ValueError,match='non-autocommit'):funding.import_relations(conn)
    with connection() as conn:assert counts(conn)==before


def test_later_original_versions_keep_event_links_without_fabricating_fetch_times():
    with connection() as conn:
        data=seed_existing_records(conn)
        for source in data['sources']:
            # A later feed fetch can have full prose rather than our disjoint
            # quote rendering. The original remains the public selected version.
            content=source.get('prior_excerpt',' '.join(source['excerpt_spans']))
            conn.execute('UPDATE raw_items SET content_text=%s,fetched_at=%s WHERE canonical_url=%s',
                (content,funding.stamp(source['observed_at'])+dt.timedelta(minutes=1),source['url']))
        before=conn.execute('SELECT id,content_text,fetched_at FROM raw_items ORDER BY id').fetchall()
        funding.import_relations(conn)
        assert conn.execute('SELECT id,content_text,fetched_at FROM raw_items WHERE id=ANY(%s) ORDER BY id',([r['id'] for r in before],)).fetchall()==before
    rows=client.get('/api/records',params={'industry_event':'funding','academic':'false','days':0,'limit':100}).json()['items']
    assert len(rows)==16 and all(len(r['funding_event_ids'])==1 for r in rows)
