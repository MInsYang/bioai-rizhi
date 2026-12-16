"""Rehearse the directory-to-automation transition against disposable PostgreSQL."""
import pytest
from backend.db import connection
from backend.jobs import dispatch
from scripts.activate_monitors import activate, plans, ROOT
from scripts.configure_industry import import_industry
from scripts.import_focus_supplement import import_supplement
from scripts.import_directory_sweep import import_directory
from scripts.import_profile_completion import import_profiles


def setup_directory(c):
    import_supplement(conn=c)
    import_industry(conn=c)
    import_industry(ROOT / 'bioai_industry_vitaura_v1.json', conn=c)
    import_directory(c)
    import_profiles(c)


def test_real_directory_activation_is_idempotent_and_keeps_unreadable_accounts_off():
    with connection() as c:
        setup_directory(c)
        result = activate(c, 'social')
        assert result['verified_links'] == 164 and result['websub'] == 30
        assert activate(c, 'sections')['html'] == 88
        counts = c.execute("""SELECT count(*) FILTER (WHERE source_type='social' AND NOT verified) AS pending,
          count(*) FILTER (WHERE source_type='social' AND verified AND NOT enabled) AS attributed,
          count(*) FILTER (WHERE adapter='youtube_websub' AND enabled AND config->>'cloud_runtime_enabled'='false') AS awaiting,
          count(*) FILTER (WHERE registry_key LIKE 'section-%%' AND poll_profile='P1' AND enabled) AS deferred,
          count(*) FILTER (WHERE registry_key LIKE 'section-%%' AND poll_profile='P0' AND enabled) AS hourly
          FROM sources""").fetchone()
        assert counts == dict(pending=1, attributed=134, awaiting=30, deferred=31, hourly=57)
        row = c.execute("SELECT id FROM sources WHERE adapter='youtube_websub' LIMIT 1").fetchone()
        c.execute("UPDATE sources SET enabled=false WHERE registry_key LIKE 'section-%%'")
        assert activate(c, 'sections')['status'] == activate(c, 'social')['status'] == 'already_imported'
        assert not c.execute("SELECT 1 FROM sources WHERE registry_key LIKE 'section-%%' AND enabled").fetchone()
        result = import_industry(ROOT / 'bioai_extended_industry_rss_v1.json', conn=c)
        assert result['sources_activated'] == 16 and result['companies_created'] == 0
        assert not c.execute('SELECT 1 FROM raw_items').fetchone()
    assert not dispatch(source_id=row['id'])


def test_review_changes_are_preserved_and_prevent_partial_activation():
    with connection() as c:
        setup_directory(c)
        entry = list(plans('social'))[-1][0]
        c.execute("UPDATE sources SET verification_status='rejected' WHERE url=%s", (entry['url'],))
        with pytest.raises(ValueError, match='preserve review'):
            activate(c, 'social')
        assert not c.execute("SELECT 1 FROM sources WHERE adapter='youtube_websub'").fetchone()
        assert not c.execute("SELECT 1 FROM sources WHERE source_type='social' AND verified").fetchone()
