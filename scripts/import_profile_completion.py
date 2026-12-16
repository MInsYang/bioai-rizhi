#!/usr/bin/env python3
"""Import dated company descriptions and website corrections without feed activation.

Defaults to offline manifest validation. Call import_profiles(conn) after the
base, focus, official industry, Vitaura and directory registries. All writes use one transaction.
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
from scripts.import_directory_sweep import domain, require, same_domain

MANIFEST = ROOT / 'docs/bootstrap/bioai_profile_completion_v1.json'
PIN = '5ebf22087bb82b6630f1fc434c552e13beee4e823ed7842033d5b8da7f25174e'
ACTOR = 'operator:profile-completion-2026-12'


def related_official(root, url):
    # Some registries use a language subdomain while evidence is on the corporate parent.
    return same_domain(root, url) or same_domain(url, root)


def load_manifest(path=MANIFEST):
    raw = Path(path).read_bytes()
    require(len(raw) < 250000 and hashlib.sha256(raw).hexdigest() == PIN,
            'Unreviewed profile completion manifest')
    data = json.loads(raw)
    for key, count in [('profiles', 'profile_count'), ('website_corrections', 'website_correction_count'),
                       ('website_checks', 'website_check_count')]:
        rows = data[key]
        require(len(rows) == data['metadata'][count] and len({r['slug'] for r in rows}) == len(rows),
                'Incorrect or duplicate profile completion records')
        for row in rows:
            require(re.fullmatch('[a-z0-9-]+', row['slug']), 'Invalid company key')
            require(dt.datetime.fromisoformat(row['observed_at']).tzinfo, 'Observation timezone required')
            domain(row['evidence_url'])
            require(row['evidence_text'].strip(), 'Official evidence text required')
    corrected = {r['slug']: r['after'] for r in data['website_corrections']}
    for row in data['profiles']:
        before = row['before']
        require(before['notes'] == '' and 15 <= len(row['notes']) <= 240,
                'Invalid or nonempty baseline description')
        require(isinstance(before['focus'], list) and row['focus'] and
                len(row['focus']) == len(set(row['focus'])) and
                all(isinstance(t, str) and 0 < len(t) <= 40 for t in row['focus']), 'Invalid business focus')
        website = corrected.get(row['slug'], before['official_website'])
        for extra in row.get('supplementary_evidence', []):
            require(related_official(website, extra['evidence_url']) and extra['evidence_text'] and
                    dt.datetime.fromisoformat(extra['observed_at']).tzinfo, 'Invalid supplementary official evidence')
        require(related_official(website, row['evidence_url']) and
                hashlib.sha256(row['evidence_text'].encode()).hexdigest() == row['text_sha256'],
                'Invalid company description evidence')
    for row in data['website_corrections']:
        domain(row['before'])
        require(row['before'] != row['after'] and same_domain(row['after'], row['evidence_url']) and
                row['evidence_method'] in ('official_redirect', 'official_page_read'),
                'Invalid official website correction')
    for row in data['website_checks']:
        require(related_official(row['canonical_website'], row['evidence_url']) and
                row['identity_status'] == 'official_material_supported', 'Invalid website check evidence')
    require(sum(r['focus'] != r['before']['focus'] for r in data['profiles']) ==
            data['metadata']['focus_refinement_count'], 'Incorrect focus refinement count')
    return data


def import_profiles(conn, path=MANIFEST):
    data = load_manifest(path)
    result = dict(status='imported', descriptions_added=0, focus_refinements=0,
                  website_corrections=0, website_checks=0, seed_homepages_updated=0)
    with conn.transaction():
        conn.execute('SELECT pg_advisory_xact_lock(724091402)')
        prior = conn.execute('SELECT checksum FROM seed_imports WHERE filename=%s', (MANIFEST.name,)).fetchall()
        if prior:
            require(any(r['checksum'] == PIN for r in prior), 'Another profile completion version was imported')
            return {**result, 'status': 'already_imported'}
        required = {r['slug'] for key in ('profiles', 'website_corrections', 'website_checks') for r in data[key]}
        rows = conn.execute('SELECT id,slug,name_en,name_zh,notes,focus,official_website,seed_payload FROM companies WHERE slug=ANY(%s) FOR UPDATE',
                            (sorted(required),)).fetchall()
        companies = {r['slug']: r for r in rows}
        require(set(companies) == required, 'Missing baseline company; import industry and directory registries first')
        audit = []

        def log(action, kind, cid, before, after):
            audit.append((ACTOR, action, kind, cid, Jsonb(before), Jsonb(after)))

        # Validate every company and source before applying any change.
        for row in data['profiles']:
            current = companies[row['slug']]
            require(current['name_en'] == row['name_en'] and current['name_zh'] == row['name_zh'] and
                    all(current[k] == v for k, v in row['before'].items()),
                    'Preserve edited company profile: ' + row['slug'])
            require(not {'profile_completion', 'description_evidence'} & set(current['seed_payload']),
                    'Preserve existing profile provenance')
        homepage_updates = []
        occupied = {domain(r['official_website']): r['id'] for r in
                    conn.execute('SELECT id,official_website FROM companies WHERE official_website IS NOT NULL').fetchall()
                    if r['official_website']}
        for row in data['website_corrections']:
            current = companies[row['slug']]
            require(current['name_en'] == row['name_en'] and current['official_website'] == row['before'],
                    'Preserve edited company website: ' + row['slug'])
            require(occupied.get(domain(row['after']), current['id']) == current['id'], 'Replacement website collision')
            sources = conn.execute("""SELECT s.id,s.url,s.name,s.source_type,s.adapter,s.registry_key,
                s.verified,s.verification_status,s.config,
                EXISTS(SELECT 1 FROM raw_items r WHERE r.source_id=s.id) AS attached,
                EXISTS(SELECT 1 FROM ingestion_jobs j WHERE j.source_id=s.id AND
                      (j.attempts>0 OR j.status<>'queued')) AS used
                FROM sources s WHERE s.company_id=%s AND (s.source_type='homepage' OR s.url=%s OR s.url=%s) FOR UPDATE""",
                (current['id'], row['before'], row['after'])).fetchall()
            occupied[domain(row['after'])] = current['id']
            if not sources:
                # Focus additions may have an approved RSS but no homepage row.
                # Correct the public company link without touching that RSS.
                continue
            old = [s for s in sources if s['url'] == row['before']]
            require(len(old) == 1 and len(sources) == 1, 'Preserve existing or missing homepage: ' + row['slug'])
            source = old[0]
            require(source['source_type'] == 'homepage' and source['adapter'] == 'discover' and
                    source['config'].get('origin') == 'seed' and not source['registry_key'] and
                    not source['verified'] and source['verification_status'] == 'pending' and
                    str(source['config'].get('cloud_runtime_enabled', '')).lower() != 'true' and
                    not source['attached'] and not source['used'],
                    'Preserve active or reviewed homepage: ' + row['slug'])
            homepage_updates.append((source, row))
            occupied[domain(row['after'])] = current['id']
        corrected = {r['slug']: r['after'] for r in data['website_corrections']}
        for row in data['website_checks']:
            current = companies[row['slug']]
            require(current['official_website'] == row['official_website'] and
                    corrected.get(row['slug'], current['official_website']) == row['canonical_website'],
                    'Preserve changed website check: ' + row['slug'])
            require('website_review' not in current['seed_payload'], 'Preserve existing website review')
        for row in data['profiles']:
            current = companies[row['slug']]
            provenance = {**row, 'manifest_checksum': PIN}
            conn.execute("""UPDATE companies SET notes=%s,focus=%s,
                seed_payload=seed_payload||jsonb_build_object('profile_completion',%s::jsonb,
                'description_evidence',%s::jsonb),updated_at=now() WHERE id=%s""",
                (row['notes'], Jsonb(row['focus']), Jsonb(provenance), Jsonb(provenance), current['id']))
            log('complete_company_profile', 'company', current['id'], row['before'], row)
        for row in data['website_corrections']:
            current = companies[row['slug']]
            conn.execute("""UPDATE companies SET official_website=%s,
                seed_payload=seed_payload||jsonb_build_object('profile_website_correction',%s::jsonb),
                updated_at=now() WHERE id=%s""", (row['after'], Jsonb(row), current['id']))
            log('correct_company_website', 'company', current['id'], {'official_website': row['before']}, row)
        for source, row in homepage_updates:
            conn.execute("""UPDATE sources SET url=%s,name=%s,config=config||%s WHERE id=%s""",
                         (row['after'], row['name_en'] + ' homepage', Jsonb({'profile_completion_checksum': PIN}), source['id']))
            log('replace_unreviewed_seed_homepage', 'source', source['id'],
                {'url': source['url'], 'name': source['name']}, row)
        for row in data['website_checks']:
            current = companies[row['slug']]
            # A website observation never approves a source or changes its schedule.
            conn.execute("""UPDATE companies SET seed_payload=seed_payload||
                jsonb_build_object('website_review',%s::jsonb),updated_at=now() WHERE id=%s""",
                         (Jsonb(row), current['id']))
            log('record_official_website_review', 'company', current['id'], {}, row)
        with conn.cursor() as cursor:
            cursor.executemany("""INSERT INTO audit_log(actor,action,entity_type,entity_id,before_value,after_value)
                VALUES(%s,%s,%s,%s,%s,%s)""", audit)
        conn.execute('INSERT INTO seed_imports(filename,checksum,metadata) VALUES(%s,%s,%s)',
                     (MANIFEST.name, PIN, Jsonb(data['metadata'])))
        result.update(descriptions_added=len(data['profiles']), focus_refinements=data['metadata']['focus_refinement_count'],
                      website_corrections=len(data['website_corrections']), website_checks=len(data['website_checks']),
                      seed_homepages_updated=len(homepage_updates))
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
            print(json.dumps(import_profiles(db)))
    else:
        print(json.dumps({'status': 'dry_run', **load_manifest()['metadata']}, ensure_ascii=False))
