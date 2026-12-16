"""Append sealed review evidence for reviewed title-only records. No network or implicit commit."""
import copy
import hashlib
import json
from pathlib import Path
from urllib.parse import urlsplit
from psycopg.pq import TransactionStatus

from backend.db import Jsonb, audit
from scripts import import_funding_relations as funding

PATH = funding.ROOT / 'docs/bootstrap/bioai_funding_leads_verified_v1.json'
PIN = '90b672b1820b534a144a61a8a246e7f7e9dfccf549dcc1e5f97ae7c42a4a2b1b'
VERSION = 'funding-leads-verified-2026-12-v1'
ACTOR = 'operator:verified-leads-2026-12'
require = funding.required


FOLLOWUP = PATH.with_name('bioai_funding_followup_v1.json')
ADDITIONAL = PATH.with_name('bioai_funding_additional_v1.json')
BATCHES = {
    ADDITIONAL.name: ('f12ff5289823e1e559c7b1e9d71857f58b8737d56f0469c0c4bf9e66860efa77',
                      'funding-additional-2026-12-v1', 1, 1, 3),
    PATH.name: (PIN, VERSION, 12, 9, 54),
    FOLLOWUP.name: ('e57c90a2cd641275b4067df66108164a12475cafc84a3da1072e7a7b73b3c09f',
                    'funding-followup-2026-12-v1', 1, 1, 15),
}


def load_manifest(path=PATH):
    require(Path(path).name in BATCHES, 'Unknown review')
    pin, version, count, auxiliary, relations = BATCHES[Path(path).name]
    raw = Path(path).read_bytes()
    require(hashlib.sha256(raw).hexdigest() == pin, 'Funding review fingerprint mismatch')
    d = funding._validate_manifest(json.loads(raw), version, count + int(Path(path).name == ADDITIONAL.name))
    articles = {x['original_raw_item_id']: x for x in d['sources']}
    rounds = {x['key']: x for x in d['rounds']}
    extra = {x['key']: x for x in d['supporting_sources']}
    inventory = d['inventory']
    approved = [x for x in inventory if x['disposition'] == 'reviewed_group']
    pending = [x for x in inventory if x['disposition'] == 'unresolved']
    require(len({x['raw_item_id'] for x in inventory}) == len(inventory) == len(approved) + len(pending)
            and len(approved) == len(articles) == len(rounds) == count
            and len(extra) == auxiliary and d['metadata']['relation_count'] == relations, 'Incomplete financing review')
    for x in pending:
        require(x['raw_item_id'] not in articles and 'round_key' not in x
                and any(u.get('raw_item_id') == x['raw_item_id'] and u.get('canonical_url') == x['url']
                        for u in d['unresolved']), 'Unresolved title cannot be a reviewed article')
    for x in approved:
        article, deal = articles[x['raw_item_id']], rounds[x['round_key']]
        require(x['company_slug'] == article['company_slug'] == deal['recipient_slug'] and
                x['url'] == article['url'] and x['title'] == article['title'] and
                deal['source_keys'] == [article['key']] and deal['occurred_at'] is None and
                x['reviewed_publication_date'] == deal['published_at'] and article['robots_allowed'] and
                set(article.get('supporting_source_keys', [])) <= extra.keys(), 'Mismatched financing evidence')
    return d


def _clip(c, a, deal, actor, pin, version):
    # Link to the exact observed source revision, never replace a directory body
    # or turn on collection for the per-article evidence source.
    prior = c.execute("""SELECT r.id,r.title,r.raw_payload,r.content_text,s.company_id,s.id AS sid
        FROM raw_items r JOIN sources s ON s.id=r.source_id JOIN companies k ON k.id=s.company_id
        WHERE r.id=%s AND r.canonical_url=%s AND s.registry_key=%s AND k.slug=%s
        AND s.verified AND s.verification_status='verified' AND s.enabled
        AND s.config->>'collection_mode'='index_metadata' FOR SHARE OF r,s""",
        (a['original_raw_item_id'], a['url'], a['registry_key'], a['company_slug'])).fetchone()
    require(prior and prior['title'] == a['title'] and not prior['content_text'] and
            prior['raw_payload'].get('content_level') == 'index_metadata', 'Missing verified title: '+a['key'])
    require(not c.execute("""SELECT 1 FROM sources WHERE company_id=%s AND url=%s
        UNION ALL SELECT 1 FROM raw_items WHERE canonical_url=%s
          AND raw_payload->>'content_level' IS DISTINCT FROM 'index_metadata' LIMIT 1""",
        (prior['company_id'], a['url'], a['url'])).fetchone(), 'Preserve existing source/body: '+a['key'])
    key = 'review-clip-' + a['key']
    sid = funding.stable('clip-source', key)
    cfg = dict(collection_mode='manual_short_excerpt', cloud_runtime_enabled=False, content_domain='industry',
               official_company_source=True, manifest_checksum=pin, original_registry_key=a['registry_key'],
               origin=version, allowed_hosts=[urlsplit(a['url']).hostname], allowed_urls=[a['url']])
    c.execute("""INSERT INTO sources(id,company_id,registry_key,name,source_type,url,poll_profile,config,
        enabled,verified,verification_status,verified_at,adapter,next_poll_at)
        VALUES(%s,%s,%s,%s,'funding_clip',%s,'P2',%s,false,true,'verified',now(),'unsupported',NULL)""",
        (sid, prior['company_id'], key, a['publisher']+' · 融资披露', a['url'], Jsonb(cfg)))
    c.execute("""INSERT INTO verification_reviews(id,source_id,decision,method,evidence_url,evidence_text,reviewer)
        VALUES(gen_random_uuid(),%s,'verified','manual_review',%s,%s,%s)""",
        (sid, a['url'], 'Official article review. SHA-256 '+a['body_sha256'], actor))
    observation = {k:a.get(k) for k in ('url','published_on','published_at','original_published_at','date_precision',
                                      'observed_at','http_date','body_sha256','http_status','publication_date_note')}
    payload = dict(format='funding_relation_evidence', parser_version=version, source_company_id=str(prior['company_id']),
                   prior_raw_item_id=str(prior['id']), content_is_full_text=False, content_level='short_excerpt',
                   original_http_observation=observation, excerpt_spans=a['excerpt_spans'], investor_facts=a['investor_facts'],
                   fact_contexts=a['fact_contexts'], review_status='agent_assisted_fact_reviewed',
                   funding_relation_review=dict(round_key=deal['key'], reviewed_by=actor, manifest_checksum=pin),
                   classification=dict(in_scope=True,topic_ids=[],version=version),
                   industry_classification=dict(relevant=True,event_types=['funding'],method='reviewed-article',version=version))
    digest = hashlib.sha256(json.dumps([key, a['url'], deal['published_at'], a['excerpt'], a['body_sha256']]).encode()).hexdigest()
    rid = funding.stable('clip-evidence', digest)
    c.execute("""INSERT INTO raw_items(id,source_id,external_id,canonical_url,published_at,fetched_at,title,
        raw_payload,content_text,content_hash) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)""",
        (rid, sid, key, a['url'], funding.stamp(deal['published_at']), funding.stamp(a['observed_at']),
         a['title'], Jsonb(payload), a['excerpt'], digest))
    audit(c,actor,'review_directory_funding_article','source',sid,after={**cfg,'from':prior['id'],'to':rid})
    a['registry_key'] = key


def import_relations(c, path=PATH, actor=ACTOR):
    d = copy.deepcopy(load_manifest(path))
    filename = Path(path).name
    pin, version, count, _, relations = BATCHES[filename]
    require(not c.autocommit, 'Caller-owned transaction required')
    if c.info.transaction_status == TransactionStatus.IDLE:
        c.execute('SELECT 1')
    with c.transaction():
        c.execute('SELECT pg_advisory_xact_lock(724091499)')
        if c.execute('SELECT 1 FROM seed_imports WHERE filename=%s AND checksum=%s',(filename,pin)).fetchone():
            return {'status':'already_imported','checksum':pin}
        rounds = {r['source_keys'][0]:r for r in d['rounds']}
        for a in d['sources']:
            _clip(c, a, rounds[a['key']], actor, pin, version)
        result = funding._import_reviewed(c,d,pin,filename,version,actor)
        require(result['events_created']==count and result['relations_created']==relations and
                result['evidence_links_created']==count, 'Unexpected duplicate or incomplete reviewed links')
        return {**result, 'clip_sources_created':count, 'clip_records_created':count}
