"""Financing behavior tested only through the suite's disposable PostgreSQL."""
import uuid
from fastapi.testclient import TestClient
from backend.app import app
from backend.db import connection, Jsonb

client = TestClient(app)


def test_funding_title_evidence_gates_dates_and_pagination():
    positives = [
        '融资测试 甲公司完成超亿元Pre-A轮融资',
        '融资测试 一年融三轮！晶泰孵化企业耀速科技再获数千万战略投资',
        '融资测试 Isomorphic Labs secures $2.1 Billion funding to scale its AI drug design engine',
        '融资测试 Company raises $100 million',
        '融资测试 Company closes Series B round',
        '融资测试 Company announces investment round',
        '融资测试 Company completes IPO',
        '融资测试 百曜科技宣布完成连续两轮融资',
        '融资测试 百曜科技获近2亿元新融资，华控基金等参投',
        '融资测试 百曜科技获数千万战略投资，加速AI虚拟细胞产业落地',
        '融资测试 百曜科技完成数千万元新一轮融资',
    ]
    negatives = [
        '融资测试 Company investor relations financing update',
        '融资测试 Company financing conference',
        '融资测试 Company financing capital expenditure',
        '融资测试 甲公司宣布研发投资',
        '融资测试 甲公司获得亿元授信',
        '融资测试 Company secured funding credit facility',
        '融资测试 Company product update',
        '融资测试 甲公司宣布投资者关系会议',
        '融资测试 Company raises concerns over side effects',
        '融资测试 Company secures research grant funding',
        '融资测试 Product Series A model released',
    ]
    with connection() as c:
        company = c.execute("SELECT id FROM companies WHERE slug='seekgene'").fetchone()['id']
        sid = uuid.uuid4()
        c.execute("INSERT INTO sources(id,company_id,name,source_type,url,poll_profile,verified,verification_status) VALUES (%s,%s,'Funding fixture','rss','https://example.org/funding','P0',true,'verified')", (sid, company))

        def insert(title, payload=None, published='2026-12-12', fetched='2026-12-12'):
            rid = uuid.uuid4()
            # No funding classification is required, including for Isomorphic/晶泰.
            body = {'classification': {'in_scope': True, 'topic_ids': []}, 'industry_classification': {'relevant': True, 'event_types': ['other']}}
            body.update(payload or {})
            c.execute("INSERT INTO raw_items(id,source_id,external_id,title,canonical_url,published_at,fetched_at,content_text,content_hash,raw_payload) VALUES (%s,%s,%s,%s,%s,%s,%s,'Fixture financing announcement',%s,%s)", (rid, sid, str(rid), title, 'https://example.org/' + str(rid), published, fetched, str(rid), Jsonb(body)))
            return rid

        for title in positives: insert(title)
        for title in negatives: insert(title, {'industry_classification': {'relevant': True, 'event_types': ['funding']}})
        insert('融资测试 Hidden raises $1 million', {'classification': {'in_scope': False}})
        insert('融资测试 Hidden raises $2 million', {'industry_classification': {'relevant': False}})
        insert('融资测试 Scholarly raises $3 million', {'academic': {'status': 'indexed'}})
        insert('融资测试 Index raises $4 million', {'content_level': 'index_metadata'})
        insert('融资测试 Future raises $5 million', published='2027-01-01', fetched='2026-11-01')
        insert('融资测试 PartCo raises $6 million', published='2026-12-15T16:00:00Z', fetched='2026-12-16T01:00:00Z')
    params = dict(industry_event='funding', academic='false', days=0, start='2026-12-01', end='2026-12-15', q='融资测试', limit=3)
    result = client.get('/api/records', params=params)
    assert result.status_code == 200, result.text
    data = result.json()
    assert data['total'] == len(positives)
    assert len(data['items']) == 3
    assert all(row['industry_classification']['relevant'] for row in data['items'])
    assert all(row['funding_event_ids'] == [] for row in data['items'])
    pages = data['items'] + client.get('/api/records', params={**params, 'offset': 3, 'limit': 100}).json()['items']
    assert {row['title'] for row in pages} == set(positives)
    day = client.get('/api/records', params={**params, 'start':'2026-12-16','end':'2026-12-16'}).json()
    assert [r['title'] for r in day['items']] == ['融资测试 PartCo raises $6 million']
    assert client.get('/api/records', params={**params, 'start': '2026-12-16'}).status_code == 422
    with connection() as c:
        c.execute("UPDATE sources SET verified=false,verification_status='rejected' WHERE id=%s", (sid,))
    assert client.get('/api/records', params=params).json()['total'] == 0


def test_funding_company_names_and_confirmed_aliases_stay_record_scoped():
    from backend.identity import normalize
    with connection() as c:
        company, other = uuid.uuid4(), uuid.uuid4()
        c.execute("INSERT INTO companies(id,slug,name_zh,name_en,aliases,track,priority) VALUES(%s,'funding-vitaura-fixture','百曜（北京）科技有限公司','Vitaura','[\"JSON only alias\"]','生物医药','P0')", (company,))
        c.execute("INSERT INTO companies(id,slug,name_zh,name_en,parent_company_id,track,priority) VALUES(%s,'funding-other-fixture','其他公司','Other Company',%s,'生物医药','P0')", (other, company))
        for owner, alias, status in [(company, '百曜科技', 'manual_reviewed'), (company, 'Vitaura AI', 'verified'), (company, 'Unconfirmed Vitaura Alias', 'seed_unverified'), (company, 'Rejected Vitaura Alias', 'rejected'), (other, 'Vitaura', 'seed_unverified')]:
            c.execute("INSERT INTO company_aliases(company_id,alias,normalized,alias_type,verification_status) VALUES(%s,%s,%s,'alias',%s)", (owner, alias, normalize(alias), status))
        source, other_source, unlinked_source = uuid.uuid4(), uuid.uuid4(), uuid.uuid4()
        for sid, owner in [(source, company), (other_source, other), (unlinked_source, None)]:
            c.execute("INSERT INTO sources(id,company_id,name,source_type,url,poll_profile,verified,verification_status,enabled) VALUES(%s,%s,'Funding alias fixture','rss',%s,'P0',true,'verified',true)", (sid, owner, 'https://example.org/'+str(sid)))
        body = {'classification': {'in_scope': True, 'topic_ids': []}, 'industry_classification': {'relevant': True}}

        def insert(sid, title, published='2026-12-14', payload=None):
            rid = uuid.uuid4()
            c.execute("INSERT INTO raw_items(id,source_id,external_id,title,canonical_url,published_at,fetched_at,content_text,content_hash,raw_payload) VALUES(%s,%s,%s,%s,%s,%s,'2026-12-16','Synthetic financing evidence',%s,%s)", (rid, sid, str(rid), title, 'https://example.org/'+str(rid), published, str(rid), Jsonb(payload if payload is not None else body)))
            return str(rid)

        expected = {
            insert(source, '百曜科技获近2亿元新融资，华控基金等参投'),
            insert(source, '百曜科技获数千万战略投资，加速AI虚拟细胞产业落地', '2026-09-20'),
            insert(source, '百曜科技完成数千万元新一轮融资', '2026-06-10'),
            insert(source, 'Vitaura raises $20 million for AI drug discovery'),
        }
        insert(source, 'New laboratory product announcement')
        insert(source, 'Hidden company raises $50 million', payload={**body, 'classification': {'in_scope': False}})
        insert(source, 'Routine investor relations financing conference')
        insert(other_source, 'Other Company raises $9 million')
        insert(unlinked_source, 'Unlinked company raises $7 million', payload={**body, 'source_company_id': str(company)})
    params = dict(industry_event='funding', academic='false', days=0, limit=100)
    for q in ['百曜科技', 'Vitaura', 'VITAURA', '百曜（北京）科技有限公司', 'Vitaura AI']:
        response = client.get('/api/records', params={**params, 'q': q})
        assert response.status_code == 200, response.text
        result = response.json()
        assert result['total'] == len(expected), q
        assert {row['id'] for row in result['items']} == expected, q
    for q in ['Unconfirmed Vitaura Alias', 'Rejected Vitaura Alias', 'JSON only alias']:
        assert client.get('/api/records', params={**params, 'q': q}).json()['total'] == 0, q
    assert client.get('/api/records', params={**params, 'q': 'Vitaura', 'company': 'funding-other-fixture'}).json()['total'] == 0
    ordinary = client.get('/api/records', params={'q': '百曜科技', 'days': 0, 'limit': 100}).json()
    assert all(row['title'] != 'Vitaura raises $20 million for AI drug discovery' for row in ordinary['items'])
    with connection() as c:
        c.execute("UPDATE sources SET verified=false,verification_status='rejected' WHERE id=%s", (source,))
    assert client.get('/api/records', params={**params, 'q': 'Vitaura'}).json()['total'] == 0


def test_graph_predicate_precedes_limit_and_funding_links_use_only_public_events(request):
    with connection() as c:
        a = c.execute("SELECT id FROM companies WHERE slug='seekgene'").fetchone()['id']
        b = c.execute("SELECT id FROM companies WHERE slug='novogene'").fetchone()['id']
        sid, rid, eid, pending = [uuid.uuid4() for _ in range(4)]
        c.execute("INSERT INTO sources(id,company_id,name,source_type,url,poll_profile,verified,verification_status) VALUES (%s,%s,'Funding graph fixture','rss','https://example.org/funding-graph','P0',true,'verified')", (sid, a))
        c.execute("INSERT INTO raw_items(id,source_id,title,canonical_url,published_at,content_text,content_hash,raw_payload) VALUES (%s,%s,'Graph fixture raises $20 million','https://example.org/graph-funding',now(),'Explicit investment evidence','graph-fixture',%s)", (rid, sid, Jsonb({'industry_classification': {'relevant': True}})))
        for event_id, status in [(eid, 'approved'), (pending, 'pending')]:
            c.execute("INSERT INTO events(id,event_type,title,published_at,confidence,review_status,details) VALUES (%s,'funding','Graph fixture funding',now()-interval '1 day',0.9,%s,%s)", (event_id, status, Jsonb({'amount': '$20 million', 'stage': 'Series A'})))
            c.execute("INSERT INTO event_evidence(event_id,raw_item_id,evidence_text) VALUES (%s,%s,'Explicit investment evidence')", (event_id, rid))
            c.execute("INSERT INTO relations(id,subject_type,subject_id,predicate,object_type,object_id,event_id,confidence) VALUES (%s,'company',%s,'invests_in','company',%s,%s,0.9)", (uuid.uuid4(), a, b, event_id))
        # Newer unrelated edges exceed the cap, so filtering after LIMIT loses eid.
        others = [uuid.uuid4() for _ in range(301)]
        # Events do not belong to a source and survive the suite's source reset.
        def cleanup():
            with connection() as db:
                ids = ([eid, pending, *others],)
                db.execute("DELETE FROM relations WHERE event_id=ANY(%s)", ids)
                db.execute("DELETE FROM event_evidence WHERE event_id=ANY(%s)", ids)
                db.execute("DELETE FROM events WHERE id=ANY(%s)", ids)
        request.addfinalizer(cleanup)
        c.execute("INSERT INTO events(id,event_type,title,published_at,confidence,review_status) SELECT id,'partnership','Newer unrelated event',now(),0.9,'approved' FROM unnest(%s::uuid[]) AS id", (others,))
        c.execute("INSERT INTO event_evidence(event_id,raw_item_id,evidence_text) SELECT id,%s,'Explicit investment evidence' FROM unnest(%s::uuid[]) AS id", (rid, others))
        for other in others:
            c.execute("INSERT INTO relations(id,subject_type,subject_id,predicate,object_type,object_id,event_id,confidence) VALUES (%s,'company',%s,'collaborates_with','company',%s,%s,0.9)", (uuid.uuid4(), a, b, other))
    response = client.get('/api/graph', params={'predicate': 'invests_in', 'days': 0})
    assert response.status_code == 200, response.text
    edges = response.json()['edges']
    assert len(edges) == 1 and edges[0]['event_id'] == str(eid)
    assert edges[0]['event_type'] == 'funding'
    assert edges[0]['amount'] == '$20 million' and edges[0]['stage'] == 'Series A'
    assert len(client.get('/api/graph', params={'predicate': 'invests_in', 'days': 0, 'q': '寻因'}).json()['edges']) == 1
    assert len(client.get('/api/graph', params={'predicate': 'invests_in', 'days': 0, 'q': 'SeekGene'}).json()['edges']) == 1
    records = client.get('/api/records', params={'industry_event': 'funding', 'academic': 'false', 'days': 0, 'q': 'Graph fixture'}).json()
    assert records['total'] == 1
    assert records['items'][0]['funding_event_ids'] == [str(eid)]
    with connection() as c:
        c.execute("UPDATE events SET review_status='rejected' WHERE id=%s", (eid,))
    assert client.get('/api/graph', params={'predicate': 'invests_in', 'days': 0}).json()['edges'] == []
    assert client.get('/api/records', params={'industry_event': 'funding', 'academic': 'false', 'days': 0, 'q': 'Graph fixture'}).json()['items'][0]['funding_event_ids'] == []


def test_official_financing_titles_are_separate_and_never_substitute_collection_dates():
    with connection() as c:
        sid = uuid.uuid4()
        c.execute("""INSERT INTO sources(id,name,source_type,url,poll_profile,verified,verification_status)
        VALUES (%s,'Fixture','newsroom','https://example.test/news','P1',true,'verified')""", (sid,))
        for title in ['Sample raises $20M for research','Sample raises full-year guidance by $20M']:
            rid=uuid.uuid4()
            c.execute("""INSERT INTO raw_items(id,source_id,title,canonical_url,content_text,content_hash,raw_payload)
            VALUES (%s,%s,%s,%s,'',%s,%s)""",(rid,sid,title,'https://example.test/'+str(rid),rid.hex*2,
                Jsonb(dict(format='official_index',content_level='index_metadata',fulltext_status='not_fetched'))))
    params=dict(days=0,industry_event='funding_index',academic='false')
    assert client.get('/api/records',params=params).status_code == 422
    params['collection_mode']='index_metadata'
    rows=client.get('/api/records',params=params).json()['items']
    assert len(rows)==1 and not rows[0]['excerpt']
    assert client.get('/api/records',params={**params,'days':30}).json()['total']==0
    assert client.get('/api/records',params={'days':0,'industry_event':'funding'}).json()['total']==0
