#!/usr/bin/env python3
"""Apply a reviewed company directory supplement, independently of feed activation.

The command line validates offline by default. Programmatic callers provide an
open psycopg dict-row connection. Import after base, focus and Vitaura registries.
Source verification here concerns the identity of a section, never its content.
"""
import argparse
import datetime as dt
import hashlib
import json
import re
import sys
from pathlib import Path
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from backend.db import Jsonb, connection
from backend.identity import normalize
from backend.seed import stable

MANIFEST = ROOT / 'docs/bootstrap/bioai_directory_sweep_v1.json'
PIN = '8fd543b42bff545c7825d68cec1bf308d05cb2bc36628e13a2f49c75beb116be'
ACTOR = 'operator:directory-sweep-2026-12'
KINDS = {'newsroom': 'Newsroom', 'blog': 'Blog', 'investor_relations': 'Investor relations',
         'publications': 'Publications', 'homepage': 'Website'}
TOPICS = {'virtual-cell', 'organoid', 'virtual-organ', 'virtual-embryo', 'drug-discovery'}


def require(ok, message):
    if not ok:
        raise ValueError(message)


def domain(value):
    u = urlsplit(value)
    require(u.scheme == 'https' and u.hostname and not u.username and not u.password and
            u.port in (None, 443) and not any(ch.isspace() for ch in value), 'Invalid HTTPS URL')
    return u.hostname.removeprefix('www.')


def same_domain(root, url):
    host, anchor = domain(url), domain(root)
    return host == anchor or host.endswith('.' + anchor)


def load_manifest(path=MANIFEST):
    data = Path(path).read_bytes()
    require(len(data) < 500000 and hashlib.sha256(data).hexdigest() == PIN, 'Unreviewed directory manifest')
    d = json.loads(data)
    for kind, label in [('companies', 'company'), ('corrections', 'correction'), ('sections', 'section'),
                        ('profiles', 'profile'), ('topics', 'topic_company'), ('bios', 'bio')]:
        require(len(d[kind]) == d['metadata'][label + '_count'], 'Incorrect manifest count')
        for row in d[kind]:
            require(re.fullmatch('[a-z0-9-]+', row['slug']), 'Invalid company key')
            if kind != 'topics':
                require(dt.datetime.fromisoformat(row['observed_at']).tzinfo, 'Observation time required')
    for c in d['companies']:
        require((c['name_en'] or c['name_zh']) and c['region'] and c['focus'] and c['quote']
                and c['track'] in ('AI与模型数据', '生物医药', '测序与多组学')
                and same_domain(c['official_website'], c['evidence_url'])
                and re.fullmatch('[0-9a-f]{64}', c['body_sha256']), 'Missing identity evidence')
    for c in d['corrections']:
        require(same_domain(c['after']['official_website'], c['evidence_url']) and c['matched_name'],
                'Correction lacks matching official page')
    for b in d['bios']:
        require(0 < len(b['notes']) <= 240 and same_domain(b['official_website'], b['evidence_url'])
                and re.fullmatch('[a-f0-9]{64}', b['text_sha256']), 'Invalid company description')
    for t in d['topics']:
        require(t['topic_ids'] and set(t['topic_ids']) <= TOPICS and same_domain(t['official_website'], t['evidence_url']),
                'Unknown directory topic or invalid evidence')
    for r in d['sections'] + d['profiles']:
        require(r['proof'] and same_domain(r['official_website'], r['home_url']), 'Missing website backlink')
        if r['source_type'] == 'social':
            require(domain(r['url']) in ('x.com', 'twitter.com', 'linkedin.com', 'youtube.com'), 'Invalid profile host')
        else:
            require(r['source_type'] in KINDS and same_domain(r['official_website'], r['url']),
                    'Unrelated official link for ' + r['slug'])
    return d


def import_directory(conn, path=MANIFEST):
    d = load_manifest(path)
    result = dict(status='imported', companies_created=0, corrections=0, topics=0,
                  sections=0, profiles_pending=0, homepages=0, sources_preserved=0)
    with conn.transaction():
        conn.execute('SELECT pg_advisory_xact_lock(724091402)')
        if conn.execute('SELECT 1 FROM seed_imports WHERE filename=%s AND checksum=%s', (MANIFEST.name, PIN)).fetchone():
            return {**result, 'status': 'already_imported'}
        rows = conn.execute('SELECT id,slug,name_zh,name_en,aliases,official_website,priority,focus,notes,seed_payload FROM companies FOR UPDATE').fetchall()
        companies = {r['slug']: r for r in rows}
        existing = conn.execute('SELECT company_id,normalized,alias,alias_type,verification_status FROM company_aliases FOR UPDATE').fetchall()
        owners = {}
        old_alias = {}
        for a in existing:
            owners.setdefault(a['normalized'], set()).add(a['company_id'])
            old_alias[a['company_id'], a['normalized']] = a
        occupied = {domain(c['official_website']): c['id'] for c in rows if c['official_website']}
        audit, additions, aliases, updates, changes, tag_rows = [], [], [], [], [], []

        def log(action, kind, key, before, after):
            audit.append((ACTOR, action, kind, key, Jsonb(before) if before else None, Jsonb(after)))

        def identity(cid, value, kind):
            if not value:
                return
            norm = normalize(value)
            require(norm and owners.get(norm, set()) <= {cid}, 'Name belongs to a different company')
            owners[norm] = {cid}
            prior = old_alias.get((cid, norm))
            if prior:
                if prior['alias_type'] == kind:
                    return
                require(prior['verification_status'] == 'seed_unverified', 'Preserve reviewed alias')
                changes.append((kind, cid, norm))
            else:
                aliases.append((cid, value, norm, kind))

        for c in d['companies']:
            s = c['slug']
            cid = stable('company:' + s)
            brand = domain(c['official_website'])
            require(s not in companies and brand not in occupied, 'New company or domain already exists: ' + s)
            occupied[brand] = cid
            companies[s] = {**c, 'id': cid, 'priority': 'P1', 'seed_payload': c}
            additions.append((cid, s, c['name_zh'], c['name_en'], Jsonb(c['aliases']), c['track'], c['region'],
                              Jsonb(c['focus']), c['official_website'], c['notes'], Jsonb(c)))
            identity(cid, c['name_zh'], 'name_zh')
            identity(cid, c['name_en'], 'name_en')
            for name in c['aliases']:
                historical = s in ('cellular-intelligence', 'pixlbio') and name != 'Pixl Bio'
                identity(cid, name, 'historical_brand' if historical else 'alias')
            log('add_company', 'company', cid, None, c)
        for fix in d['corrections']:
            s, before, after = fix['slug'], fix['before'], fix['after']
            current = companies[s]
            cid = current['id']
            require(all(current[k] == v for k, v in before.items()), 'Preserve changed identity: ' + s)
            require(occupied.get(domain(after['official_website']), cid) == cid, 'Replacement website collision')
            occupied[domain(after['official_website'])] = cid
            if before['name_en'] != after['name_en']:
                identity(cid, before['name_en'], 'historical_brand')
                identity(cid, after['name_en'], 'name_en')
            if before['name_zh'] != after['name_zh']:
                # Replace the single unreviewed mistranslation. It is not a historical brand.
                old = old_alias.get((cid, normalize(before['name_zh'])))
                require(old and old['verification_status'] == 'seed_unverified' and old['alias_type'] == 'name_zh'
                        and old['alias'] == before['name_zh'], 'Preserve manually edited Chinese name')
                identity(cid, after['name_zh'], 'name_zh')
                conn.execute('DELETE FROM company_aliases WHERE company_id=%s AND normalized=%s', (cid, old['normalized']))
            updates.append((after['name_en'], after['name_zh'], Jsonb(after['aliases']), after['official_website'], Jsonb(fix), cid))
            current.update(after)
            log('correct_identity', 'company', cid, before, fix)
        bios = []
        for b in d['bios']:
            current = companies[b['slug']]
            require(current['official_website'] == b['official_website'] and not current['notes'],
                    'Preserve existing company description: ' + b['slug'])
            bios.append((b['notes'], Jsonb(b), current['id']))
            log('add_company_description', 'company', current['id'], {'notes': ''}, b)
        result['descriptions_added'] = len(bios)
        for tag in d['topics']:
            current = companies[tag['slug']]
            require(current['official_website'] == tag['official_website'] and current['focus'] == tag['focus']
                    and 'directory_topic_ids' not in current['seed_payload'], 'Preserve changed topic assignment: ' + tag['slug'])
            tag_rows.append((Jsonb(tag['topic_ids']), current['id']))
            log('link_directory_topics', 'company', current['id'], None, tag)
        result.update(companies_created=len(additions), corrections=len(updates), topics=len(tag_rows))
        sources = conn.execute("""SELECT s.id,s.company_id,s.url,s.name,s.verified,s.verification_status,s.registry_key,
             s.source_type,s.adapter,s.config->>'origin' AS origin,s.config->>'cloud_runtime_enabled' AS cloud,
             EXISTS(SELECT 1 FROM raw_items r WHERE r.source_id=s.id) AS attached,
             EXISTS(SELECT 1 FROM ingestion_jobs j WHERE j.source_id=s.id AND (j.attempts>0 OR j.status<>'queued')) AS used
             FROM sources s WHERE s.company_id IS NOT NULL FOR UPDATE""").fetchall()
        known = {(x['company_id'], x['url'].rstrip('/')): x for x in sources}
        touched, new_sources, reviews = [], [], []
        for fix in d['corrections']:
            if fix['before']['official_website'] == fix['after']['official_website']:
                continue
            c = companies[fix['slug']]
            old = known.get((c['id'], fix['before']['official_website'].rstrip('/')))
            require(old and old['origin'] == 'seed' and old['source_type'] == 'homepage' and old['adapter'] == 'discover'
                    and not old['registry_key'] and old['verification_status'] == 'pending' and old['cloud'] != 'true'
                    and not old['attached'] and not old['used'], 'Preserve active or reviewed source: ' + fix['slug'])
            require((c['id'], c['official_website'].rstrip('/')) not in known, 'Duplicate new homepage')
            touched.append((c['official_website'], c['name_en'] + ' homepage', Jsonb({'directory_revision': PIN}), old['id']))
            log('replace_seed_homepage', 'source', old['id'], {'url': old['url'], 'name': old['name']}, fix)
        anchors = [dict(slug=c['slug'], source_type='homepage', url=c['official_website'],
                        official_website=c['official_website'], home_url=c['evidence_url'], proof=c['quote'],
                        observed_at=c['observed_at']) for c in d['companies']]
        for link in anchors + d['sections'] + d['profiles']:
            c = companies[link['slug']]
            require(c['official_website'] == link['official_website'], 'Identity changed: ' + c['slug'])
            kind = link['source_type']
            key = (c['id'], link['url'].rstrip('/'))
            if key in known:
                result['sources_preserved'] += 1
                continue
            sid = stable('directory:' + c['slug'] + ':' + link['url'])
            known[key] = sid
            verified = kind != 'social'
            label = link.get('platform') or KINDS[kind]
            config = {'origin': MANIFEST.name, 'manifest_checksum': PIN, 'cloud_runtime_enabled': False,
                      'collection_mode': 'directory_link', 'integration_status': 'not_implemented',
                      'provenance': {'discovered_on': link['home_url'], 'observed_at': link['observed_at']}}
            new_sources.append((sid, c['id'], (c['name_en'] or c['name_zh']) + ' · ' + label, kind, link['url'],
                                link.get('platform'), c['priority'], verified, 'verified' if verified else 'pending',
                                link['observed_at'] if verified else None, Jsonb(config)))
            if verified:
                reviews.append((stable('review:' + str(sid)), sid, 'manual_review' if kind == 'homepage' else 'official_backlink',
                                link['home_url'], link['proof'], ACTOR))
            log('add_directory_link', 'source', sid, None, link)
            result[{'homepage': 'homepages', 'social': 'profiles_pending'}.get(kind, 'sections')] += 1
        with conn.cursor() as cursor:
            def batch(query, items):
                if items:
                    cursor.executemany(query, items)
            batch("""INSERT INTO companies(id,slug,name_zh,name_en,aliases,track,region,focus,official_website,notes,seed_payload,priority)
                VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,'P1')""", additions)
            batch("""UPDATE companies SET name_en=%s,name_zh=%s,aliases=%s,official_website=%s,
                seed_payload=seed_payload||jsonb_build_object('directory_revision',%s::jsonb),updated_at=now() WHERE id=%s""", updates)
            batch("""UPDATE company_aliases SET alias_type=%s,verification_status='manual_reviewed'
                WHERE company_id=%s AND normalized=%s""", changes)
            batch("""INSERT INTO company_aliases(company_id,alias,normalized,alias_type,verification_status)
                VALUES(%s,%s,%s,%s,'manual_reviewed')""", aliases)
            batch("""UPDATE companies SET notes=%s,seed_payload=seed_payload||jsonb_build_object('description_evidence',%s::jsonb),
                updated_at=now() WHERE id=%s AND notes=''""", bios)
            batch("""UPDATE companies SET seed_payload=jsonb_set(seed_payload,'{directory_topic_ids}',%s),updated_at=now()
                WHERE id=%s""", tag_rows)
            batch("UPDATE sources SET url=%s,name=%s,config=config||%s WHERE id=%s", touched)
            batch("""INSERT INTO sources(id,company_id,name,source_type,url,platform,poll_profile,verified,verification_status,
                verified_at,config,enabled,next_poll_at,adapter) VALUES(%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,%s,false,NULL,'unsupported')""", new_sources)
            batch("""INSERT INTO verification_reviews(id,source_id,decision,method,evidence_url,evidence_text,reviewer)
                VALUES(%s,%s,'verified',%s,%s,%s,%s)""", reviews)
            batch("INSERT INTO audit_log(actor,action,entity_type,entity_id,before_value,after_value) VALUES(%s,%s,%s,%s,%s,%s)", audit)
        conn.execute('INSERT INTO seed_imports(filename,checksum,metadata) VALUES(%s,%s,%s)',
                     (MANIFEST.name, PIN, Jsonb(d['metadata'])))
    return result


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--allow-remote', action='store_true')
    args = parser.parse_args()
    if args.apply:
        import os
        parsed = urlsplit(os.environ['DATABASE_URL'])
        require(args.allow_remote or (parsed.hostname in ('127.0.0.1', 'localhost', '::1') and not parsed.query),
                'Remote database requires --allow-remote')
        with connection() as db:
            print(json.dumps(import_directory(db)))
    else:
        print(json.dumps({'status': 'dry_run', **load_manifest()['metadata']}, ensure_ascii=False))
