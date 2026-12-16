"""Activate only dated, pinned directory matches. Caller owns the transaction."""
from pathlib import Path
import hashlib,json,re,uuid
from urllib.parse import urlsplit
from backend.db import Jsonb
from scripts.import_directory_sweep import load_manifest,require,PIN
ROOT=Path(__file__).resolve().parents[1]/'docs/bootstrap'
PINS={'social':('bioai_youtube_channels_v1.json','58b1d5a8bb466f2d433f12d7af9ce1f18969586caf3dcbe4185eb8ed4b9cf2d1'),
      'sections':('bioai_section_indexes_v1.json','5236a8e94c054469c550ba83a11e15aaa6df7ea40a53db83b0340980432bac10')}
ACTOR='operator:directory-monitors-2026-12'

def plans(kind):
    name,pin=PINS[kind]
    raw=(ROOT/name).read_bytes()
    require(hashlib.sha256(raw).hexdigest()==pin,'Unreviewed activation manifest')
    spec=json.loads(raw)
    directory=load_manifest()
    if kind=='social':
        channels={(r['company_slug'],r['url']):r for r in spec['channels']}
        require(len(channels)==len(set(r['channel_id'] for r in channels.values()))==30,'Channel collision')
        for r in directory['profiles']:
            url=r['url']; u=urlsplit(url); platform=r['platform']
            config={'collection_mode':'directory_link','cloud_runtime_enabled':False,'integration_status':'requires_platform_access'}
            channel=None
            if platform=='YouTube':
                y=channels.pop((r['slug'],url))
                channel=y['channel_id']
                require(y['homepage']==r['home_url'] and y['channel_url']=='https://www.youtube.com/channel/'+channel and
                        re.fullmatch(r'UC[\w-]{22}',channel) and y['title'].strip() and
                        re.fullmatch('[a-f0-9]{64}',y['page_sha256']),'Invalid channel evidence')
                config.update(collection_mode='index_metadata',websub_status='awaiting_subscription',integration_status='awaiting_subscription',
                              official_index_verified=True,content_domain='industry',official_industry_source=True,
                              query_version=spec['version'],identity_review=y)
            elif platform=='X':
                require(u.hostname in ('x.com','twitter.com') and re.fullmatch('/[A-Za-z0-9_]{1,15}/?',u.path),'Invalid X backlink')
            else:
                if not re.fullmatch('/company/[a-zA-Z0-9_-]+/?',u.path):continue
                require(platform=='LinkedIn' and u.hostname in ('linkedin.com','www.linkedin.com'),'Invalid LinkedIn backlink')
            require(not u.query and not u.fragment,'Ambiguous social profile')
            yield r,'youtube_websub' if channel else 'unsupported','youtube-'+r['slug'] if channel else None,channel,config
        require(not channels,'Unmatched channel')
    else:
        links={(a['slug'],a['url']):a for a in directory['sections']}
        for source in spec['sources']:
            r=links.pop((source['company_slug'],source['url']))
            cfg=source['config']
            require(r['source_type']==source['source_type'] and source['registry_key'].startswith('section-'+r['slug']+'-')
                    and source['poll_profile']==('P0' if r['source_type']=='newsroom' else 'P1')
                    and cfg.get('query_version')=='section-index-2026-12-v1' and cfg.get('collection_mode')=='index_metadata'
                    and cfg.get('official_index_verified') is True and 1<=cfg['request_interval_seconds']<=3600,'Invalid section contract')
            yield r,'official_html',source['registry_key'],None,{**cfg,'integration_status':'implemented',
                  'cloud_runtime_enabled':True,'content_domain':'industry','official_industry_source':True}

def activate(c,kind):
    name,pin=PINS[kind]
    require(not c.autocommit,'Transaction required')
    c.execute('SELECT pg_advisory_xact_lock(724091504)')
    with c.transaction():
        row=c.execute('SELECT checksum FROM seed_imports WHERE filename=%s',(name,)).fetchall()
        if row:
            require(any(a['checksum']==pin for a in row),'Unreviewed registry change')
            return {'status':'already_imported'}
        rows=c.execute("""SELECT s.*,c.slug,c.official_website,exists(select 1 from ingestion_jobs j where j.source_id=s.id) used
         FROM sources s JOIN companies c ON c.id=s.company_id WHERE s.config->>'manifest_checksum'=%s
         AND (s.source_type='social')=%s FOR UPDATE OF s""",(PIN,kind=='social')).fetchall()
        existing={(r['slug'],r['url']):r for r in rows}
        updates=[];reviews=[];audit=[]; summary={'status':'imported','verified_links':0,'websub':0,'html':0}
        for r,adapter,key,account,cfg in plans(kind):
            old=existing.get((r['slug'],r['url']))
            require(old and old['source_type']==r['source_type'] and old['official_website']==r['official_website'] and
                    old['config']['provenance']['discovered_on']==r['home_url'] and old['platform']==r.get('platform')
                    and old['verification_status']==('pending' if kind=='social' else 'verified')
                    and not old['enabled'] and old['adapter']=='unsupported' and not old['used']
                    and old['config'].get('collection_mode')=='directory_link' and not old['account_id']
                    and not old['registry_key'],'Source changed, preserve review: '+r['slug'])
            enabled=adapter!='unsupported';sid=old['id']
            # Newsroom changes are time-sensitive. Blogs, filings and publication lists are slower.
            profile=('P1' if r['source_type'] in ('publications','blog','investor_relations') else 'P0') if enabled else old['poll_profile']
            cfg['monitor_manifest']=pin
            updates.append((adapter,key,account,enabled,enabled,profile,Jsonb(cfg),sid))
            if kind=='social':
                detail='Listed by the company on its website. '+('YouTube channel identity matched '+account if account else 'Website attribution only. Platform post access unavailable.')
                reviews.append((uuid.uuid4(),sid,r['home_url'],detail,ACTOR))
            audit.append((ACTOR,sid,Jsonb({k:old[k] for k in ('adapter','enabled','verified','config','poll_profile','registry_key','account_id','verification_status')}),
                          Jsonb({'key':key,'adapter':adapter,'account_id':account,'config':cfg,'enabled':enabled})))
            summary['verified_links']+=1;summary['websub']+=adapter=='youtube_websub';summary['html']+=adapter=='official_html'
        with c.cursor() as cur:
            cur.executemany("""UPDATE sources SET adapter=%s,registry_key=%s,account_id=%s,enabled=%s,
                next_poll_at=CASE WHEN %s THEN now() END,poll_profile=%s,verified=true,verified_at=COALESCE(verified_at,now()),
                verification_status='verified',config=config||%s WHERE id=%s""",updates)
            if reviews:
                cur.executemany("""INSERT INTO verification_reviews(id,source_id,decision,method,evidence_url,evidence_text,reviewer)
                 VALUES (%s,%s,'verified','official_backlink',%s,%s,%s)""",reviews)
            cur.executemany("""INSERT INTO audit_log(actor,action,entity_type,entity_id,before_value,after_value)
                            VALUES(%s,'register_directory_monitor','source',%s,%s,%s)""",audit)
        c.execute('INSERT INTO seed_imports(filename,checksum,metadata) VALUES(%s,%s,%s)',(name,pin,Jsonb(summary)))
        return summary
