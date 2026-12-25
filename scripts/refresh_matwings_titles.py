"""Apply the reviewed heading change to existing, pinned Matwings indexes."""
from copy import deepcopy
from backend.db import Jsonb, audit
from scripts.activate_monitors import PINS, plans, require

ACTOR = 'operator:matwings-heading-review-2026-12-25'
# SHA-256 of the three official listings, HTTP 200 on 2026-12-25 03:20 UTC.
REVIEWED = {
    'section-matwings-1017eb4274': 'cd166b1379c7904c82781885269486d907850bcd1c94e4c9817885e86e385de7',
    'section-matwings-ce43c92c2c': '3391d46479744f3613f64ce648d9bb852c72609dd2898d7baa1e3893d749e1c9',
    'section-matwings-f1914b134d': '9d71d5c5e8ca56932d793d1a89f776a3463a0561999941cdd578211213745827',
}


def refresh(conn):
    """Caller owns the transaction. Never expand discovery or change publication policy."""
    require(not conn.autocommit, 'Transaction required')
    pinned = {key: (entry['url'], cfg) for entry, _, key, _, cfg in plans('sections') if key in REVIEWED}
    require(pinned.keys() == REVIEWED.keys(), 'Pinned section list changed')
    updated = []
    with conn.transaction():
        conn.execute('SELECT pg_advisory_xact_lock(724091504)')
        rows = conn.execute("""
            SELECT s.id,s.registry_key,s.config,s.url,s.next_poll_at,
                   EXISTS (SELECT FROM ingestion_jobs j WHERE j.source_id=s.id
                           AND j.status IN ('queued','retry','running')) busy
            FROM sources s JOIN companies c ON c.id=s.company_id
            WHERE c.slug='matwings' AND s.registry_key=ANY(%s)
              AND s.adapter='official_html' AND s.enabled AND s.verified
            ORDER BY s.registry_key FOR UPDATE OF s""", (list(REVIEWED),)).fetchall()
        require(len(rows) == len(pinned), 'Preserve changed verification or source list')
        for row in rows:
            key, cfg = row['registry_key'], row['config']
            url, original = pinned[key]
            require(row['url'] == url and cfg.get('monitor_manifest') == PINS['sections'][1]
                    and all(cfg.get(k) == original[k] for k in (
                        'query_version', 'allowed_hosts', 'cloud_runtime_enabled', 'collection_mode',
                        'official_index_verified', 'index_resolved_url', 'index_max_articles')),
                    'Preserve edited listing: ' + key)
            contract = deepcopy(original['section_contract'])
            for rule in contract['rules']:
                require(rule['title_selector'] == 'div.title', 'Original title rule changed')
                rule['title_selector'] = 'h2.title'
            if cfg['section_contract'] == contract:
                continue
            require(not row['busy'] and cfg['section_contract'] == original['section_contract'],
                    'Contract changed or live job in progress: ' + key)
            result = conn.execute("""
                UPDATE sources SET config=jsonb_set(config,'{section_contract}',%s,false),
                    next_poll_at=LEAST(next_poll_at,now())
                WHERE id=%s RETURNING next_poll_at""", (Jsonb(contract), row['id'])).fetchone()
            audit(conn, ACTOR, 'review_index_heading', 'source', row['id'],
                  {'section_contract': cfg['section_contract'], 'next_poll_at': row['next_poll_at']},
                  {'section_contract': contract, 'next_poll_at': result['next_poll_at'],
                   'url': url, 'index_sha256': REVIEWED[key]})
            updated.append(key)
    return updated
