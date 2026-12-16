"""Install reviewed public metadata contracts on a caller-owned connection.

No CLI auto-apply. Observations are replayed separately before pinning. Existing
operator decisions, previously successful records and active jobs take priority.
"""
from pathlib import Path
import hashlib
import json
import re
import uuid
from urllib.parse import urlsplit
from backend.db import Jsonb
from scripts.import_directory_sweep import require

ROOT = Path(__file__).resolve().parents[1] / 'docs/bootstrap'
PINS = {
    'packages': ('bioai_package_releases_v1.json','708b4a566180304d9a6eaf20c50ac0f83864b83e2ce5db2e82c8975aa9e15ba8'),
    'releases': ('bioai_public_releases_v1.json','f9999cc9c515dced959527c128bc9729b43f5fc7d6728d5dbb686d7b86e90b73'),
    'registry': ('bioai_clinical_registry_v1.json','a77362290ab0ff8d465572a156fc630d9527b8b13404bdf233548f3e6fb9e42d'),
    'third': ('bioai_recovery_third_v1.json','34967258f58a8ae5a22a7b49290134a69bf8ae8f21546161b9e1cf890517f280'),
    'second': ('bioai_recovery_second_v1.json','bbfb95f84a727e0fdc57541a884a78fd5cb6ab288e885a237525539997148a88'),
    'first': ('bioai_recovery_first_v1.json', '6412df518b40094f9115ca8c35a4879c34cd53e959d81b3b08561382ea66ca6a'),
    'watch': ('bioai_company_mentions_v1.json', '70b0eaf7e8983c0008926d9f215aa1b987a7da080cddcfa2f7d6f5e367087d68'),
}
RECHECK = {'section-burning-rock-biotech-926f8009de','section-geneplus-408ef11a4d','section-wuxi-biologics-a7019a6f1a'}
ACTOR='operator:public-index-review-2026-12'
SEC='sec-submissions-2026-12-v1'

def domain(url):
    u=urlsplit(url)
    require(u.scheme=='https' and u.hostname and not (u.username or u.password or u.port or u.fragment),'Invalid source identity')
    return u.hostname.removeprefix('www.')

def load(kind):
    filename,pin=PINS[kind]
    b=(ROOT/filename).read_bytes()
    require(hashlib.sha256(b).hexdigest()==pin,'Unreviewed monitor changes')
    data=json.loads(b)
    if kind=='watch':
        names=data['companies']
        require(len(names)==len({a['slug'] for a in names})==78,'Watchlist size mismatch')
        for item in names:
            require(0<len(item['aliases'])<=24 and all(2<=len(n)<=160 and n.strip()==n for n in item['aliases']),'Invalid literal aliases')
        return names
    rows=data['sources']
    require(len({a['registry_key'] for a in rows})==len(rows)>0,'Duplicate registry')
    for a in rows:
        c=a['config']; slug=a['company_slug']; url=a['url']; host=domain(url)
        identity=c['company_identity'];version=c['query_version'];o=c.get('index_observation') or c['http_observation']
        review=c['collection_mode_review'];base=domain(identity['official_website'])
        if kind=='registry':
            require(a['registry_key']=='ctgov-'+slug and a['adapter']=='public_index' and
                    a['source_type']=='trial_registry' and c['collection_mode']=='registry_snapshot' and
                    identity['canonical_slug']==slug and url.startswith('https://clinicaltrials.gov/api/v2/studies?') and
                    o['url']==url and o['http_status']==200 and o['samples']>0 and
                    review['validated_index_sha256']==o['body_sha256'] and a['poll_profile']=='P2' and
                    c['request_interval_seconds']==3 and c['lead_sponsor'],'Invalid trial sponsor contract')
            continue
        require(c['official_index_verified'] and c['collection_mode']=='index_metadata' and
                c['cloud_runtime_enabled'] and c['request_interval_seconds']>=2 and identity['canonical_slug']==slug
                and o['url']==url==review['index_url'] and o['http_status']==200 and re.fullmatch('[a-f0-9]{64}',o['body_sha256'])
                and review['validated_index_sha256']==o['body_sha256'] and review['decision']=='approved_index_metadata'
                and a['poll_profile'] in ('P1','P2') and urlsplit(url).hostname in c['allowed_hosts'],'Incomplete source review: '+slug)
        if kind=='packages':
            require(a['adapter']=='public_index' and a['source_type']=='software_release' and
                    a['registry_key']=='pypi-genbio-ai' and slug=='genbio-ai' and version=='pypi-public-releases-v1'
                    and a['poll_profile']=='P2' and c['repository']=='genbio-ai/ModelGenerator' and
                    url=='https://pypi.org/pypi/modelgenerator/json','Invalid package')
        elif kind=='releases':
            require(a['adapter']=='public_index' and a['source_type']=='software_release' and
                    a['registry_key']=='software-'+slug and version=='github-public-releases-v1' and
                    a['poll_profile']=='P2' and c['request_interval_seconds']==3 and
                    url=='https://api.github.com/repos/'+c['repository']+'/releases?per_page=8','Invalid project')
        elif version==SEC:
            require(a['adapter']=='public_index' and a['source_type']=='regulatory_filing' and
                    a['registry_key']=='sec-'+slug and re.fullmatch('[0-9]{10}',c['issuer_cik']) and
                    url=='https://data.sec.gov/submissions/CIK'+c['issuer_cik']+'.json','Invalid issuer')
        else:
            require(host==base or host.endswith('.'+base),'Company host mismatch: '+slug)
            require(c['robots']['allowed_source'] and c['robots']['http_status'] in (200,404,410) and
                    {'official_html':'section-index-2026-12-v1','rss':'industry-extended-rss-2026-12-v1',
                     'public_index':'company-json-2026-12-v1'}.get(a['adapter'])==version,'Unreviewed collection mode')
    return rows

def install(c,kind):
    require(not c.autocommit,'Requires caller-owned transaction')
    filename,pin=PINS[kind]
    rows=load(kind)
    c.execute('SELECT pg_advisory_xact_lock(724091520)')
    if c.execute('SELECT 1 FROM seed_imports WHERE filename=%s AND checksum=%s',(filename,pin)).fetchone():
        return {'status':'already_imported'}
    targets=[a['slug'] if kind=='watch' else a['company_slug'] for a in rows]
    companies={r['slug']:r for r in c.execute("""SELECT id,slug,official_website FROM companies
        WHERE slug=ANY(%s) AND status='active' AND include_in_company_wall FOR SHARE""",(targets,)).fetchall()}
    require(set(targets)==companies.keys(),'Inactive or missing directory company')
    summary={'status':'imported','targets':len(companies),'sources':0,'watch':0,'rechecked':0}
    if kind=='watch':
        with c.cursor() as cur:
            cur.executemany('INSERT INTO company_title_watch(company_id,aliases,manifest_sha256) VALUES(%s,%s,%s)',
                            [(companies[a['slug']]['id'],a['aliases'],pin) for a in rows])
        summary['watch']=len(companies)
    else:
        ids=[r['id'] for r in companies.values()]
        existing=c.execute("""SELECT s.*,exists(SELECT FROM ingestion_jobs j WHERE j.source_id=s.id AND j.status IN
         ('queued','retry','running')) busy,exists(SELECT FROM raw_items r WHERE r.source_id=s.id) has_data
         FROM sources s WHERE company_id=ANY(%s) OR registry_key=ANY(%s) FOR UPDATE OF s""",
            (ids,[a['registry_key'] for a in rows])).fetchall()
        # Reuse only never-claimed, pristine discovery jobs. The cloud claim
        # reads the current locked source. No history or queue rows are reset.
        pristine={r['source_id'] for r in c.execute("""SELECT source_id FROM ingestion_jobs
            WHERE source_id=ANY(%s) AND status='queued' AND attempts=0 AND lease_token IS NULL
            AND checkpoint='{}'::jsonb AND failure_count=0 AND available_at<=now()
            FOR UPDATE SKIP LOCKED""",([r['id'] for r in existing if r['adapter']=='discover'],)).fetchall()}
        inserts=[];updates=[];reviews=[];audit=[]
        for a in rows:
            co=companies[a['company_slug']];cfg=a['config']; key=a['registry_key'];url=a['url']
            official=domain(co['official_website'])
            declared=domain(cfg['company_identity']['official_website'])
            require(official==declared or (key=='json-kelun-biotech' and official=='kelun-biotech.com' and
                declared=='en.kelun-biotech.com'),'Website changed: '+key)
            other=[v for v in existing if v['registry_key']==key or (v['company_id']==co['id'] and v['url']==url)]
            cfg={**cfg,'integration_status':'implemented','activation_manifest':pin,'activation_file':filename}
            before=None
            if other:
                r=other[0];sid=r['id']
                require(len(other)==1 and r['company_id']==co['id'] and r['url']==url and not r['has_data'] and
                    (not r['busy'] or sid in pristine) and r['verification_status']!='rejected' and not r['last_success_at'],'Preserve existing data: '+key)
                if key in RECHECK:
                    require(r['registry_key']==key and r['verified'] and not r['enabled'] and
                            r['config'].get('integration_status')=='needs_review','Not an approved retry: '+key)
                    summary['rechecked']+=1
                else:
                    require(not r['registry_key'] and ((r['adapter']=='unsupported' and r['verified'] and
                        not r['enabled'] and r['config'].get('collection_mode')=='directory_link') or
                        (r['adapter']=='discover' and r['verification_status']=='pending' and r['config'].get('origin')=='seed')),
                        'Preserve prior source decision: '+key)
                before=Jsonb(json.loads(json.dumps(r,default=str)))
                cfg={**r['config'],**cfg}
                updates.append((key,a['name'],a['source_type'],a['adapter'],a['poll_profile'],Jsonb(cfg),sid))
            else:
                sid=uuid.uuid5(uuid.NAMESPACE_URL,'bioai-index:'+key)
                inserts.append((sid,co['id'],key,a['name'],a['source_type'],url,a['adapter'],a['poll_profile'],Jsonb(cfg)))
            reviews.append((sid,url,'Metadata only. Source identity and index checked. SHA-256 '+cfg['collection_mode_review']['validated_index_sha256'],ACTOR))
            audit.append((ACTOR,sid,before,Jsonb({'registry_key':key,'manifest':pin,'poll_profile':a['poll_profile']})))
        with c.cursor() as cur:
            cur.executemany("""INSERT INTO sources(id,company_id,registry_key,name,source_type,url,adapter,poll_profile,
             config,verified,verification_status,verified_at,enabled) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,true,'verified',now(),true)""",inserts)
            cur.executemany("""UPDATE sources SET registry_key=%s,name=%s,source_type=%s,adapter=%s,poll_profile=%s,
             config=%s,verified=true,verification_status='verified',verified_at=now(),enabled=true,next_poll_at=now() WHERE id=%s""",updates)
            cur.executemany("""INSERT INTO verification_reviews(id,source_id,decision,method,evidence_url,evidence_text,reviewer)
             VALUES(gen_random_uuid(),%s,'verified','manual_review',%s,%s,%s)""",reviews)
            cur.executemany("""INSERT INTO audit_log(actor,action,entity_type,entity_id,before_value,after_value)
             VALUES(%s,'activate_public_index','source',%s,%s,%s)""",audit)
        summary['sources']=len(rows)
    c.execute('INSERT INTO seed_imports(filename,checksum,metadata) VALUES(%s,%s,%s)',(filename,pin,Jsonb(summary)))
    c.execute("""INSERT INTO audit_log(actor,action,entity_type,after_value)
      VALUES(%s,'install_public_monitors','source_batch',%s)""",(ACTOR,Jsonb({**summary,'file':filename,'manifest':pin})))
    return summary
