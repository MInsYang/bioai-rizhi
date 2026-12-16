"""Real registry in disposable PostgreSQL. All input documents are offline."""
import pytest
from backend.db import connection
from backend.identity import resolve
from scripts.import_focus_supplement import import_supplement
from scripts.configure_industry import import_industry
from scripts.import_directory_sweep import MANIFEST, import_directory, load_manifest
from scripts.import_finance_sweep import import_sweep

BOOTSTRAP = MANIFEST.parent


def previous(conn):
    import_supplement(conn=conn)
    import_industry(BOOTSTRAP / 'bioai_industry_vitaura_v1.json', conn=conn)


def test_directory_replay_does_not_approve_accounts_or_promote_articles():
    with connection() as conn:
        previous(conn)
        n = conn.execute('SELECT count(*) n FROM companies').fetchone()['n']
        report = import_directory(conn)
        assert report['companies_created'] == 34
        assert report['corrections'] == 11
        assert report['descriptions_added'] == load_manifest()['metadata']['bio_count'] > 0
        assert conn.execute("SELECT count(*) n FROM companies WHERE notes<>'' AND seed_payload?'description_evidence'").fetchone()['n'] == report['descriptions_added']
        assert report['profiles_pending'] == load_manifest()['metadata']['profile_count']
        assert report['sections'] == load_manifest()['metadata']['section_count']
        assert import_directory(conn)['status'] == 'already_imported'
        assert conn.execute('SELECT count(*) n FROM companies').fetchone()['n'] == n + 34
        for new, old in [('Numerion Labs','Atomwise'),('Verge Labs','Verge Genomics'),
                         ('Enveda','Enveda Biosciences'),('Genesis Molecular AI','Genesis Therapeutics'),
                         ('Cellular Intelligence','Somite'),('pixlbio','Phenaros')]:
            original = resolve(conn, old)['candidates'][0]
            assert original['alias_type'] == 'historical_brand'
            assert resolve(conn, new)['candidates'][0]['id'] == original['id']
        assert resolve(conn,'英飞智药')['status'] == 'unresolved'
        assert resolve(conn,'德睿智药')['candidates'][0]['slug'] == 'mindrank'
        assert resolve(conn,'新格元')['candidates'][0]['slug'] == 'singleron-biotechnologies'
        assert not conn.execute("""SELECT id FROM sources WHERE config->>'origin'=%s AND
            (enabled OR next_poll_at IS NOT NULL OR adapter<>'unsupported' OR
             (source_type='social' AND verification_status<>'pending') OR
             (source_type<>'social' AND NOT verified))""", (MANIFEST.name,)).fetchall()
        assert not conn.execute("SELECT id FROM events").fetchall()
        assert not conn.execute("SELECT id FROM relations").fetchall()
        assert import_sweep(conn)['raw_records_created'] == 8
        rss = import_industry(BOOTSTRAP / 'bioai_industry_scan_rss_v1.json', conn=conn)
        assert rss['sources_activated'] == 3
        assert conn.execute("SELECT count(*) n FROM public_resources WHERE source_type='funding_clip'").fetchone()['n'] == 8


def test_directory_does_not_override_operator_decisions_or_leave_partial_import():
    with connection() as conn:
        previous(conn)
        conn.execute("UPDATE company_aliases SET verification_status='manual_reviewed' WHERE alias='英飞智药'")
        with pytest.raises(ValueError, match='Preserve manually edited'):
            import_directory(conn)
        assert resolve(conn,'英飞智药')['status'] == 'matched'
        assert resolve(conn,'无界进化')['status'] == 'unresolved'
        assert resolve(conn,'Atomwise')['candidates'][0]['alias_type'] == 'name_en'


def test_directory_rejects_alias_collisions_and_modified_evidence(tmp_path):
    path = tmp_path / 'changed.json'
    path.write_bytes(MANIFEST.read_bytes() + b' ')
    with pytest.raises(ValueError, match='Unreviewed'):
        load_manifest(path)
    with connection() as conn:
        previous(conn)
        conn.execute("""INSERT INTO company_aliases(company_id,alias,normalized,alias_type)
              SELECT id,'INFevo','infevo','alias' FROM companies WHERE slug='xtalpi'""")
        with pytest.raises(ValueError, match='Name belongs'):
            import_directory(conn)
        assert resolve(conn, 'INFevo')['candidates'][0]['slug'] == 'xtalpi'
