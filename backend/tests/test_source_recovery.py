"""Recovery can only pause an unchanged blocked source after public delivery."""
import pytest

from backend.db import connection, Jsonb
from scripts import recover_sources_dec25 as recovery


def prepare(c):
    # The per-test TRUNCATE clears the profile installed by migration 019.
    c.execute("INSERT INTO polling_profiles VALUES('P0_3H',3) ON CONFLICT DO NOTHING")
    spec = recovery.load()
    old = [(r['company_slug'],r['registry_key'],r['url']) for r in spec['replace_after_success']]
    old.extend([('elix','software-elix','https://api.github.com/repos/elix-tech/kmol/releases?per_page=8'),
                ('tenk-genomics','section-tenk-genomics-e39cff0c9b','https://www.10kgenomics.com/article.html')])
    sites = {s['company_slug']:s['config']['company_identity']['official_website'] for s in spec['sources']}
    for slug,key,url in old:
        cid = c.execute("""INSERT INTO companies(id,slug,name_en,track,priority,official_website)
            VALUES(gen_random_uuid(),%s,%s,'生物医药','P2',%s) ON CONFLICT(slug) DO UPDATE
            SET official_website=excluded.official_website,status='active',include_in_company_wall=true
            RETURNING id""",(slug,slug,sites.get(slug))).fetchone()['id']
        cfg = {'cloud_runtime_enabled':True,'company_identity':{'canonical_slug':slug}}
        if slug=='elix':
            cfg['repository']='elix-tech/kmol'
        c.execute("""INSERT INTO sources(id,company_id,name,registry_key,url,source_type,adapter,poll_profile,
            verified,verification_status,enabled,config,consecutive_failures,last_error)
            VALUES(gen_random_uuid(),%s,%s,%s,%s,%s,%s,'P2',true,'verified',true,%s,4,'Official source HTTP 403')""",
            (cid,key,key,url,'software_release' if slug=='elix' else 'newsroom',
             'public_index' if slug=='elix' else 'official_html',Jsonb(cfg)))
    return spec['replace_after_success'][0]


def test_replace_only_after_new_public_data_preserve_history_and_respect_recovery():
    with connection() as c,c.transaction(force_rollback=True):
        pair = prepare(c)
        assert recovery.install(c)['sources']==4
        assert recovery.install(c)['status']=='already_imported'
        assert recovery.pause_replaced(c)['paused']==[]
        assert c.execute("""SELECT config->>'release_probe' url FROM sources
            WHERE registry_key='software-elix'""").fetchone()['url']==recovery.load()['release_probe']['url']
        sid=c.execute("""UPDATE sources SET last_success_at=now() WHERE registry_key=%s
            RETURNING id""",(pair['alternative'],)).fetchone()['id']
        job=c.execute("""INSERT INTO ingestion_jobs(id,source_id,status,window_start,finished_at)
            VALUES(gen_random_uuid(),%s,'succeeded',now(),now()) RETURNING id""",(sid,)).fetchone()['id']
        assert not recovery.pause_replaced(c)['paused']
        c.execute("""INSERT INTO raw_items(id,source_id,job_id,canonical_url,title,content_hash,content_text,raw_payload)
            VALUES(gen_random_uuid(),%s,%s,'https://example.org/post','Local test',repeat('a',64),'',%s)""",
            (sid,job,Jsonb({'content_level':'index_metadata'})))
        old=(pair['registry_key'],)
        c.execute("UPDATE sources SET consecutive_failures=0,last_error=NULL WHERE registry_key=%s",old)
        assert not recovery.pause_replaced(c)['paused']
        c.execute("""UPDATE sources SET consecutive_failures=4,last_error='Official source HTTP 403'
            WHERE registry_key=%s""",old)
        assert recovery.pause_replaced(c)['paused']==[old[0]]
        assert not recovery.pause_replaced(c)['paused']
        s=c.execute("SELECT * FROM sources WHERE registry_key=%s",old).fetchone()
        assert s['verified'] and not s['enabled'] and s['next_poll_at'] is None
        assert s['consecutive_failures']==4 and s['last_error']=='Official source HTTP 403'
        assert s['config']['replacement_key']==pair['alternative']


def test_in_flight_source_prevents_partial_activation():
    with connection() as c,c.transaction(force_rollback=True):
        prepare(c)
        c.execute("""INSERT INTO ingestion_jobs(id,source_id,window_start)
            SELECT gen_random_uuid(),id,now() FROM sources WHERE registry_key='software-elix'""")
        with pytest.raises(ValueError,match='busy source'),c.transaction():
            recovery.install(c)
        assert not c.execute("SELECT id FROM sources WHERE registry_key='sec-novartis'").fetchone()
        assert not c.execute("SELECT 1 FROM seed_imports WHERE filename=%s",(recovery.NAME,)).fetchone()
