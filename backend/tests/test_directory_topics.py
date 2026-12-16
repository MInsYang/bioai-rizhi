"""Directory tags describe official website areas or public source coverage, not capabilities."""
import uuid
import pytest
from fastapi.testclient import TestClient
from backend.app import app, DIRECTORY_TOPIC_IDS
from backend.db import connection, Jsonb

client=TestClient(app)


def company_fixture(directory_topics,focus=None):
    identifier=uuid.uuid4();slug='directory-topics-'+identifier.hex[:12]
    with connection() as conn:
        conn.execute("""INSERT INTO companies(id,slug,name_zh,name_en,track,region,priority,focus,notes,official_website,seed_payload)
          VALUES (%s,%s,'主题测试','','生物医药','美国','P0',%s,%s,'https://directory-topics.example/',%s)""",
          (identifier,slug,Jsonb(['DIRECTORY_FOCUS_NEEDLE'] if focus is None else focus),'Official notes <script>fixture</script>',Jsonb({'directory_topic_ids':directory_topics})))
    return identifier,slug


def record_fixture(company_id,topics,verified=True):
    source_id,record_id=uuid.uuid4(),uuid.uuid4()
    with connection() as conn:
        conn.execute("""INSERT INTO sources(id,company_id,name,source_type,url,poll_profile,verified,verification_status,adapter)
          VALUES (%s,%s,'DIRECTORY TOPIC FIXTURE','rss',%s,'P0',%s,%s,'rss')""",
          (source_id,company_id,'https://example.org/'+str(source_id),verified,'verified' if verified else 'pending'))
        conn.execute("""INSERT INTO raw_items(id,source_id,title,canonical_url,published_at,content_text,content_hash,raw_payload)
          VALUES (%s,%s,'DIRECTORY TOPIC FIXTURE',%s,now(),'Saved source text for directory topic coverage.',%s,%s)""",
          (record_id,source_id,'https://example.org/'+str(record_id),str(record_id),Jsonb({'classification':{'topic_ids':topics}})))
    return source_id


def test_directory_topics_union_public_records_and_verified_website_areas():
    company_id,slug=company_fixture(['organoid','organoid','unknown',42,{}])
    public_source=record_fixture(company_id,['virtual-cell','unknown'])
    record_fixture(company_id,['virtual-organ'],verified=False)
    record_fixture(company_id,{'drug-discovery':True})
    detail=client.get('/api/companies/'+slug).json()
    assert detail['topic_ids']==['organoid','virtual-cell']
    assert detail['notes']=='Official notes <script>fixture</script>'
    assert detail['official_website']=='https://directory-topics.example/'
    assert 'seed_payload' not in detail
    for topic in detail['topic_ids']:
        response=client.get('/api/companies',params={'q':'DIRECTORY_FOCUS_NEEDLE','topic':topic})
        assert response.status_code==200,response.text
        result=response.json()
        assert result['total']==1 and result['items'][0]['slug']==slug
        assert result['items'][0]['topic_ids']==detail['topic_ids']
    assert client.get('/api/companies',params={'q':'DIRECTORY_FOCUS_NEEDLE','topic_id':'organoid'}).json()['total']==1
    assert client.get('/api/companies',params={'q':'DIRECTORY_FOCUS_NEEDLE','topic':'virtual-organ'}).json()['total']==0
    assert client.get('/api/companies',params={'q':'DIRECTORY_FOCUS_NEEDLE','topic':'drug-discovery'}).json()['total']==0
    with connection() as conn:
        conn.execute("UPDATE sources SET verified=false,verification_status='rejected' WHERE id=%s",(public_source,))
    assert client.get('/api/companies/'+slug).json()['topic_ids']==['organoid']


@pytest.mark.parametrize('invalid',['organoid',{'organoid':True},None,42,True])
def test_nonarray_website_topics_are_ignored_consistently(invalid):
    company_id,slug=company_fixture(invalid)
    record_fixture(company_id,['virtual-cell'])
    assert client.get('/api/companies/'+slug).json()['topic_ids']==['virtual-cell']
    assert client.get('/api/companies',params={'q':'DIRECTORY_FOCUS_NEEDLE','topic':'organoid'}).json()['total']==0
    result=client.get('/api/companies',params={'q':'DIRECTORY_FOCUS_NEEDLE','topic':'virtual-cell'}).json()
    assert result['total']==1 and result['items'][0]['topic_ids']==['virtual-cell']


def test_directory_topic_whitelist_and_focus_array_search():
    company_id,slug=company_fixture([*DIRECTORY_TOPIC_IDS,'unknown',None,{}])
    assert client.get('/api/companies/'+slug).json()['topic_ids']==sorted(DIRECTORY_TOPIC_IDS)
    for topic in DIRECTORY_TOPIC_IDS:
        result=client.get('/api/companies',params={'q':'DIRECTORY_FOCUS_NEEDLE','topic':topic}).json()
        assert result['total']==1 and result['items'][0]['topic_ids']==sorted(DIRECTORY_TOPIC_IDS)
    with connection() as conn:
        conn.execute('UPDATE companies SET focus=%s WHERE id=%s',(Jsonb('DIRECTORY_FOCUS_NEEDLE'),company_id))
    assert client.get('/api/companies',params={'q':'DIRECTORY_FOCUS_NEEDLE'}).json()['total']==0
    for key in ('topic','topic_id'):
        assert client.get('/api/companies',params={key:'unknown'}).status_code==422
