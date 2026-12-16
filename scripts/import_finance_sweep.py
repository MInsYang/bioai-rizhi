#!/usr/bin/env python3
"""Validate the pinned financing sweep offline, or import with a caller-owned PG.

CLI: .venv/bin/python scripts/import_finance_sweep.py [--capture-dir PRIVATE_DIR]
Python: with conn.transaction(): import_sweep(conn)
The CLI never loads credentials, fetches URLs, connects to PG or applies writes.
Imports add disabled sources, exact excerpts and pending candidates only.
"""
import argparse
import datetime as dt
from email.utils import parsedate_to_datetime
import hashlib
import json
from pathlib import Path
import re
import sys
from urllib.parse import urlsplit
import uuid

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from backend.db import Jsonb, audit
from backend.public_api import FUNDING_TITLE_PATTERN, FUNDING_NOISE_PATTERN

DEFAULT_MANIFEST = ROOT / 'docs/bootstrap/bioai_finance_sweep_v1.json'
MANIFEST_SHA256 = 'aa062cd0eaa9d70aa059b8352d3450864da0273c3ac33665035dcfcb69e2fdd8'
VERSION = 'finance-sweep-2026-12-v1'
ACTOR = 'operator:finance-sweep'
NS = uuid.UUID('b88502c6-2d23-45b6-873d-92972a2028ac')


def required(condition, message):
    if not condition:
        raise ValueError(message)


def stamp(value):
    result = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    required(result.tzinfo is not None, 'Timestamp must include a timezone')
    return result


def title_is_funding(title):
    """Offline equivalent of the public PG predicates; tested against real PG."""
    convert = lambda pattern: pattern.replace('[[:space:]]', r'\s')
    return bool(re.search(convert(FUNDING_TITLE_PATTERN), title, re.I)
                and not re.search(convert(FUNDING_NOISE_PATTERN), title, re.I))


def load_manifest(path=DEFAULT_MANIFEST):
    payload = Path(path).read_bytes()
    required(len(payload) <= 60000, 'Bounded finance manifest required')
    checksum = hashlib.sha256(payload).hexdigest()
    required(checksum == MANIFEST_SHA256, 'Pinned finance manifest differs from reviewed version')
    data = json.loads(payload)
    metadata, clips = data['metadata'], data['clips']
    required(metadata['version'] == VERSION and metadata['clip_count'] == len(clips), 'Manifest version/count mismatch')
    companies = {c['slug']: c for c in data['companies']}
    required(len(companies) == len(data['companies']) == metadata['company_count'], 'Company identity count mismatch')
    required(0 < len(clips) <= 30, 'Bounded nonempty clip list required')
    seen_urls, seen_keys = set(), set()
    for clip in clips:
        parsed = urlsplit(clip['url'])
        required(parsed.scheme == 'https' and parsed.hostname and not parsed.username and not parsed.password,
                 'Public HTTPS article URL required')
        required(clip['company_slug'] in companies and clip['http_status'] == 200, 'Verified existing-company evidence required')
        required(clip['url'] not in seen_urls and clip['registry_key'] not in seen_keys, 'Duplicate manifest URL/key')
        seen_urls.add(clip['url']); seen_keys.add(clip['registry_key'])
        required(title_is_funding(clip['title']), 'Original title fails the public funding predicate: ' + clip['title'])
        required(dt.date.fromisoformat(clip['published_on']) == stamp(clip['published_at']).date(), 'Publication day mismatch')
        observed = stamp(clip['observed_at'])
        required(stamp(clip['published_at']) <= observed, 'Publication follows observation')
        required(parsedate_to_datetime(clip['http_date']) <= observed, 'Observation predates HTTP response')
        required(re.fullmatch(r'[0-9a-f]{64}', clip['body_sha256']) and clip['bytes'] > 0, 'Transport hash/size required')
        required(clip['excerpt'] == ' … '.join(clip['excerpt_spans']) and all(clip['excerpt_spans']), 'Exact attributed excerpt spans required')
        chinese = bool(re.search(r'[\u4e00-\u9fff]', clip['excerpt']))
        required(0 < len(clip['excerpt']) <= 180 if chinese else 0 < len(clip['excerpt'].split()) <= 25,
                 'Short excerpt limit exceeded')
        required(clip['amount_basis'] in ('round', 'cumulative_not_round'), 'Amount interpretation required')
        required(clip['amount_basis'] != 'cumulative_not_round' or bool(clip['interpretation_note']), 'Cumulative amount needs an explicit note')
        required(not any(key.startswith('snapshot') for key in clip), 'Private captures must not be in the public manifest')
    return data, checksum


def verify_captures(data, directory):
    """Optional offline provenance check; private HTML is never loaded by import."""
    from html.parser import HTMLParser
    class Text(HTMLParser):
        def __init__(self):
            super().__init__(); self.skip = 0; self.text = []
        def handle_starttag(self, tag, attrs):
            if tag in ('script', 'style'): self.skip += 1
        def handle_endtag(self, tag):
            if tag in ('script', 'style'): self.skip = max(0, self.skip - 1)
        def handle_data(self, value):
            if not self.skip: self.text.append(value)
    directory = Path(directory).resolve()
    for clip in data['clips']:
        body_file = directory / (clip['clip_key'] + '.html')
        meta_file = directory / (clip['clip_key'] + '.meta.json')
        required(all(f.is_file() and not f.is_symlink() for f in (body_file, meta_file)), 'Private capture missing')
        body = body_file.read_bytes(); meta = json.loads(meta_file.read_bytes())
        required(hashlib.sha256(body).hexdigest() == clip['body_sha256'] and len(body) == clip['bytes'], 'Private article hash/size mismatch')
        required(meta['status'] == 200 and meta['url'] == meta['final_url'] == clip['url']
                 and all(meta[k] == clip[k] for k in ('body_sha256', 'http_date', 'observed_at')),
                 'Private HTTP URL/status/date mismatch')
        parser = Text(); parser.feed(body.decode('utf-8'))
        text = ' '.join(' '.join(parser.text).split()); position = 0
        for span in clip['excerpt_spans']:
            found = text.find(span, position)
            required(found >= 0, 'Exact short quotation missing from private body')
            position = found + len(span)
        required(clip['publication_date_raw'] in text, 'Original article date absent from private body')
        required(clip['title'] in text, 'Original article title absent from private body')
    return len(data['clips'])


def plan(data, checksum):
    return {'status': 'dry_run', 'checksum': checksum, 'clip_count': len(data['clips']),
            'clips': [{k: c[k] for k in ('company_slug', 'registry_key', 'url', 'title', 'published_on', 'amount_basis')} for c in data['clips']],
            'loads_credentials': False, 'uses_network': False, 'sources_enabled': False,
            'candidate_status': 'pending', 'writes_database': False, 'writes_events': False, 'writes_relationships': False}


def source_config(clip, checksum):
    return {'content_domain': 'industry', 'collection_mode': 'manual_short_excerpt',
            'cloud_runtime_enabled': False, 'official_industry_source': clip['is_official'],
            'official_company_source': clip['is_official'], 'origin_verified_only': True,
            'allowed_hosts': [urlsplit(clip['url']).hostname], 'allowed_urls': [clip['url']],
            'manifest_version': VERSION, 'manifest_checksum': checksum, 'clip_key': clip['clip_key'],
            'publisher': clip['publisher'], 'review_scope': 'Article origin and exact excerpt only; financing facts remain unreviewed'}


def import_sweep(conn, path=DEFAULT_MANIFEST):
    """Insert once inside the caller's transaction; never commit or overwrite.

    Existing source/raw/candidate collisions abort the sweep, preserving all
    operator state. A completed manifest rerun is a no-op even after later edits.
    Nested conn.transaction() creates a savepoint; caller rollback remains final.
    """
    data, checksum = load_manifest(path)
    result = {'status': 'imported', 'checksum': checksum, 'sources_created': 0,
              'raw_records_created': 0, 'candidates_created': 0, 'events_written': 0, 'relationships_written': 0}
    with conn.transaction():
        conn.execute('SELECT pg_advisory_xact_lock(724091448)')
        filename = Path(path).name
        if conn.execute('SELECT 1 FROM seed_imports WHERE filename=%s AND checksum=%s', (filename, checksum)).fetchone():
            return {**result, 'status': 'already_imported'}
        company_ids = {}
        for company in data['companies']:
            row = conn.execute('SELECT id,official_website FROM companies WHERE slug=%s FOR UPDATE', (company['slug'],)).fetchone()
            required(row and row['official_website'] == company['official_website'], 'Existing company identity mismatch: ' + company['slug'])
            company_ids[company['slug']] = row['id']
        # Preflight every URL before the first insertion, including other sources.
        for clip in data['clips']:
            eligibility = conn.execute('SELECT %s ~* %s AS funding, %s !~* %s AS clean',
                                       (clip['title'], FUNDING_TITLE_PATTERN, clip['title'], FUNDING_NOISE_PATTERN)).fetchone()
            required(eligibility['funding'] and eligibility['clean'], 'Original title fails the live PG funding predicate')
            old = conn.execute('SELECT id FROM sources WHERE registry_key=%s OR url=%s FOR UPDATE', (clip['registry_key'], clip['url'])).fetchone()
            required(not old, 'Existing source conflict; preserve operator source: ' + clip['registry_key'])
            old = conn.execute('SELECT id FROM raw_items WHERE canonical_url=%s FOR UPDATE', (clip['url'],)).fetchone()
            required(not old, 'Existing raw URL conflict; preserve existing record: ' + clip['url'])
            old = conn.execute('SELECT id FROM industry_candidates WHERE canonical_url=%s FOR UPDATE', (clip['url'],)).fetchone()
            required(not old, 'Existing candidate URL conflict; preserve editorial state: ' + clip['url'])
        for clip in data['clips']:
            key = clip['registry_key']; sid = uuid.uuid5(NS, 'source:' + key); cid = company_ids[clip['company_slug']]
            config = source_config(clip, checksum)
            created = conn.execute('''INSERT INTO sources(id,company_id,registry_key,name,source_type,url,poll_profile,adapter,
              config,enabled,verified,verification_status,verified_at,next_poll_at)
              VALUES(%s,%s,%s,%s,'funding_clip',%s,'P0','unsupported',%s,false,true,'verified',%s,NULL)
              ON CONFLICT DO NOTHING RETURNING id''',
              (sid, cid, key, clip['publisher'], clip['url'], Jsonb(config), stamp(clip['observed_at']))).fetchone()
            required(created, 'Concurrent source conflict; existing state preserved')
            review = {'scope': '仅确认公告出处和短摘录；融资事实、金额口径及关系维持待审',
                      'company_official_source': clip['is_official'], 'publisher': clip['publisher'],
                      'body_sha256': clip['body_sha256'], 'observed_at': clip['observed_at'], 'manifest_checksum': checksum}
            conn.execute('''INSERT INTO verification_reviews(id,source_id,decision,method,evidence_url,evidence_text,reviewer)
              VALUES(%s,%s,'verified','manual_review',%s,%s,%s)''',
              (uuid.uuid5(NS, 'origin-review:' + key), sid, clip['url'], json.dumps(review, ensure_ascii=False), ACTOR))
            audit(conn, ACTOR, 'import_finance_sweep_source', 'source', sid, after=config)
            result['sources_created'] += 1
            excerpt = clip['excerpt']
            content_hash = hashlib.sha256(json.dumps([clip['url'], clip['title'], clip['published_at'], excerpt],
                                                     ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
            rid = uuid.uuid5(NS, 'raw:' + key + ':' + content_hash)
            observation = {k: clip[k] for k in ('url', 'published_on', 'publication_date_raw', 'publication_date_precision',
                                              'observed_at', 'http_date', 'body_sha256', 'bytes', 'http_status')}
            payload = {'format': 'curated_finance_clip', 'parser_version': VERSION, 'source_company_id': str(cid),
                       'content_is_full_text': False, 'content_level': 'short_excerpt',
                       'official_company_source': clip['is_official'], 'origin_verified_only': True, 'review_status': 'pending',
                       'content_limit': {'kind': 'attributed_short_excerpt', 'max_chars': 180, 'max_english_words': 25, 'entire_article_retained': False},
                       'original_http_observation': observation, 'excerpt_spans': clip['excerpt_spans'],
                       'amount_basis': clip['amount_basis'], 'interpretation_note': clip['interpretation_note'],
                       'retained_evidence_span': {'start': 0, 'end': len(excerpt)},
                       'industry_classification': {'relevant': True, 'event_types': ['funding'], 'topic_ids': [],
                           'method': 'reviewed-origin-short-excerpt', 'version': VERSION, 'review_status': 'unreviewed'},
                       'classification': {'in_scope': True, 'topic_ids': [], 'labels': [], 'version': VERSION}}
            created = conn.execute('''INSERT INTO raw_items(id,source_id,external_id,canonical_url,published_at,fetched_at,title,
              raw_payload,content_text,content_hash) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
              ON CONFLICT DO NOTHING RETURNING id''',
              (rid, sid, 'finance-sweep:' + clip['clip_key'], clip['url'], stamp(clip['published_at']),
               stamp(clip['observed_at']), clip['title'], Jsonb(payload), excerpt, content_hash)).fetchone()
            required(created, 'Concurrent raw conflict; existing record preserved')
            result['raw_records_created'] += 1
            qid = uuid.uuid5(NS, 'candidate:' + key)
            created = conn.execute('''INSERT INTO industry_candidates(id,raw_item_id,canonical_url,suggested_type,status)
              VALUES(%s,%s,%s,'funding','pending') ON CONFLICT DO NOTHING RETURNING id''', (qid, rid, clip['url'])).fetchone()
            required(created, 'Concurrent candidate conflict; editorial state preserved')
            audit(conn, ACTOR, 'import_finance_sweep_candidate', 'candidate', qid,
                  after={'raw_item_id': rid, 'status': 'pending', 'body_sha256': clip['body_sha256']})
            result['candidates_created'] += 1
        conn.execute('INSERT INTO seed_imports(filename,checksum,metadata) VALUES(%s,%s,%s)',
                     (filename, checksum, Jsonb({'version': VERSION, 'clip_count': len(data['clips']),
                                               'events_written': 0, 'relationships_written': 0, 'candidate_status': 'pending'})))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument('--capture-dir', type=Path, help='Optionally verify the private local HTTP captures offline')
    args = parser.parse_args()
    data, checksum = load_manifest(args.manifest)
    result = plan(data, checksum)
    if args.capture_dir:
        result['private_captures_verified'] = verify_captures(data, args.capture_dir)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
