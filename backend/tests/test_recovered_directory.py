"""Disposable local PostgreSQL coverage for the directory and evidence gates."""
import hashlib
import uuid

import pytest
from backend.db import connection, Jsonb
from scripts import import_verified_leads as leads


def fixture(c,slug):
    row=c.execute('SELECT id FROM companies WHERE slug=%s',(slug,)).fetchone()
    if row: return row['id']
    cid=uuid.uuid4()
    entity=next((e for e in leads.load_manifest()['entities'] if e['slug']==slug),None)
    c.execute("""INSERT INTO companies(id,slug,name_en,name_zh,track,priority)
      VALUES(%s,%s,%s,%s,'生物医药','P2')""",(cid,slug,entity['name_en'] if entity else slug,entity['name_zh'] if entity else ''))
    return cid


def directory(c):
    data=leads.load_manifest()
    for a in data['sources']:
        cid=fixture(c,a['company_slug'])
        sid=c.execute("""INSERT INTO sources(id,company_id,name,registry_key,url,source_type,adapter,poll_profile,
            verified,verification_status,enabled,config) VALUES(gen_random_uuid(),%s,'Fixture index',%s,%s,'newsroom',
            'official_html','P2',true,'verified',true,%s) ON CONFLICT(registry_key) DO UPDATE SET name='Fixture index'
            RETURNING id""",(cid,a['registry_key'],'https://example.org/'+a['registry_key'],Jsonb({
            'collection_mode':'index_metadata','cloud_runtime_enabled':True,'content_domain':'industry'}))).fetchone()['id']
        c.execute("""INSERT INTO raw_items(id,source_id,title,external_id,canonical_url,content_hash,content_text,raw_payload)
          VALUES(%s,%s,%s,%s,%s,%s,'',%s)""",(a['original_raw_item_id'],sid,a['title'],a['url'],a['url'],
            hashlib.sha256(a['url'].encode()).hexdigest(),Jsonb({'content_level':'index_metadata'})))
    return data


def test_sealed_articles_and_withdrawal():
    with connection() as c, c.transaction(force_rollback=True):
        d=directory(c)
        result=leads.import_relations(c)
        assert (result['events_created'],result['relations_created'])==(12,54)
        assert leads.import_relations(c)['status']=='already_imported'
        assert c.execute("""SELECT count(*) n FROM public_resources WHERE registry_key LIKE 'review-clip-%'
             AND raw_payload->>'content_level'='short_excerpt'""").fetchone()['n']==12
        c.execute("UPDATE sources SET verified=false,verification_status='rejected' WHERE registry_key=%s",
                  ('review-clip-'+d['sources'][0]['key'],))
        assert leads.import_relations(c)['status']=='already_imported'
        assert c.execute("SELECT count(*) n FROM public_events WHERE extraction_version=%s",(leads.VERSION,)).fetchone()['n']==11
        assert c.execute("SELECT content_text FROM raw_items WHERE id=%s",(d['sources'][0]['original_raw_item_id'],)).fetchone()['content_text']==''


def test_mismatched_index_rolls_back_every_clip():
    with connection() as c,c.transaction(force_rollback=True):
        d=directory(c)
        c.execute("UPDATE raw_items SET title='altered' WHERE id=%s",(d['sources'][-1]['original_raw_item_id'],))
        with pytest.raises(ValueError,match='Missing verified title'): leads.import_relations(c)
        assert c.execute("SELECT count(*) n FROM sources WHERE registry_key LIKE 'review-clip-%'").fetchone()['n']==0


def test_watch_excludes_self_partial_names_unverified_and_duplicate_revisions():
    with connection() as c,c.transaction(force_rollback=True):
        d=directory(c)
        cid=fixture(c,'tenk-genomics')
        c.execute("INSERT INTO company_title_watch VALUES(%s,%s,%s)",(cid,['Trial.Test','基因甲'],leads.PIN))
        titles=['Trial.Test self','基因甲 self','Another Trial.Test launch','Initiative TrialXTest','FooTrial.Test','关于基因甲的消息']
        for a,t in zip(d['sources'],titles): c.execute('UPDATE raw_items SET title=%s WHERE id=%s',(t,a['original_raw_item_id']))
        def matches():return c.execute('SELECT company_title_mentions(%s) AS watch',(cid,)).fetchone()['watch']['items']
        assert {r['title'] for r in matches()}=={titles[2],titles[5]}
        c.execute("UPDATE sources SET verified=false,verification_status='rejected' WHERE registry_key=%s",(d['sources'][2]['registry_key'],))
        assert [r['title'] for r in matches()]==[titles[5]]
        c.execute("UPDATE company_title_watch SET enabled=false")
        assert c.execute('SELECT company_title_mentions(%s) AS w',(cid,)).fetchone()['w'] is None


def test_pinned_directory_install_is_idempotent_and_keeps_registry_separate():
    from scripts import recover_company_indexes as recovery
    with connection() as c, c.transaction(force_rollback=True):
        companies = recovery.load('watch')
        for item in companies:
            cid = fixture(c, item['slug'])
            c.execute("UPDATE companies SET status='active', include_in_company_wall=true WHERE id=%s", (cid,))
        for a in recovery.load('registry'):
            c.execute("UPDATE companies SET official_website=%s WHERE slug=%s",
                      (a['config']['company_identity']['official_website'], a['company_slug']))
        for kind, key, total in [('watch', 'watch', 78), ('registry', 'sources', 4)]:
            assert recovery.install(c, kind)[key] == total
            assert recovery.install(c, kind)['status'] == 'already_imported'
        assert c.execute("""SELECT count(*) n FROM sources WHERE source_type='trial_registry' AND verified
                           AND enabled AND config->>'collection_mode'='registry_snapshot'""").fetchone()['n'] == 4
        assert not c.execute("""SELECT 1 FROM raw_items r JOIN sources s ON s.id=r.source_id
                              WHERE s.source_type='trial_registry'""").fetchone()
        for kind in ('first', 'second', 'third', 'releases', 'packages'):
            assert recovery.load(kind)


def test_blocked_followup_never_becomes_evidence():
    data = leads.load_manifest(leads.ADDITIONAL)
    pending = [a for a in data['inventory'] if a['disposition'] == 'unresolved']
    assert [a['company_slug'] for a in pending] == ['moleculemind']
    assert {a['company_slug'] for a in data['sources']} == {'infevo'}
    assert [(a['recipient_slug'], len(a['investors'])) for a in data['rounds']] == [('infevo', 3)]
    assert len(leads.load_manifest(leads.FOLLOWUP)['rounds'][0]['investors']) == 15
