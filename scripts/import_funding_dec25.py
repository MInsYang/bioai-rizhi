#!/usr/bin/env python3
"""Source admissions for the 25 December financing supplement.

The CLI only validates the manifest and local captures. The explicit admission
function requires a caller-owned transaction and independently checked evidence.
These two sources can never poll. Monitors and company-wall flags are unchanged.
"""
import argparse
import datetime as dt
import hashlib
import json
from pathlib import Path
import sys
from urllib.parse import urlsplit, unquote
import urllib.robotparser

ROOT = Path(__file__).resolve().parents[1]
WORK = ROOT/'work/edition-refresh-2026-12-25/finance'
sys.path.insert(0, str(ROOT))
from psycopg.pq import TransactionStatus
from backend.db import Jsonb, audit
from backend.identity import normalize
from scripts import import_funding_relations as funding

DEFAULT_MANIFEST = ROOT/'docs/bootstrap/bioai_funding_refresh_20261225_v1.json'
CAPTURE_INDEX = WORK/'capture-index.json'
MANIFEST_SHA256 = 'd8f3afd64b484b67496bc57af04ac83c9e126af6c7bda331b08d8276edac032e'
VERSION = 'funding-refresh-2026-12-25-v1'
ACTOR = 'operator:agent-assisted-funding-review-2026-12-25'
BATCH_FILENAME = 'bioai_funding_refresh_20261225_v1.json'
required = funding.required


def load_manifest(path=DEFAULT_MANIFEST, capture_index=CAPTURE_INDEX):
    raw = Path(path).read_bytes()
    checksum = hashlib.sha256(raw).hexdigest()
    required(len(raw) <= 100000 and checksum == MANIFEST_SHA256,
             'Pinned financing supplement differs from reviewed version')
    data = funding._validate_manifest(json.loads(raw), VERSION, 2)
    required(len(data['sources']) == len(data['rounds']) == 2 and
             len(data['entities']) == 19 and data['metadata']['relation_count'] == 17,
             'Invalid financing supplement counts')
    required({r['recipient_slug'] for r in data['rounds']} ==
             {'biowings-therapeutics','terray-therapeutics'}, 'Recipient identity changed')
    required(all(r['occurred_at'] is None and r['amount_basis'] == 'round'
                 for r in data['rounds']), 'Do not infer completion dates or investor allocations')
    for source in data['sources'] + data.get('supporting_sources', []):
        required(source['robots_allowed'] is True and source['robots_http_status'] == 200,
                 'Missing robots permission')
        rp = ROOT/source['robots_snapshot_path']
        required(rp.resolve().is_relative_to(ROOT) and rp.is_file() and not rp.is_symlink(),
                 'Robots snapshot missing or outside root')
        body = rp.read_bytes()
        required(hashlib.sha256(body).hexdigest() == source['robots_body_sha256'],
                 'Robots observation hash differs')
        parser = urllib.robotparser.RobotFileParser()
        parser.parse(body.decode('utf-8').splitlines())
        required(parser.can_fetch(source['robots_agent'], source['url']),
                 'Source path was disallowed in the sealed robots observation')
        required(source['http_status'] == 200 and unquote(source['final_url']) == unquote(source['url']),
                 'Exact successful disclosure URL required')
    funding.verify_captures(data, capture_index)
    funding.verify_captures({'sources':data.get('supporting_sources',[])}, capture_index)
    return data, checksum


def _create_graph_entities(conn, data, ids, create, actor):
    for entity in create:
        cid = ids[entity['slug']]
        payload = {'entity_kind':entity['entity_kind'],'graph_only':True,'origin':VERSION,
                   'review_method':'agent_assisted_source_fact_review',
                   'identity_names_as_disclosed':entity['evidence_names']}
        conn.execute('''INSERT INTO companies(id,slug,name_zh,name_en,track,priority,
              include_in_company_wall,notes,seed_payload)
            VALUES(%s,%s,%s,%s,'生物医药','P0',false,%s,%s)''',
            (cid,entity['slug'],entity['name_zh'],entity['name_en'],
             '公开融资原文中具名的图谱实体；未加入公司黄页，未据简称推定法律主体。',Jsonb(payload)))
        for name,kind in [(entity['name_en'],'name_en'),(entity['name_zh'],'name_zh')]:
            if name:
                conn.execute('''INSERT INTO company_aliases(company_id,alias,normalized,
                       alias_type,verification_status)
                    VALUES(%s,%s,%s,%s,'manual_reviewed') ON CONFLICT DO NOTHING''',
                    (cid,name,normalize(name),kind))
        audit(conn,actor,'create_funding_graph_entity','company',cid,after=payload)


def _preflight(conn, data):
    ids, create = funding._entity_map(conn, data)
    creating = {e['slug'] for e in create}
    required(not any(e.get('existing_entity_expected') and e['slug'] in creating
                     for e in data['entities']), 'Expected existing entity is absent; recheck live identity')
    for entity in data['entities']:
        if entity.get('expected_existing_id'):
            required(str(ids[entity['slug']]) == entity['expected_existing_id'],
                     'Known live entity ID changed: '+entity['slug'])
        if entity.get('expected_official_website'):
            row = conn.execute('SELECT official_website FROM companies WHERE id=%s FOR SHARE',
                               (ids[entity['slug']],)).fetchone()
            required(row and row['official_website'] == entity['expected_official_website'],
                     'Known live official domain changed')
    required(ids['biowings-therapeutics'] != ids['matwings'],
             'Biowings recipient cannot be Matwings investor')
    for source in data['sources']:
        required(not conn.execute('''SELECT 1 FROM sources
                 WHERE registry_key=%s OR url=%s LIMIT 1 FOR SHARE''',
                 (source['registry_key'],source['url'])).fetchone(),
                 'Existing source URL/key requires manual reconciliation; preserve it')
        required(not conn.execute('SELECT 1 FROM raw_items WHERE canonical_url=%s LIMIT 1 FOR SHARE',
                                  (source['url'],)).fetchone(),
                 'Disclosure URL already exists; reconcile source/evidence instead of duplicating')
        required(not conn.execute('SELECT 1 FROM industry_candidates WHERE canonical_url=%s LIMIT 1 FOR SHARE',
                                  (source['url'],)).fetchone(),
                 'Existing candidate requires manual reconciliation; preserve its review status')
    for r in data['rounds']:
        month = funding.stamp(r['published_at']).astimezone(dt.timezone(dt.timedelta(hours=8))).strftime('%Y-%m')
        conflicts = conn.execute('''SELECT e.id,e.title,e.review_status FROM events e
             JOIN event_entities x ON x.event_id=e.id AND x.entity_type='company'
             WHERE e.event_type='funding' AND x.entity_id=%s AND x.role='recipient'
             AND (e.details->>'funding_round_key'=%s OR
                  to_char(e.published_at AT TIME ZONE 'Asia/Shanghai','YYYY-MM')=%s)
             FOR SHARE OF e''', (ids[r['recipient_slug']],r['key'],month)).fetchall()
        required(not conflicts, 'Existing recipient funding event in this month; review overlap before admission')
    return ids, create


def _admit_source(conn, source, cid, checksum, actor):
    key = source['key']
    sid = funding.stable('refresh-source',key)
    config = {'collection_mode':'manual_short_excerpt','cloud_runtime_enabled':False,
              'content_domain':'industry','official_company_source':True,
              'manifest_checksum':checksum,'origin':VERSION,
              'allowed_hosts':[urlsplit(source['url']).hostname],
              'allowed_urls':[source['url']],
              'review_scope':'Exact official article, bounded excerpt and reviewed financing facts only; not company homepage or monitor admission'}
    conn.execute('''INSERT INTO sources(id,company_id,registry_key,name,source_type,url,poll_profile,
            config,enabled,verified,verification_status,verified_at,adapter,next_poll_at)
        VALUES(%s,%s,%s,%s,'funding_clip',%s,'P2',%s,false,true,'verified',%s,'unsupported',NULL)''',
        (sid,cid,source['registry_key'],source['publisher']+' · 融资披露',source['url'],
         Jsonb(config),funding.stamp(source['observed_at'])))
    conn.execute('''INSERT INTO verification_reviews(id,source_id,decision,method,evidence_url,
            evidence_text,reviewer) VALUES(%s,%s,'verified','manual_review',%s,%s,%s)''',
        (funding.stable('refresh-review',key),sid,source['url'],
         json.dumps({'scope':config['review_scope'],'publisher_basis':source['publisher_basis'],
                     'body_sha256':source['body_sha256'],'manifest_checksum':checksum},ensure_ascii=False),actor))
    content_hash = hashlib.sha256(json.dumps([VERSION,key,source['url'],source['published_at'],
        source['excerpt'],source['body_sha256']],ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
    rid = funding.stable('refresh-raw',key+':'+content_hash)
    observation = {k:source[k] for k in ('url','published_on','published_at','date_precision',
                        'observed_at','http_date','body_sha256','http_status')}
    payload = {'format':'funding_relation_evidence','parser_version':VERSION,
        'source_company_id':str(cid),'content_is_full_text':False,'content_level':'short_excerpt',
        'origin_verified_only':False,'review_status':'agent_assisted_fact_reviewed',
        'content_limit':{'kind':'attributed_short_excerpt_and_structured_funding_facts',
                        'max_chars':180,'max_english_words':25,'entire_article_retained':False},
        'original_http_observation':observation,'excerpt_spans':source['excerpt_spans'],
        'investor_facts':source['investor_facts'],'fact_contexts':source['fact_contexts'],
        'classification':{'in_scope':True,'topic_ids':['drug-discovery'],'method':'reviewed-article','version':VERSION},
        'industry_classification':{'relevant':True,'event_types':['funding'],'method':'reviewed-article','version':VERSION}}
    conn.execute('''INSERT INTO raw_items(id,source_id,external_id,canonical_url,published_at,
            fetched_at,title,raw_payload,content_text,content_hash)
        VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)''',
        (rid,sid,'funding-refresh:'+key,source['url'],funding.stamp(source['published_at']),
         funding.stamp(source['observed_at']),source['title'],Jsonb(payload),source['excerpt'],content_hash))
    audit(conn,actor,'admit_sealed_funding_article','source',sid,
          after={**config,'raw_item_id':str(rid),'body_sha256':source['body_sha256']})


def import_relations(conn, path=DEFAULT_MANIFEST, capture_index=CAPTURE_INDEX, actor=ACTOR):
    """Explicit import. Caller must own approval, transaction and commit.

    First import aborts on pre-existing article URLs, candidates, changed IDs,
    source decisions or plausible same-month round overlap. All writes share a
    caller-owned savepoint. A completed matching receipt is an immutable no-op.
    """
    data, checksum = load_manifest(path,capture_index)
    required(not conn.autocommit, 'Caller-owned non-autocommit transaction required')
    if conn.info.transaction_status == TransactionStatus.IDLE:
        conn.execute('SELECT 1')
    with conn.transaction():
        conn.execute('SELECT pg_advisory_xact_lock(724091499)')
        if conn.execute('SELECT 1 FROM seed_imports WHERE filename=%s AND checksum=%s',
                        (BATCH_FILENAME,checksum)).fetchone():
            return {'status':'already_imported','checksum':checksum}
        ids, create = _preflight(conn,data)
        _create_graph_entities(conn,data,ids,create,actor)
        for source in data['sources']:
            _admit_source(conn,source,ids[source['company_slug']],checksum,actor)
        result = funding._import_reviewed(conn,data,checksum,BATCH_FILENAME,VERSION,actor)
        required(result['events_created'] == 2 and result['events_reused'] == 0 and
                 result['relations_created'] == 17 and result['evidence_links_created'] == 2,
                 'Unexpected financing coverage; rollback the savepoint')
        return {**result,'admission_entities_created':len(create),
                'disabled_article_sources_created':2,'admitted_short_records_created':2}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest',type=Path,default=DEFAULT_MANIFEST)
    parser.add_argument('--capture-index',type=Path,default=CAPTURE_INDEX)
    args = parser.parse_args()
    data,checksum = load_manifest(args.manifest,args.capture_index)
    print(json.dumps({**funding.plan(data,checksum),'version':VERSION,
        'private_captures_verified':2,'support_captures_verified':1,
        'new_disabled_article_sources_planned':2,'import_function_executed':False},
        ensure_ascii=False,indent=2))


if __name__ == '__main__':
    main()
