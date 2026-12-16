#!/usr/bin/env python3
"""Reviewable, transaction-owned funding facts supplement.

CLI validates offline only: it does not read .env, fetch, connect or publish.
The caller may invoke import_relations(conn) on a dict-row psycopg connection
inside its own transaction after reviewing the pinned manifest and source state.
Existing sources must already be verified; this importer never changes them.
"""
import argparse
import copy
import datetime as dt
import hashlib
from html.parser import HTMLParser
import json
from pathlib import Path
import re
import sys
import uuid
from urllib.parse import urlsplit
from psycopg.pq import TransactionStatus

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from backend.db import Jsonb, audit
from backend.identity import normalize

DEFAULT_MANIFEST = ROOT / 'docs/bootstrap/bioai_funding_relations_v1.json'
MANIFEST_SHA256 = '2b20727238475fec0d77fadf2274b3d39f182f0c0bdb342f444158e578936967'
VERSION = 'funding-relations-2026-12-v1'
ACTOR = 'operator:agent-assisted-funding-review-2026-12'
NS = uuid.UUID('c1b5a87e-16d0-46f1-949c-eb75db30b714')


def required(condition, message):
    if not condition:
        raise ValueError(message)


def stamp(value):
    result = dt.datetime.fromisoformat(value)
    required(result.tzinfo is not None, 'Timezone required')
    return result


def stable(kind, key):
    return uuid.uuid5(NS, kind + ':' + key)


def load_manifest(path=DEFAULT_MANIFEST):
    payload = Path(path).read_bytes()
    checksum = hashlib.sha256(payload).hexdigest()
    required(len(payload) <= 240000 and checksum == MANIFEST_SHA256,
             'Pinned funding relations manifest differs from the reviewed version')
    data = _validate_manifest(json.loads(payload), VERSION, 20)
    return data, checksum


def _validate_manifest(data, version, inventory_count):
    """Shared structural checks; each public importer still pins its own file."""
    meta = data['metadata']
    required(meta['version'] == version and meta['inventory_count'] == len(data['inventory']) == inventory_count,
             'Invalid historical record inventory')
    for collection, count in [('sources', 'source_count'), ('entities', 'entity_count'), ('rounds', 'event_count')]:
        required(meta[count] == len(data[collection]), 'Invalid manifest count: ' + collection)
        required(len({x['key'] if collection != 'entities' else x['slug'] for x in data[collection]}) == len(data[collection]),
                 'Duplicate reviewed key')
    sources = {s['key']: s for s in data['sources']}
    entities = {e['slug']: e for e in data['entities']}
    for entity in entities.values():
        required(re.fullmatch('[a-z0-9-]+', entity['slug']) and entity['name_en'] and entity['evidence_names'],
                 'Invalid independent entity identity')
    for source in sources.values():
        u = urlsplit(source['url'])
        required(u.scheme == 'https' and u.hostname and not u.username and not u.password and not u.fragment,
                 'Invalid source URL')
        required(source['excerpt'] == '\n[…]\n'.join(source['excerpt_spans']) and 10 <= len(source['excerpt']) <= 5000,
                 'Invalid attributed funding excerpt')
        if re.search('[\u4e00-\u9fff]', source['excerpt']):
            required(sum(len(q) for q in source['excerpt_spans']) <= 180, 'Chinese short-quotation limit exceeded')
        else:
            required(sum(len(q.split()) for q in source['excerpt_spans']) <= 25, 'English short-quotation limit exceeded')
        required(source['fact_contexts'] and set(source['investor_facts']) ==
                 {n for context in source['fact_contexts'] for n in context['investor_names']},
                 'Structured investor facts lack explicit clause support')
        required(re.fullmatch('[a-f0-9]{64}', source['body_sha256']) and source['http_status'] == 200,
                 'Missing sealed source observation')
        required(stamp(source['published_at']).date().isoformat() == source['published_on'] and
                 stamp(source['observed_at']) >= stamp(source['published_at']), 'Invalid source dates')
    relation_count = 0
    for funding in data['rounds']:
        required(funding['recipient_slug'] in entities and funding['source_keys'] and
                 set(funding['source_keys']) <= sources.keys(), 'Missing round entities or sources')
        required(funding['date_basis'] == 'publication_date_not_completion_date', 'Do not infer closing date')
        required(len({p['entity_slug'] for p in funding['investors']}) == len(funding['investors']),
                 'Duplicate investor in round')
        for party in funding['investors']:
            required(party['entity_slug'] in entities and party['entity_slug'] != funding['recipient_slug'],
                     'Invalid directed investment endpoint')
            required(party['source_keys'] and set(party['source_keys']) <= set(funding['source_keys']),
                     'Relation evidence must belong to its round')
            required(all(party['evidence_name'] in sources[k]['investor_facts'] for k in party['source_keys']),
                     'Investor absent from explicit reviewed clause facts')
        relation_count += len(funding['investors'])
    required(relation_count == meta['relation_count'], 'Invalid directed relation count')
    by_key = {r['key'] for r in data['rounds']}
    reviewed = [x for x in data['inventory'] if x['disposition'] == 'reviewed_group']
    required(all(x['round_key'] in by_key for x in reviewed) and len(reviewed) == len(sources),
             'Historical source coverage is inconsistent')
    return data


class _Text(HTMLParser):
    def __init__(self):
        super().__init__(); self.skip = 0; self.parts = []

    def handle_starttag(self, tag, attrs):
        if tag in ('script', 'style'): self.skip += 1

    def handle_endtag(self, tag):
        if tag in ('script', 'style'): self.skip = max(0, self.skip - 1)

    def handle_data(self, value):
        if not self.skip: self.parts.append(value)


def normalized_html(payload):
    try: text = payload.decode('utf-8')
    except UnicodeDecodeError: text = payload.decode('gb18030', errors='replace')
    parser = _Text(); parser.feed(text)
    return ' '.join(' '.join(parser.parts).split())


def verify_captures(data, index_path, root=ROOT):
    """Optionally recheck the private sealed files; no fetching or credentials."""
    index = json.loads(Path(index_path).read_text())
    count = 0
    for source in data['sources']:
        entry = index[source['key']]
        path = (Path(root) / entry['path']).resolve()
        required(path.is_relative_to(Path(root).resolve()) and path.is_file(), 'Private capture missing or outside root')
        payload = path.read_bytes()
        required(hashlib.sha256(payload).hexdigest() == source['body_sha256'] == entry['body_sha256'],
                 'Private source capture hash mismatch')
        text = normalized_html(payload)
        required(hashlib.sha256(text.encode()).hexdigest() == entry['normalized_sha256'],
                 'Private normalization hash mismatch')
        pos = 0
        for span in source['excerpt_spans']:
            start = text.find(span, pos)
            required(start >= 0, 'Exact source evidence missing from sealed capture')
            pos = start + len(span)
        for context in source['fact_contexts']:
            clause = text[context['normalized_start']:context['normalized_end']]
            required(hashlib.sha256(clause.encode()).hexdigest() == context['context_sha256'] and
                     all(name in clause for name in context['investor_names']),
                     'Structured investor fact clause hash mismatch')
        count += 1
    return count


def plan(data, checksum):
    return {'status': 'dry_run', 'checksum': checksum, 'version': VERSION,
            'historical_records_reviewed': len(data['inventory']), 'source_count': len(data['sources']),
            'events_planned': len(data['rounds']), 'investment_relations_planned': data['metadata']['relation_count'],
            'graph_only_entities_if_missing': len(data['entities']),
            'unresolved_records': [x for x in data['inventory'] if x['disposition'] != 'reviewed_group'],
            'writes_database': False, 'uses_network': False, 'loads_credentials': False,
            'changes_source_verification': False, 'enables_sources': False}


def _entity_map(conn, data):
    rows = conn.execute('SELECT id,slug,name_zh,name_en,aliases,seed_payload,include_in_company_wall,status FROM companies FOR UPDATE').fetchall()
    by_slug = {r['slug']: r for r in rows}
    names = {}
    for row in rows:
        values = [row['name_zh'], row['name_en']] + list(row['aliases'] or [])
        for value in values:
            if value: names.setdefault(normalize(value), set()).add(row['id'])
    for alias in conn.execute('SELECT company_id,normalized FROM company_aliases WHERE verification_status<>\'rejected\' FOR UPDATE').fetchall():
        names.setdefault(alias['normalized'], set()).add(alias['company_id'])
    ids, create = {}, []
    for entity in data['entities']:
        values = [entity['name_en'], entity['name_zh']] + entity['evidence_names']
        owners = set().union(*(names.get(normalize(n), set()) for n in values if n))
        old = by_slug.get(entity['slug'])
        if old:
            required(old['id'] in owners and owners <= {old['id']}, 'Existing entity identity conflict: ' + entity['slug'])
            ids[entity['slug']] = old['id']
        elif owners:
            required(len(owners) == 1, 'Ambiguous existing entity name: ' + entity['slug'])
            ids[entity['slug']] = next(iter(owners))
        else:
            cid = stable('entity', entity['slug']); ids[entity['slug']] = cid; create.append(entity)
            for n in values:
                if n: names.setdefault(normalize(n), set()).add(cid)
    return ids, create


def _source_map(conn, data):
    result = {}
    for source in data['sources']:
        rows = conn.execute('''SELECT r.*,s.verified,s.verification_status,s.registry_key,s.company_id,
            c.slug AS source_company_slug FROM raw_items r JOIN sources s ON s.id=r.source_id
            LEFT JOIN companies c ON c.id=s.company_id
            WHERE r.canonical_url=%s AND s.registry_key=%s
            ORDER BY r.fetched_at DESC,r.id FOR SHARE OF r,s''',
            (source['url'], source['registry_key'])).fetchall()
        required(rows, 'Missing existing reviewed record: ' + source['key'])
        latest = rows[0]
        required(latest['verified'] and latest['verification_status'] == 'verified',
                 'Existing source is not verified; preserve withdrawal: ' + source['key'])
        required(latest['source_company_slug'] == source['company_slug'] and latest['title'] == source['title'],
                 'Existing raw identity/title conflict: ' + source['key'])
        body = latest['raw_payload'] or {}
        required(body.get('content_level') != 'index_metadata' and not body.get('academic') and
                 body.get('classification', {}).get('in_scope') is not False and
                 body.get('industry_classification', {}).get('relevant') is not False,
                 'Preserve existing public scope exclusion: ' + source['key'])
        q = conn.execute('SELECT status FROM industry_candidates WHERE canonical_url=%s FOR UPDATE', (source['url'],)).fetchone()
        required(not q or q['status'] != 'dismissed', 'Preserve dismissed funding candidate: ' + source['key'])
        result[source['key']] = rows
    return result


def _event_map(conn, data, ids):
    sources = {s['key']: s for s in data['sources']}
    events = {}
    for funding in data['rounds']:
        urls = [sources[k]['url'] for k in funding['source_keys']]
        rows = conn.execute('''SELECT DISTINCT e.* FROM events e
            LEFT JOIN event_evidence v ON v.event_id=e.id LEFT JOIN raw_items r ON r.id=v.raw_item_id
            WHERE e.id=%s OR e.details->>'funding_round_key'=%s OR
            (e.event_type='funding' AND r.canonical_url=ANY(%s))''',
            (stable('event', funding['key']), funding['key'], urls)).fetchall()
        required(len(rows) <= 1, 'Multiple existing funding events for one reviewed round: ' + funding['key'])
        if rows:
            old = rows[0]
            required(old['review_status'] == 'approved', 'Preserve unpublished/rejected funding event: ' + funding['key'])
            required(old['event_type'] == 'funding', 'Existing event identity conflict')
            required(old['details'].get('funding_round_key', funding['key']) == funding['key'], 'Existing round key conflict')
            for field in ('stage', 'amount'):
                required(not old['details'].get(field) or old['details'][field] == funding[field],
                         'Existing reviewed funding ' + field + ' conflict: ' + funding['key'])
            recipient = conn.execute('SELECT 1 FROM event_entities WHERE event_id=%s AND entity_type=\'company\' AND entity_id=%s',
                                     (old['id'], ids[funding['recipient_slug']])).fetchone()
            required(recipient, 'Existing event recipient cannot be independently matched: ' + funding['key'])
            events[funding['key']] = (old['id'], True)
        else:
            events[funding['key']] = (stable('event', funding['key']), False)
    return events


def import_relations(conn, path=DEFAULT_MANIFEST, actor=ACTOR):
    """Append reviewed events/evidence/edges atomically; never commit the caller.

    A pinned rerun is a no-op, including after later operator corrections. Before
    the first write, withdrawn sources, dismissed candidates, rejected events,
    entity ambiguity and conflicting existing rounds abort without any changes.
    Explicitly matched approved events are reused without overwriting fields.
    Sources and existing raw records, aliases, directory flags and candidates
    remain untouched; expanded excerpts are new immutable raw evidence versions.
    """
    data, checksum = load_manifest(path)
    return _import_reviewed(conn, data, checksum, DEFAULT_MANIFEST.name, VERSION, actor)


def _import_reviewed(conn, data, checksum, filename, version, actor):
    """Apply already pinned/validated facts; private shared implementation."""
    result = {'status': 'imported', 'checksum': checksum, 'entities_created': 0,
              'events_created': 0, 'events_reused': 0, 'raw_evidence_created': 0,
              'evidence_links_created': 0, 'relations_created': 0,
              'sources_changed': 0, 'candidates_changed': 0, 'directory_entries_added': 0}
    sources = {s['key']: s for s in data['sources']}
    required(not conn.autocommit, 'Caller-owned non-autocommit connection required')
    # Force an implicit caller-owned outer transaction before entering our
    # savepoint. conn.transaction() on an idle connection would otherwise commit
    # on exit, even though the caller has not accepted the complete operation.
    if conn.info.transaction_status == TransactionStatus.IDLE:
        conn.execute('SELECT 1')
    with conn.transaction():
        conn.execute('SELECT pg_advisory_xact_lock(724091499)')
        old_receipt = conn.execute('SELECT 1 FROM seed_imports WHERE filename=%s AND checksum=%s',
                                  (filename, checksum)).fetchone()
        if old_receipt:
            return {**result, 'status': 'already_imported'}
        ids, new_entities = _entity_map(conn, data)
        originals = _source_map(conn, data)
        event_ids = _event_map(conn, data, ids)
        for entity in new_entities:
            cid = ids[entity['slug']]
            payload = {'entity_kind': entity['entity_kind'], 'graph_only': True,
                       'origin': version, 'review_method': 'agent_assisted_source_fact_review',
                       'identity_names_as_disclosed': entity['evidence_names']}
            conn.execute('''INSERT INTO companies(id,slug,name_zh,name_en,track,priority,include_in_company_wall,notes,seed_payload)
                VALUES(%s,%s,%s,%s,'生物医药','P0',false,%s,%s)''',
                (cid, entity['slug'], entity['name_zh'], entity['name_en'],
                 '公开融资原文中具名的图谱实体；未加入公司黄页，未据简称推定法律主体。', Jsonb(payload)))
            for name, kind in [(entity['name_en'], 'name_en'), (entity['name_zh'], 'name_zh')]:
                if name:
                    conn.execute('''INSERT INTO company_aliases(company_id,alias,normalized,alias_type,verification_status)
                        VALUES(%s,%s,%s,%s,'manual_reviewed') ON CONFLICT DO NOTHING''',
                        (cid, name, normalize(name), kind))
            audit(conn, actor, 'create_funding_graph_entity', 'company', cid, after=payload)
            result['entities_created'] += 1
        for funding in data['rounds']:
            eid, reused = event_ids[funding['key']]
            if reused:
                result['events_reused'] += 1
            else:
                details = {k: v for k, v in funding.items() if k not in ('title', 'published_at', 'source_keys', 'investors')}
                details.update(amount=funding['amount'], stage=funding['stage'], funding_round_key=funding['key'],
                               reviewed_by=actor, review_method='agent_assisted_source_fact_review',
                               investors=[{**p, 'source_urls': [sources[k]['url'] for k in p['source_keys']]} for p in funding['investors']],
                               funding_source_evidence=[{k: sources[key][k] for k in ('key','url','body_sha256','observed_at','fact_contexts')}
                                   for key in funding['source_keys']])
                conn.execute('''INSERT INTO events(id,request_id,event_type,title,summary,published_at,confidence,
                    review_status,extraction_version,track,details)
                    VALUES(%s,%s,'funding',%s,%s,%s,0.900,'approved',%s,'生物医药',%s)''',
                    (eid, stable('request', funding['key']), funding['title'],
                     funding['review_note'] or '公开原文明确披露本轮融资及具名投资方；日期为公告日期。',
                     stamp(funding['published_at']), version, Jsonb(details)))
                result['events_created'] += 1
            support_raw_ids = {}
            for key in funding['source_keys']:
                source = sources[key]; records = originals[key]; latest = records[0]
                excerpt = source['excerpt']
                matching = next((r for r in records if excerpt in (r['content_text'] or '')), None)
                if matching:
                    rid = matching['id']; content = matching['content_text']
                else:
                    raw_payload = copy.deepcopy(latest['raw_payload'] or {})
                    raw_payload.update(format='funding_relation_evidence', parser_version=version,
                        content_is_full_text=False, content_level='short_excerpt',
                        origin_verified_only=False, review_status='agent_assisted_fact_reviewed',
                        prior_raw_item_id=str(latest['id']),
                        content_limit={'kind':'attributed_short_excerpt_and_structured_funding_facts', 'max_chars':180,
                            'max_english_words':25, 'entire_article_retained':False, 'facts_and_investor_names_only':True},
                        funding_relation_review={'round_key': funding['key'], 'reviewed_by': actor,
                            'review_method': 'agent_assisted_source_fact_review', 'manifest_checksum': checksum},
                        original_http_observation={k: source[k] for k in ('url','body_sha256','observed_at','http_date','http_status','published_on','date_precision')},
                        excerpt_spans=source['excerpt_spans'], investor_facts=source['investor_facts'],
                        fact_contexts=source['fact_contexts'])
                    content_hash = hashlib.sha256(json.dumps([source['url'], source['title'], source['published_at'], excerpt, version],
                                                               ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()
                    rid = stable('raw', key + ':' + content_hash); content = excerpt
                    created = conn.execute('''INSERT INTO raw_items(id,source_id,external_id,canonical_url,published_at,fetched_at,
                        title,raw_payload,content_text,content_hash) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
                        ON CONFLICT DO NOTHING RETURNING id''',
                        (rid, latest['source_id'], latest['external_id'] or 'funding-relations:' + key,
                         source['url'], stamp(source['published_at']), stamp(source['observed_at']), source['title'],
                         Jsonb(raw_payload), content, content_hash)).fetchone()
                    required(created, 'Concurrent funding raw conflict; preserve existing evidence')
                    result['raw_evidence_created'] += 1
                support_raw_ids[key] = str(rid)
                start = content.index(excerpt)
                added = conn.execute('''INSERT INTO event_evidence(event_id,raw_item_id,evidence_text,evidence_start,evidence_end)
                    VALUES(%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING event_id''',
                    (eid, rid, excerpt, start, start + len(excerpt))).fetchone()
                result['evidence_links_created'] += bool(added)
                # Link earlier public short versions when their exact saved quote
                # is known. Never rewrite that raw row to expand its evidence.
                for original in records:
                    anchors = ([source['prior_excerpt']] if source.get('prior_excerpt') else []) + source['excerpt_spans']
                    prior = next((q for q in anchors if q in (original['content_text'] or '')), None)
                    if original['id'] == rid or not prior:
                        continue
                    pos = original['content_text'].index(prior)
                    added = conn.execute('''INSERT INTO event_evidence(event_id,raw_item_id,evidence_text,evidence_start,evidence_end)
                        VALUES(%s,%s,%s,%s,%s) ON CONFLICT DO NOTHING RETURNING event_id''',
                        (eid, original['id'], prior, pos, pos + len(prior))).fetchone()
                    result['evidence_links_created'] += bool(added)
            all_slugs = [funding['recipient_slug']] + [p['entity_slug'] for p in funding['investors']]
            for slug in all_slugs:
                role = 'recipient' if slug == funding['recipient_slug'] else 'investor'
                conn.execute('''INSERT INTO event_entities(event_id,entity_type,entity_id,role)
                    VALUES(%s,'company',%s,%s) ON CONFLICT DO NOTHING''', (eid, ids[slug], role))
            for party in funding['investors']:
                added = conn.execute('''INSERT INTO relations(id,subject_type,subject_id,predicate,object_type,object_id,event_id,confidence)
                    VALUES(%s,'company',%s,'invests_in','company',%s,%s,0.900) ON CONFLICT DO NOTHING RETURNING id''',
                    (stable('relation', funding['key'] + ':' + party['entity_slug']), ids[party['entity_slug']],
                     ids[funding['recipient_slug']], eid)).fetchone()
                result['relations_created'] += bool(added)
            audit(conn, actor, 'import_reviewed_funding_relations', 'event', eid,
                  after={'funding_round_key': funding['key'], 'reused_existing_event': reused,
                         'investors': funding['investors'], 'support_raw_ids': support_raw_ids, 'checksum': checksum})
        conn.execute('INSERT INTO seed_imports(filename,checksum,metadata) VALUES(%s,%s,%s)',
                     (filename, checksum, Jsonb({'version': version, **result})))
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--manifest', type=Path, default=DEFAULT_MANIFEST)
    parser.add_argument('--capture-index', type=Path, help='Optional private sealed-capture index to verify offline')
    args = parser.parse_args()
    data, checksum = load_manifest(args.manifest)
    result = plan(data, checksum)
    if args.capture_index:
        result['private_captures_verified'] = verify_captures(data, args.capture_index)
    print(json.dumps(result, ensure_ascii=False, indent=2))


if __name__ == '__main__':
    main()
