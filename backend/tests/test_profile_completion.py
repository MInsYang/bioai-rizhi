"""Reviewed profile completion, exercised against disposable local PostgreSQL."""
import json
import pytest
from backend.db import connection
from backend.seed import stable
from scripts.configure_industry import import_industry
from scripts.import_directory_sweep import import_directory
from scripts.import_focus_supplement import import_supplement
from scripts.import_profile_completion import MANIFEST, PIN, import_profiles, load_manifest


def previous(conn):
    import_supplement(conn=conn)
    import_industry(conn=conn)
    import_industry(MANIFEST.parent / 'bioai_industry_vitaura_v1.json', conn=conn)
    import_directory(conn)


def source_controls(conn):
    return conn.execute("""SELECT id,enabled,verified,verification_status,next_poll_at,adapter,
         config->>'cloud_runtime_enabled' AS cloud FROM sources ORDER BY id""").fetchall()


def test_complete_profiles_without_activating_or_creating_sources_and_replay_preserves_edits():
    data = load_manifest()
    with connection() as conn:
        previous(conn)
        controls = source_controls(conn)
        tahoe_rss = conn.execute("SELECT * FROM sources WHERE registry_key='tahoe-official-rss'").fetchone()
        untouched = conn.execute("SELECT notes FROM companies WHERE slug='amgen'").fetchone()['notes']
        report = import_profiles(conn)
        assert report == dict(status='imported', descriptions_added=34, focus_refinements=4,
                              website_corrections=2, website_checks=36, seed_homepages_updated=1)
        assert conn.execute('SELECT count(*) n FROM companies').fetchone()['n'] == 169
        assert conn.execute("SELECT count(*) n FROM companies WHERE notes=''").fetchone()['n'] == 0
        assert conn.execute("SELECT notes FROM companies WHERE slug='amgen'").fetchone()['notes'] == untouched
        assert source_controls(conn) == controls
        assert conn.execute("SELECT * FROM sources WHERE registry_key='tahoe-official-rss'").fetchone() == tahoe_rss
        for row in data['profiles']:
            current = conn.execute('SELECT notes,focus,seed_payload FROM companies WHERE slug=%s', (row['slug'],)).fetchone()
            assert current['notes'] == row['notes'] and current['focus'] == row['focus']
            assert current['seed_payload']['description_evidence']['manifest_checksum'] == PIN
        for row in data['website_corrections']:
            company = conn.execute('SELECT id,official_website FROM companies WHERE slug=%s', (row['slug'],)).fetchone()
            assert company['official_website'] == row['after']
            homepage = conn.execute('SELECT url FROM sources WHERE company_id=%s AND source_type=%s',
                                    (company['id'], 'homepage')).fetchone()
            assert homepage is None if row['slug'] == 'tahoe-therapeutics' else homepage['url'] == row['after']
        assert not conn.execute('SELECT id FROM raw_items').fetchall()
        assert not conn.execute('SELECT id FROM events').fetchall()
        assert not conn.execute('SELECT id FROM relations').fetchall()
        assert conn.execute("SELECT count(*) n FROM companies WHERE seed_payload?'website_review'").fetchone()['n'] == 36
        audit_count = conn.execute('SELECT count(*) n FROM audit_log').fetchone()['n']
        conn.execute("UPDATE companies SET notes='操作员更新的简介' WHERE slug='10x-genomics'")
        conn.execute("UPDATE sources SET enabled=false WHERE company_id=%s", (stable('company:terray-therapeutics'),))
        assert import_profiles(conn)['status'] == 'already_imported'
        assert conn.execute("SELECT notes FROM companies WHERE slug='10x-genomics'").fetchone()['notes'] == '操作员更新的简介'
        assert not conn.execute('SELECT enabled FROM sources WHERE company_id=%s AND source_type=%s',
                                (stable('company:terray-therapeutics'), 'homepage')).fetchone()['enabled']
        assert conn.execute('SELECT count(*) n FROM audit_log').fetchone()['n'] == audit_count


def test_profile_conflict_rolls_back_all_descriptions_and_website_changes():
    with connection() as conn:
        previous(conn)
        conn.execute("UPDATE companies SET notes='人工维护的介绍' WHERE slug='10x-genomics'")
        with pytest.raises(ValueError, match='Preserve edited company profile'):
            import_profiles(conn)
        assert conn.execute("SELECT notes FROM companies WHERE slug='abbvie'").fetchone()['notes'] == ''
        assert conn.execute("SELECT official_website FROM companies WHERE slug='terray-therapeutics'").fetchone()['official_website'] == 'https://www.terraytx.com/'
        assert not conn.execute('SELECT 1 FROM seed_imports WHERE filename=%s', (MANIFEST.name,)).fetchone()


@pytest.mark.parametrize('protected', ['reviewed', 'cloud', 'used', 'raw', 'duplicate'])
def test_protect_source_reviews_jobs_raw_records_and_replacement_conflicts(protected):
    with connection() as conn:
        previous(conn)
        source = conn.execute("SELECT id FROM sources WHERE company_id=%s AND source_type='homepage'",
                              (stable('company:terray-therapeutics'),)).fetchone()['id']
        if protected == 'reviewed':
            conn.execute("UPDATE sources SET verified=true,verification_status='verified' WHERE id=%s", (source,))
        elif protected == 'cloud':
            conn.execute("UPDATE sources SET config=config||'{\"cloud_runtime_enabled\":true}'::jsonb WHERE id=%s", (source,))
        elif protected == 'used':
            conn.execute("""INSERT INTO ingestion_jobs(id,source_id,window_start,status,attempts)
                VALUES(%s,%s,now(),'succeeded',1)""", (stable('profile-test-job'), source))
        elif protected == 'raw':
            conn.execute("INSERT INTO raw_items(id,source_id,content_hash) VALUES(%s,%s,'profile-test-hash')",
                         (stable('profile-test-raw'), source))
        else:
            conn.execute("""INSERT INTO sources(id,company_id,name,source_type,url,poll_profile)
                VALUES(%s,%s,'Independent replacement','homepage','https://www.terraytx.ai/','P1')""",
                         (stable('profile-test-replacement'), stable('company:terray-therapeutics')))
        with pytest.raises(ValueError, match='Preserve (active or reviewed|existing or missing) homepage'):
            import_profiles(conn)
        assert conn.execute("SELECT notes FROM companies WHERE slug='10x-genomics'").fetchone()['notes'] == ''
        assert conn.execute('SELECT url FROM sources WHERE id=%s', (source,)).fetchone()['url'] == 'https://www.terraytx.com/'
        assert not conn.execute('SELECT 1 FROM seed_imports WHERE filename=%s', (MANIFEST.name,)).fetchone()


def test_modified_manifest_is_rejected(tmp_path):
    altered = tmp_path / 'altered.json'
    altered.write_bytes(MANIFEST.read_bytes() + b' ')
    with pytest.raises(ValueError, match='Unreviewed'):
        load_manifest(altered)
