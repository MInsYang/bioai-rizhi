"""An official feed and a historical report must not create approved facts."""
from pathlib import Path

from backend.db import connection
from backend.identity import resolve
from scripts.configure_industry import import_industry


def test_vitaura_registry_is_idempotent_and_has_only_a_published_date():
    path = Path(__file__).resolve().parents[2] / 'docs/bootstrap/bioai_industry_vitaura_v1.json'
    with connection() as conn:
        count = lambda table: conn.execute('SELECT count(*) AS n FROM ' + table).fetchone()['n']
        baseline = {table: count(table) for table in ('events', 'relations')}
        result = import_industry(path, True, conn)
        assert result['companies_created'] == result['sources_activated'] == 1
        assert import_industry(path, True, conn)['status'] == 'already_imported'
        for alias in ('百曜科技', '百曜', '百曜(北京)科技有限公司', 'VITAURA'):
            match = resolve(conn, alias)
            assert match['status'] == 'matched' and match['candidates'][0]['slug'] == 'vitaura'
        records = conn.execute("""SELECT r.title, r.published_at, r.content_text, c.status, s.adapter, s.enabled
            FROM public_resources r JOIN industry_candidates c ON c.raw_item_id=r.id
            JOIN sources s ON s.id=r.source_id WHERE r.company_slug='vitaura'""").fetchall()
        assert len(records) == 1
        record = records[0]
        assert record['status'] == 'pending' and record['adapter'] == 'official_html' and record['enabled']
        assert record['published_at'].date().isoformat() == '2026-09-20'
        assert '数千万元战略融资' in record['content_text']
        for table, before in baseline.items():
            assert count(table) == before
