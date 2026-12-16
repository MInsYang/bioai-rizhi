"""Pinned official-source BioGeometry facts; disposable fixtures only."""
import copy
import hashlib
import json
import socket
import uuid

from fastapi.testclient import TestClient
import pytest
from backend.app import app
from backend.db import connection, Jsonb
from backend.identity import normalize
from backend.tests.test_funding_relations import counts, seed_existing_records
import scripts.import_funding_relations as funding
import scripts.import_biogeometry_funding as supplement

client = TestClient(app)


@pytest.fixture(autouse=True)
def biogeometry_event_isolation(reset_data):
    with connection() as conn: conn.execute('TRUNCATE events CASCADE')
    yield
    with connection() as conn: conn.execute('TRUNCATE events CASCADE')


def seed_biogeometry(conn):
    data, _ = supplement.load_manifest()
    company = conn.execute("SELECT id FROM companies WHERE slug='biogeometry'").fetchone()
    if not company:
        company = {'id': uuid.uuid4()}
        conn.execute("INSERT INTO companies(id,slug,name_zh,name_en,track,priority) VALUES(%s,'biogeometry','百奥几何','BioGeometry','生物医药','P0')",(company['id'],))
    sid = uuid.uuid4()
    conn.execute("""INSERT INTO sources(id,company_id,registry_key,name,source_type,url,poll_profile,verified,
        verification_status,enabled,adapter,config) VALUES(%s,%s,'biogeometry-official-rss','BioGeometry official RSS',
        'rss','https://www.biogeom.com/zh/feed/','P0',true,'verified',false,'rss',%s)""",
        (sid, company['id'], Jsonb({'fixture':True,'cloud_runtime_enabled':False})))
    for source in data['sources']:
        rid = uuid.uuid4()
        conn.execute('''INSERT INTO raw_items(id,source_id,external_id,canonical_url,title,published_at,content_text,content_hash,raw_payload)
            VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s)''',
            (rid, sid, source['url'],source['url'],source['title'],funding.stamp(source['published_at']),source['excerpt'],
             hashlib.sha256(source['url'].encode()).hexdigest(),Jsonb({'classification':{'in_scope':True},
                'industry_classification':{'relevant':True,'event_types':['funding']},'content_level':'full_text'})))
        conn.execute("INSERT INTO industry_candidates(raw_item_id,canonical_url,suggested_type,status) VALUES(%s,%s,'funding','pending')",(rid,source['url']))
    return data, sid


def test_two_explicit_rounds_keep_cumulative_and_adviser_boundaries():
    data, checksum = supplement.load_manifest()
    assert checksum == supplement.MANIFEST_SHA256
    assert (len(data['inventory']),len(data['sources']),len(data['rounds']),data['metadata']['relation_count']) == (2,2,2,12)
    june, october = data['rounds']
    assert june['stage']=='战略融资' and june['amount']=='数亿元人民币' and len(june['investors'])==6
    assert october['stage']=='A+轮' and october['amount']=='' and october['amount_basis']=='cumulative_not_round'
    assert october['cumulative_amount']=='超1亿美元（A轮系列累计）' and len(october['investors'])==6
    assert [p['evidence_name'] for p in june['investors'][:4]]==['上海生物医药创新转化基金','国科投资','达晨财智','星连资本']
    assert all(p['role']=='co_lead' for p in june['investors'][:4])
    assert october['investors'][0]['evidence_name']=='国寿资本' and october['investors'][0]['role']=='lead'
    parties={p['evidence_name'] for r in data['rounds'] for p in r['investors']}
    assert '指数资本' not in parties and '指数人工智能产业创新基金' in parties
    assert '头部生物医药产业方' not in parties and october['unresolved_investors']
    entities={e['name_zh']:e for e in data['entities']}
    assert entities['上海生物医药创新转化基金']['slug']!=entities['上海生物医药基金']['slug']
    original,_=funding.load_manifest()
    assert original['metadata']['relation_count']==99 and len(original['rounds'])==15
    for name in ('星连资本','国方创投'):
        assert entities[name]['slug']==next(e['slug'] for e in original['entities'] if e['name_zh']==name)


def test_changed_supplement_pin_fails_before_database_and_original_pin_stays_independent(tmp_path):
    data,_=supplement.load_manifest();data=copy.deepcopy(data);data['rounds'][1]['amount']='1亿美元'
    path=tmp_path/'changed.json';path.write_text(json.dumps(data))
    with pytest.raises(ValueError,match='Pinned BioGeometry funding manifest'):supplement.import_relations(None,path)
    with pytest.raises(ValueError,match='Pinned funding relations manifest'):funding.load_manifest(supplement.DEFAULT_MANIFEST)
    assert funding.MANIFEST_SHA256=='2b20727238475fec0d77fadf2274b3d39f182f0c0bdb342f444158e578936967'


def test_supplement_cli_is_offline_and_has_no_apply_mode(monkeypatch,capsys):
    monkeypatch.setattr(socket,'create_connection',lambda *a,**k:pytest.fail('network access'))
    monkeypatch.setattr(supplement,'import_relations',lambda *a,**k:pytest.fail('DB import'))
    monkeypatch.setattr('sys.argv',['import_biogeometry_funding.py']);supplement.main()
    report=json.loads(capsys.readouterr().out)
    assert report['version']==supplement.VERSION and report['investment_relations_planned']==12
    assert not any(report[k] for k in ('writes_database','uses_network','loads_credentials','changes_source_verification','enables_sources'))
    monkeypatch.setattr('sys.argv',['import_biogeometry_funding.py','--apply'])
    with pytest.raises(SystemExit):supplement.main()


def test_import_reuses_formal_names_and_verified_aliases_and_keeps_original_receipt():
    with connection() as conn:
        seed_existing_records(conn);funding.import_relations(conn)
        data,sid=seed_biogeometry(conn)
        # A formal existing identity with a different slug is reused by exact
        # name; an independently verified alias is also reused, not overwritten.
        fortune=uuid.uuid4();china_life=uuid.uuid4()
        conn.execute("INSERT INTO companies(id,slug,name_zh,name_en,track,priority,include_in_company_wall) VALUES(%s,'existing-fortune','达晨财智','Existing Fortune','生物医药','P0',false)",(fortune,))
        conn.execute("INSERT INTO companies(id,slug,name_zh,name_en,track,priority,include_in_company_wall) VALUES(%s,'existing-insurance-investor','国寿资本正式主体','Existing insurer','生物医药','P0',false)",(china_life,))
        conn.execute("INSERT INTO company_aliases(company_id,alias,normalized,alias_type,verification_status) VALUES(%s,'国寿资本',%s,'name_zh','manual_reviewed')",(china_life,normalize('国寿资本')))
        before_wall=conn.execute('SELECT count(*) n FROM companies WHERE include_in_company_wall').fetchone()['n']
        sources=conn.execute('SELECT * FROM sources ORDER BY id').fetchall();queue=conn.execute('SELECT * FROM industry_candidates ORDER BY id').fetchall()
        old_ids={r['id'] for r in conn.execute('SELECT id FROM events').fetchall()}
        result=supplement.import_relations(conn)
        assert result['events_created']==2 and result['relations_created']==12 and result['entities_created']==7
        assert result['sources_changed']==result['candidates_changed']==result['directory_entries_added']==0
        assert conn.execute('SELECT count(*) n FROM companies WHERE include_in_company_wall').fetchone()['n']==before_wall
        assert conn.execute('SELECT * FROM sources ORDER BY id').fetchall()==sources
        assert conn.execute('SELECT * FROM industry_candidates ORDER BY id').fetchall()==queue
        assert old_ids <= {r['id'] for r in conn.execute('SELECT id FROM events').fetchall()}
        assert conn.execute("SELECT count(*) n FROM relations r JOIN events e ON e.id=r.event_id WHERE e.extraction_version=%s AND subject_id=%s",(supplement.VERSION,fortune)).fetchone()['n']==2
        assert conn.execute("SELECT count(*) n FROM relations r JOIN events e ON e.id=r.event_id WHERE e.extraction_version=%s AND subject_id=%s",(supplement.VERSION,china_life)).fetchone()['n']==1
        after=counts(conn);assert supplement.import_relations(conn)['status']=='already_imported'
        assert funding.import_relations(conn)['status']=='already_imported' and counts(conn)==after
        assert conn.execute("SELECT count(*) n FROM seed_imports WHERE filename IN (%s,%s)",(funding.DEFAULT_MANIFEST.name,supplement.DEFAULT_MANIFEST.name)).fetchone()['n']==2
        assert conn.execute('SELECT count(*) n FROM events WHERE extraction_version=%s AND occurred_at IS NOT NULL',(supplement.VERSION,)).fetchone()['n']==0
    graph=client.get('/api/graph',params={'predicate':'invests_in','days':0}).json()
    assert len(graph['edges'])==111 and len({e['event_id'] for e in graph['edges']})==16
    bio=client.get('/api/graph',params={'predicate':'invests_in','days':0,'q':'百奥几何'}).json()
    assert len(bio['edges'])==12 and len({e['event_id'] for e in bio['edges']})==2
    october=next(e for e in bio['edges'] if e['stage']=='A+轮');assert october['amount']==''
    records=client.get('/api/records',params={'industry_event':'funding','academic':'false','days':0,'limit':100}).json()
    own=[r for r in records['items'] if r['company_slug']=='biogeometry']
    assert len(own)==2 and all(r['funding_event_ids'] for r in own)


@pytest.mark.parametrize('failure',['withdrawn','dismissed','ambiguous'])
def test_existing_source_candidate_or_identity_gate_aborts_without_writes(failure):
    with connection() as conn:
        data,sid=seed_biogeometry(conn)
        if failure=='withdrawn':conn.execute("UPDATE sources SET verified=false,verification_status='pending' WHERE id=%s",(sid,))
        elif failure=='dismissed':conn.execute("UPDATE industry_candidates SET status='dismissed'")
        else:
            for index in range(2):
                cid=uuid.uuid4();conn.execute("INSERT INTO companies(id,slug,name_zh,name_en,track,priority) VALUES(%s,%s,'国寿资本',%s,'生物医药','P0')",(cid,'ambiguous-'+str(index),'Ambiguous '+str(index)))
        before=counts(conn)
        with pytest.raises(ValueError):supplement.import_relations(conn)
        assert counts(conn)==before


def test_failed_audit_and_caller_rollback_leave_no_partial_import(monkeypatch):
    with connection() as conn:
        seed_biogeometry(conn);before=counts(conn)
        monkeypatch.setattr(funding,'audit',lambda *a,**k:(_ for _ in ()).throw(RuntimeError('audit failed')))
        with pytest.raises(RuntimeError,match='audit failed'):supplement.import_relations(conn)
        assert counts(conn)==before
        monkeypatch.undo()
        with pytest.raises(RuntimeError,match='caller rollback'):
            with conn.transaction():
                supplement.import_relations(conn);raise RuntimeError('caller rollback')
        assert counts(conn)==before


def test_repeat_does_not_republish_operator_withdrawal():
    with connection() as conn:
        seed_biogeometry(conn);supplement.import_relations(conn)
        conn.execute("UPDATE events SET review_status='rejected' WHERE extraction_version=%s",(supplement.VERSION,))
        conn.execute('DELETE FROM relations');before=counts(conn)
        assert supplement.import_relations(conn)['status']=='already_imported' and counts(conn)==before
    graph=client.get('/api/graph',params={'predicate':'invests_in','days':0}).json()
    assert graph['edges']==[]
