"""Install public monitoring contracts and conditionally retire blocked endpoints.

Both entry points require a transaction owned by the operator. Run install,
dispatch and check the new records in production, then run pause_replaced.
The latter never resets counters, rewrites jobs or removes historical records.
"""
import hashlib
import json
import uuid
from pathlib import Path

from backend.db import Jsonb, audit
from scripts.import_directory_sweep import require

NAME = 'bioai_source_recovery_20261225_v1.json'
PIN = '4f9f9ff8a948cc481556c614be253bf22c6ea91900753536b1a6a9c55455d467'
ACTOR = 'bioai-public-monitors-20261225'


def load():
    payload = (Path(__file__).resolve().parents[1] / 'docs/bootstrap' / NAME).read_bytes()
    require(hashlib.sha256(payload).hexdigest() == PIN, 'Unexpected recovery contract')
    return json.loads(payload)


def _lock(c):
    require(not c.autocommit, 'Caller must own the transaction')
    c.execute('SELECT pg_advisory_xact_lock(724091504)')


def _source(c, key, slug, url):
    row = c.execute("""SELECT s.*, EXISTS (SELECT FROM ingestion_jobs j WHERE j.source_id=s.id
        AND j.status IN ('queued','retry','running')) busy
        FROM sources s JOIN companies co ON s.company_id=co.id
        WHERE s.registry_key=%s AND s.url=%s AND co.slug=%s AND co.status='active'
        AND co.include_in_company_wall FOR UPDATE OF s""", (key, url, slug)).fetchone()
    require(row and row['verified'] and row['verification_status']=='verified', 'Source changed: '+key)
    return row


def _review(c, sid, url, digest, scope):
    c.execute("""INSERT INTO verification_reviews(id,source_id,decision,method,evidence_url,evidence_text,reviewer)
        VALUES(gen_random_uuid(),%s,'verified','manual_review',%s,%s,%s)""",
        (sid, url, 'Agent-assisted public GET and identity check. '+scope+'. SHA-256 '+digest, ACTOR))


def install(c):
    spec = load()
    _lock(c)
    prior = c.execute('SELECT checksum FROM seed_imports WHERE filename=%s', (NAME,)).fetchall()
    if prior:
        require(len(prior)==1 and prior[0]['checksum']==PIN, 'Prior recovery manifest mismatch')
        return {'status':'already_imported'}
    for item in spec['sources']:
        key, url = item['registry_key'], item['url']
        cfg = dict(item['config'], activation_manifest=PIN, activation_file=NAME, integration_status='implemented')
        identity = cfg['company_identity']
        company = c.execute("""SELECT id FROM companies WHERE slug=%s AND status='active'
            AND include_in_company_wall AND official_website=%s FOR SHARE""",
            (item['company_slug'], identity['official_website'])).fetchone()
        require(company and identity['canonical_slug']==item['company_slug'], 'Company changed: '+key)
        require(not c.execute('SELECT id FROM sources WHERE registry_key=%s OR url=%s', (key,url)).fetchone(),
                'Preserve existing source: '+key)
        sid = uuid.uuid5(uuid.NAMESPACE_URL, 'bioai-index:'+key)
        c.execute("""INSERT INTO sources(id,company_id,registry_key,name,source_type,url,adapter,poll_profile,
            config,verified,verification_status,verified_at,enabled,next_poll_at)
            VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,true,'verified',now(),true,now())""",
            (sid,company['id'],key,item['name'],item['source_type'],url,item['adapter'],item['poll_profile'],Jsonb(cfg)))
        _review(c, sid, url, cfg['index_observation']['body_sha256'], cfg['collection_mode'])
        audit(c, ACTOR, 'activate_public_index', 'source', sid,
              after={'registry_key':key,'manifest':PIN,'poll_profile':item['poll_profile']})

    probe = spec['release_probe']
    for key,slug,url in [(probe['registry_key'],'elix','https://api.github.com/repos/elix-tech/kmol/releases?per_page=8'),
                         ('section-tenk-genomics-e39cff0c9b','tenk-genomics','https://www.10kgenomics.com/article.html')]:
        old = _source(c, key, slug, url)
        require(old['enabled'] and not old['busy'] and old['config'].get('cloud_runtime_enabled') is True,
                'Preserve disabled or busy source: '+key)
        patch = {}
        if slug=='elix':
            require(old['config'].get('repository')=='elix-tech/kmol' and not old['config'].get('release_probe'),
                    'ELIX probe changed')
            patch = {'release_probe':probe['url'],'release_probe_manifest':PIN}
            _review(c,old['id'],probe['url'],probe['body_sha256'],'Release tag comparison only')
        updated = c.execute("""UPDATE sources SET config=config||%s,next_poll_at=LEAST(next_poll_at,now())
            WHERE id=%s RETURNING next_poll_at""",(Jsonb(patch),old['id'])).fetchone()
        audit(c, ACTOR, 'recheck_public_source', 'source', old['id'],
              before={'next_poll_at':old['next_poll_at']}, after={**updated,**patch})
    summary = {'status':'imported','sources':len(spec['sources']),'rechecks':2}
    c.execute('INSERT INTO seed_imports(filename,checksum,metadata) VALUES(%s,%s,%s)',(NAME,PIN,Jsonb(summary)))
    return summary


def pause_replaced(c):
    spec = load()
    _lock(c)
    paused, kept = [], []
    for item in spec['replace_after_success']:
        key, alt = item['registry_key'], item['alternative']
        old = _source(c,key,item['company_slug'],item['url'])
        if (not old['enabled'] or old['busy'] or old['consecutive_failures']<2
                or old['last_error']!='Official source HTTP 403'
                or old['config'].get('cloud_runtime_enabled') is not True):
            kept.append(key)
            continue
        ready = c.execute("""SELECT s.id FROM sources s WHERE s.registry_key=%s AND s.company_id=%s
            AND s.verified AND s.enabled AND s.config->>'activation_manifest'=%s
            AND s.config->>'cloud_runtime_enabled'='true' AND s.last_success_at>now()-interval '24 hours'
            AND s.consecutive_failures=0 AND EXISTS(SELECT FROM ingestion_jobs j JOIN public_records p
              ON j.id=p.job_id AND p.source_id=s.id WHERE j.source_id=s.id AND j.status='succeeded')
            FOR UPDATE OF s""", (alt,old['company_id'],PIN)).fetchone()
        if not ready:
            kept.append(key)
            continue
        patch = {'integration_status':'needs_review','operational_status':'http_403',
                 'cloud_runtime_enabled':False,'replacement_key':alt}
        c.execute('UPDATE sources SET config=config||%s,enabled=false,next_poll_at=NULL WHERE id=%s',
                  (Jsonb(patch),old['id']))
        audit(c,ACTOR,'pause_blocked_after_success','source',old['id'],
              before={k:old[k] for k in ('config','enabled','next_poll_at','last_error','consecutive_failures')},
              after={'enabled':False,'next_poll_at':None,'config_patch':patch})
        paused.append(key)
    return {'paused':paused,'unchanged':kept}
