#!/usr/bin/env python3
"""Import two pinned external Vitaura financing excerpts as pending candidates.

Default: offline, credential-free dry run. --apply permits local database writes;
remote writes additionally require --allow-remote. No fetching or publication.
Python: with connection() as conn: import_clips(conn)
"""
import argparse
import datetime as dt
from email.utils import parsedate_to_datetime
import hashlib
import html
import json
import os
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from backend.db import Jsonb, audit, connection

DEFAULT_MANIFEST = ROOT / 'docs/bootstrap/bioai_vitaura_clips_v1.json'
VERSION = 'vitaura-external-funding-clips-2026-12-v1'
ACTOR = 'operator:funding-clips'
NS = uuid.UUID('2f84d510-6a63-46d2-a51e-75644d8b3fb8')
COMPANY = {'slug': 'vitaura', 'official_website': 'https://www.vitaura.cn/'}
# One pin covers the approved URLs, attributed excerpts, transport hashes and
# capture paths. Full HTML stays private and is checked when available.
MANIFEST_SHA256 = "01b670ea2f34eb20a021e5a70c771d3a4f3a3c1906254cc36130735bd6670483"


def required(condition, message):
    if not condition:
        raise ValueError(message)


def stamp(value):
    result = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    required(result.tzinfo is not None, 'Timestamp must include a timezone')
    return result


def plain(value):
    return html.unescape(re.sub(r'<[^>]+>', '', value)).strip()


def validate_snapshot(clip):
    """Check local sealed bytes, publisher title/date and exact body quotation."""
    body = (ROOT / clip['snapshot']).read_bytes()
    meta = (ROOT / clip['snapshot_meta']).read_bytes()
    required(len(body) == clip['bytes'] and hashlib.sha256(body).hexdigest() == clip['body_sha256'],
             'Sealed article body SHA/size mismatch')
    required(hashlib.sha256(meta).hexdigest() == clip['meta_sha256'], 'Sealed HTTP metadata SHA mismatch')
    required(json.loads(meta) == ['200', clip['url'], clip['http_date']], 'HTTP status, exact URL or Date mismatch')
    required(parsedate_to_datetime(clip['http_date']) <= stamp(clip['observed_at']), 'Observation predates HTTP response')
    document = body.decode('utf-8')
    titles = [plain(v) for v in re.findall(r'<h1\b[^>]*>(.*?)</h1>', document, re.I | re.S)]
    required(clip['title'] in titles, 'Article title differs from sealed HTML')
    paragraphs = [plain(v) for v in re.findall(r'<p\b[^>]*>(.*?)</p>', document, re.I | re.S)]
    required(any(clip['excerpt'] in value for value in paragraphs), 'Exact short excerpt is absent from article body')
    required(0 < len(clip['excerpt']) <= 300 and clip['excerpt'].endswith('。'), 'Bounded complete sentence excerpt required')
    if clip['clip_key'] == 'sina-20261214':
        dates = re.findall(r'<span\b[^>]*class=["\']date["\'][^>]*>(.*?)</span>', document, re.I | re.S)
        required(clip['publication_date_raw'] in [plain(v) for v in dates] and '新浪科技' in document,
                 'Sina publication date or publisher mismatch')
    else:
        required(re.search(r'<meta\s+name="PubDate"\s+content="' + re.escape(clip['publication_date_raw']) + r'"', document),
                 'NCSTI publication timestamp mismatch')
        required('信息来源：' + clip['original_publisher'] in document and clip['published_on'] in document,
                 'NCSTI reprint attribution mismatch')


def load_manifest(path=DEFAULT_MANIFEST, *, require_captures=False):
    payload = Path(path).read_bytes()
    required(len(payload) <= 20000, 'Bounded funding clip manifest required')
    checksum = hashlib.sha256(payload).hexdigest()
    required(checksum == MANIFEST_SHA256, 'Pinned funding manifest differs from the reviewed version')
    data = json.loads(payload)
    for clip in data['clips']:
        files = [ROOT / clip[key] for key in ('snapshot', 'snapshot_meta')]
        if require_captures or any(f.exists() for f in files):
            required(all(f.is_file() and not f.is_symlink() for f in files), 'Incomplete HTTP snapshot')
            validate_snapshot(clip)
    return data, checksum


def plan(data, checksum):
    return {'status': 'dry_run', 'checksum': checksum, 'company_slug': 'vitaura',
            'clips': [{'registry_key': c['registry_key'], 'url': c['url'], 'publisher': c['publisher'],
                       'published_at': c['published_at'], 'observed_at': c['observed_at'],
                       'excerpt': c['excerpt'], 'body_sha256': c['body_sha256']} for c in data['clips']],
            'sources_enabled': False, 'candidate_status': 'pending',
            'loads_credentials': False, 'uses_network': False, 'writes_raw_records': False,
            'writes_events': False, 'writes_relationships': False}


def source_config(clip, checksum):
    return {'content_domain': 'industry', 'collection_mode': 'manual_short_excerpt',
            'cloud_runtime_enabled': False, 'official_industry_source': False,
            'official_company_source': False, 'origin_verified_only': True,
            'allowed_hosts': [urlsplit(clip['url']).hostname], 'allowed_urls': [clip['url']],
            'manifest_version': VERSION, 'manifest_checksum': checksum, 'clip_key': clip['clip_key'],
            'publisher': clip['publisher'], 'original_publisher': clip['original_publisher'],
            'review_scope': 'External article origin only; not company official status, financing fact approval or independent validation'}


def import_clips(conn, path=DEFAULT_MANIFEST):
    """Use a caller-owned connection; atomically insert the two pending excerpts.

    No existing company, source, raw record or candidate is updated. A rejected
    source blocks a first import; completed imports preserve later operator edits.
    """
    data, checksum = load_manifest(path)
    result = {'status': 'imported', 'checksum': checksum, 'sources_created': 0,
              'raw_records_created': 0, 'candidates_created': 0,
              'events_written': 0, 'relationships_written': 0}
    with conn.transaction():
        conn.execute('SELECT pg_advisory_xact_lock(724091447)')
        filename = Path(path).name
        if conn.execute('SELECT 1 FROM seed_imports WHERE filename=%s AND checksum=%s', (filename, checksum)).fetchone():
            return {**result, 'status': 'already_imported'}
        company = conn.execute('SELECT id,official_website FROM companies WHERE slug=%s FOR UPDATE', ('vitaura',)).fetchone()
        required(company and company['official_website'] == COMPANY['official_website'],
                 'Existing Vitaura company with the exact vitaura.cn identity is required')
        cid = company['id']
        for clip in data['clips']:
            config = source_config(clip, checksum)
            old = conn.execute('SELECT * FROM sources WHERE registry_key=%s OR url=%s FOR UPDATE',
                               (clip['registry_key'], clip['url'])).fetchall()
            required(len(old) <= 1, 'Conflicting source URL or registry key; preserve existing sources')
            old = old[0] if old else None
            required(not old or old['verification_status'] != 'rejected', 'Preserve the operator source rejection')
            if old:
                required(old['company_id'] == cid and old['registry_key'] == clip['registry_key']
                         and old['url'] == clip['url'] and old['source_type'] == 'funding_clip'
                         and old['adapter'] == 'unsupported' and old['enabled'] is False
                         and old['verified'] is True and old['next_poll_at'] is None and old['config'] == config,
                         'Existing source differs from disabled external-clip contract; preserve operator edits')
                sid = old['id']
            else:
                sid = uuid.uuid5(NS, 'source:' + clip['registry_key'])
                conn.execute('''INSERT INTO sources(id,company_id,registry_key,name,source_type,url,poll_profile,adapter,
                  config,enabled,verified,verification_status,verified_at,next_poll_at)
                  VALUES(%s,%s,%s,%s,'funding_clip',%s,'P0','unsupported',%s,false,true,'verified',%s,NULL)''',
                  (sid, cid, clip['registry_key'], clip['publisher'], clip['url'],
                   Jsonb(config), stamp(clip['observed_at'])))
                review_id = uuid.uuid5(NS, 'origin-review:' + clip['registry_key'])
                review = {'scope': '仅确认外部报道原出处及所存短摘录，不确认企业官方来源，不批准融资事实或正式事件',
                          'company_official_source': False, 'publisher': clip['publisher'],
                          'original_publisher': clip['original_publisher'], 'manifest_checksum': checksum,
                          'url': clip['url'], 'body_sha256': clip['body_sha256'], 'observed_at': clip['observed_at']}
                conn.execute('''INSERT INTO verification_reviews(id,source_id,decision,method,evidence_url,evidence_text,reviewer)
                  VALUES(%s,%s,'verified','manual_review',%s,%s,%s)''',
                  (review_id, sid, clip['url'], json.dumps(review, ensure_ascii=False), ACTOR))
                audit(conn, ACTOR, 'import_external_funding_clip_source', 'source', sid, after=config)
                result['sources_created'] += 1
            excerpt = clip['excerpt']
            content_hash = hashlib.sha256(json.dumps([clip['url'], clip['title'], clip['published_at'], excerpt],
                                                     ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
            rid = uuid.uuid5(NS, 'raw:' + clip['clip_key'] + ':' + content_hash)
            observation = {k: clip[k] for k in ['url', 'published_on', 'publication_date_raw', 'observed_at',
                                               'http_date', 'body_sha256', 'bytes', 'snapshot', 'snapshot_meta', 'meta_sha256']}
            observation.update(http_status=200, evidence_transport='sealed_external_html',
                               observation_basis=data['metadata']['observation_basis'])
            payload = {'format': 'curated_external_clip', 'parser_version': VERSION,
                       'source_company_id': str(cid), 'content_is_full_text': False, 'content_level': 'short_excerpt',
                       'official_company_source': False, 'origin_verified_only': True, 'review_status': 'pending',
                       'content_limit': {'kind': 'exact_short_excerpt', 'max_chars': 300, 'entire_article_retained': False},
                       'original_http_observation': observation, 'retained_evidence_span': {'start': 0, 'end': len(excerpt)},
                       'industry_classification': {'relevant': True, 'ai_related': True, 'event_types': ['funding'],
                           'topic_ids': ['virtual-cell'], 'method': 'external-short-excerpt', 'version': VERSION, 'review_status': 'unreviewed'},
                       'classification': {'in_scope': True, 'topic_ids': ['virtual-cell'], 'labels': [], 'version': VERSION}}
            inserted = conn.execute('''INSERT INTO raw_items(id,source_id,external_id,canonical_url,published_at,
              fetched_at,title,raw_payload,content_text,content_hash) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
              ON CONFLICT(source_id,content_hash) DO NOTHING RETURNING id''',
              (rid, sid, 'funding-clip:' + clip['clip_key'], clip['url'], stamp(clip['published_at']),
               stamp(clip['observed_at']), clip['title'], Jsonb(payload), excerpt, content_hash)).fetchone()
            if inserted:
                result['raw_records_created'] += 1
            else:
                saved = conn.execute('SELECT id,title,content_text,canonical_url FROM raw_items WHERE source_id=%s AND content_hash=%s',
                                     (sid, content_hash)).fetchone()
                required(saved and saved['content_text'] == excerpt and saved['title'] == clip['title']
                         and saved['canonical_url'] == clip['url'], 'Existing raw record was edited; preserve it')
                rid = saved['id']
            candidate_id = uuid.uuid5(NS, 'candidate:' + clip['clip_key'])
            queued = conn.execute('''INSERT INTO industry_candidates(id,raw_item_id,canonical_url,suggested_type,status)
              VALUES(%s,%s,%s,'funding','pending') ON CONFLICT(canonical_url) DO NOTHING RETURNING id''',
              (candidate_id, rid, clip['url'])).fetchone()
            if queued:
                result['candidates_created'] += 1
                audit(conn, ACTOR, 'import_pending_funding_clip', 'candidate', candidate_id,
                      after={'raw_item_id': rid, 'clip_key': clip['clip_key'], 'status': 'pending', 'body_sha256': clip['body_sha256']})
        conn.execute('INSERT INTO seed_imports(filename,checksum,metadata) VALUES(%s,%s,%s)',
                     (filename, checksum, Jsonb({'version': VERSION, 'clip_count': 2, 'events_written': 0,
                                               'relationships_written': 0, 'candidate_status': 'pending'})))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument('--verify-captures', action='store_true',
                        help='Require local full HTML captures as well as the pinned public manifest')
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--allow-remote', action='store_true')
    args = parser.parse_args()
    data, checksum = load_manifest(args.manifest, require_captures=args.verify_captures)
    if not args.apply:
        result = plan(data, checksum)
    else:
        from scripts.manage import load_env
        from psycopg.conninfo import conninfo_to_dict
        load_env()
        settings = conninfo_to_dict(os.environ.get('DATABASE_URL', ''))
        local = settings.get('host') in ('localhost', '127.0.0.1', '::1') and settings.get('hostaddr') in (None, '127.0.0.1', '::1')
        required(args.allow_remote or local, 'Remote writes require explicit --apply --allow-remote')
        with connection() as conn:
            result = import_clips(conn, args.manifest)
    print(json.dumps(result, ensure_ascii=False, indent=2, default=str))


if __name__ == '__main__':
    main()
