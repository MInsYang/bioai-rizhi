import test from 'node:test';
import assert from 'node:assert/strict';
import { publication, getDigest, getWeeklyBriefing, readEdition } from './publication.js';
import { rescueReadEdition, rescueIndexHeadlines, rescueWeeklyBriefing } from './rescue-publication.js';

const at = '2026-12-26T04:00:00Z';
const env = { SITE_ORIGIN: 'https://bioai.example.test', ASSETS: { fetch: async () => new Response('<html><head><title>Old</title></head><body><div id="content" aria-live="polite"></div></body></html>') } };
const req = (path, method = 'GET') => new Request(env.SITE_ORIGIN + path, { method });
const forbidden = () => { throw new Error('Rescue publication must not query PostgreSQL'); };
const record = (id, extra = {}) => ({ id, title: 'Resource ' + id, canonical_url: 'https://source.test/' + id, source_name: 'Official source', source_type: 'newsroom', registry_key: 'official', source_id: 'private-source', published_at: '2026-12-24T01:00:00Z', fetched_at: '2026-12-25T01:00:00Z', excerpt: 'Saved source excerpt', content_text: 'Saved source text', classification: { topic_ids: ['virtual-cell'] }, _focused: true, _listed: true, _academic: false, _key: 'record:' + id, ...extra });
function fixture(data = {}) {
  const records = data.records || [record('industry'), record('paper', { _academic: true, academic: { journal: 'Nature', status: 'indexed', doi: '10.1/example', _private: 'never expose' } })];
  const values = {
    record: records,
    event: data.events || [{ id: 'event-1', title: 'Verified event', summary: 'Evidence linked', occurred_at: '2026-12-24T01:00:00Z', display_date: '2026-12-24T01:00:00Z', event_type: 'partnership', evidence_count: 1, _private: 'never expose' }],
    company: data.companies || [{ slug: 'company', name_en: 'Company', status: 'active', include_in_company_wall: true, _private: 'never expose' }],
    digest: data.digests || [{ digest_date: '2026-12-26', window_start: '2026-12-25T00:00:00Z', window_end: '2026-12-26T00:00:00Z', generated_at: '2026-12-26T00:01:00Z', record_ids: records.map(item => item.id), total_records: records.length, _private: 'never expose' }],
    overview: [{ id: 'all', last_success_at: '2026-12-25T01:02:00Z', internal_count: 999 }],
  };
  const store = {
    list(kind) { return (values[kind] || []).map(item => kind === 'record' ? Object.fromEntries(Object.entries(item).filter(([key]) => key !== 'content_text')) : item); },
    get(kind, id) { return (values[kind] || []).find(item => (kind === 'digest' ? item.digest_date : kind === 'company' ? item.slug : item.id) === id) || null; },
  };
  return { store, sql: { rescue: store, query: forbidden }, values };
}

test('rescue edition keeps desks separate, clamps publication time, and excludes internal fields', async () => {
  const { store, sql } = fixture({ records: [
    record('future', { published_at: '2030-01-01', fetched_at: '2026-12-25', _private: 'never expose' }),
    record('stale', { published_at: '2020-01-01' }),
    record('excluded', { _focused: false }),
    record('paper', { _academic: true, academic: { journal: 'Nature', _private: 'never expose' } }),
  ] });
  const output = rescueReadEdition(store, at);
  assert.deepEqual(output.edition.industry.items.map(item => item.id), ['future']);
  assert.deepEqual(output.edition.papers.items.map(item => item.id), ['paper']);
  assert.equal(output.edition.overview.last_success_at, '2026-12-25T01:02:00Z');
  assert.equal(output.edition.industry.items[0].published_at, '2030-01-01');
  assert.doesNotMatch(JSON.stringify(output), /_private|_focused|_listed|_academic|"_key"|private-source|content_text|internal_count|never expose/);
  assert.ok((await readEdition(sql, forbidden)).edition);
});

test('rescue public-resource dedup matches PubMed, body, newest collection priority', () => {
  const { store } = fixture({ records: [
    record('newest-other', { _key: 'doi:same', fetched_at: '2026-12-26T01:00:00Z', _academic: true }),
    record('pubmed', { _key: 'doi:same', registry_key: 'pubmed-eutils', _academic: true }),
    record('directory', { _key: 'url:same', content_level: 'index_metadata', fetched_at: '2026-12-26T01:00:00Z' }),
    record('body', { _key: 'url:same' }),
  ] });
  const output = rescueReadEdition(store, at);
  assert.deepEqual(output.edition.papers.items.map(item => item.id), ['pubmed']);
  assert.deepEqual(output.edition.industry.items.map(item => item.id), ['body']);
});

test('rescue title desk requires official title-only provenance and excludes future, awards, and unrelated titles', () => {
  const directory = (id, extra) => record(id, { title: 'AI drug discovery collaboration', content_level: 'index_metadata', fulltext_status: 'not_fetched', provenance: { format: 'official_index' }, company_slug: id, _focused: false, content_text: '', ...extra });
  const { store } = fixture({ records: [directory('valid'), directory('future', { published_at: '2027-01-01' }), directory('award', { title: 'AI awards winner' }), directory('unrelated', { title: 'Quarterly earnings report' }), directory('unsafe', { provenance: { format: 'unknown' } })] });
  assert.deepEqual(rescueIndexHeadlines(store, at).items.map(item => item.id), ['valid']);
});

test('rescue frozen digest rechecks flags, retains duplicate source copies and limits excerpts', async () => {
  const { sql, values } = fixture({ records: [record('copy-a', { _key: 'doi:same', content_text: 'x'.repeat(500), academic: { journal: 'Nature' }, _academic: true }), record('copy-b', { _key: 'doi:same', academic: { journal: 'Nature' }, _academic: true }), record('revoked', { _focused: false })] });
  const digest = await getDigest(sql, '2026-12-26');
  assert.equal(digest.original_selection_count, 3);
  assert.equal(digest.total_records, 2);
  assert.equal(digest.items.find(item => item.id === 'copy-a').excerpt.length, 400);
  assert.doesNotMatch(JSON.stringify(digest), /record_ids|content_text|_focused|"_key"|never expose/);
  values.record[0]._focused = false;
  assert.equal((await getDigest(sql, '2026-12-26')).total_records, 1);
  assert.equal((await getDigest(sql)).digest_date, '2026-12-26');
  assert.equal(await getDigest(sql, '2026-12-20'), null);
});

test('empty historical rescue digest preserves safe window summary without inventing publication dates', async () => {
  const { sql } = fixture({ records: [], digests: [{ digest_date: '2026-12-25', record_ids: [], total_records: 0, window_start: '2026-12-24T00:00:00Z', window_end: '2026-12-25T00:00:00Z', window_summary: { total: 5, index_only: 5, with_text: 0, _jobs: 100, raw_payload: 'private' } }] });
  const digest = await getDigest(sql, '2026-12-25');
  assert.deepEqual(digest.window_summary, { total: 5, index_only: 5, with_text: 0 });
  const response = await publication(req('/digest/2026-12-25'), env, sql, forbidden);
  assert.equal(response.headers.get('x-robots-tag'), 'noindex');
  assert.match(await response.text(), /5 条公开记录均为目录/);
  assert.equal((await publication(req('/api/digest?date=2026-02-30'), env, sql, forbidden)).status, 422);
  assert.equal((await publication(req('/digest/2026-02-30'), env, sql, forbidden)).status, 404);
});

test('rescue weekly counts precede limits and use Beijing week and collection timestamps', async () => {
  const records = Array.from({ length: 35 }, (_, i) => record('item-' + i, { published_at: '2020-01-01', _academic: i % 2 === 0, _source_id: 'source-' + (i % 3) }));
  records.push(record('out-of-window', { fetched_at: '2026-12-20T15:59:59Z' }), record('at-end', { fetched_at: at }), record('excluded', { _focused: false }));
  const { sql } = fixture({ records, events: [{ id: 'inside', occurred_at: '2026-12-20T16:00:00Z' }, { id: 'outside', occurred_at: '2026-12-20T15:59:59Z' }] });
  const weekly = await getWeeklyBriefing(sql, at);
  assert.equal(weekly.window.start, '2026-12-20T16:00:00.000Z');
  assert.equal(weekly.total, 35); assert.equal(weekly.items.length, 30);
  assert.equal(weekly.source_count, 3); assert.equal(weekly.event_count, 1);
  assert.equal(weekly.academic_count, 18); assert.equal(weekly.industry_count, 17);
  assert.equal(weekly.topics.find(item => item.id === 'virtual-cell').count, 35);
  assert.equal(weekly.topics.find(item => item.id === 'organoid').count, 0);
  assert.equal(weekly.items[0].published_at, '2020-01-01');
  assert.doesNotMatch(JSON.stringify(weekly), /source_id|_focused|"_key"|content_text/);
});

test('rescue sitemap pagination excludes revoked resources and empty digests without fabricated lastmod', async () => {
  const { sql, values } = fixture({ records: Array.from({ length: 201 }, (_, i) => record('r-' + String(i).padStart(3, '0'))) });
  let response = await publication(req('/sitemap.xml'), env, sql, forbidden);
  assert.match(await response.text(), /\/sitemaps\/records\/2.xml/);
  response = await publication(req('/sitemaps/records/2.xml'), env, sql, forbidden);
  const xml = await response.text(); assert.match(xml, /\/records\/r-200/); assert.doesNotMatch(xml, /<lastmod>/);
  assert.equal((await publication(req('/sitemaps/records/3.xml'), env, sql, forbidden)).status, 404);
  assert.equal((await publication(req('/sitemaps/pages/2.xml'), env, sql, forbidden)).status, 404);
  values.record.forEach(item => { item._focused = false; });
  const after = await (await publication(req('/sitemap.xml'), env, sql, forbidden)).text();
  assert.doesNotMatch(after, /\/sitemaps\/(records|digests)\//);
  assert.equal((await publication(req('/sitemaps/digests/1.xml'), env, sql, forbidden)).status, 404);
});

test('rescue publication SSR and HEAD retain original templates and safe edition data', async () => {
  const now = new Date().toISOString(), { sql } = fixture({ records: [record('current', { published_at: now, fetched_at: now, title: '</template><img onerror="boom">' })] });
  const response = await publication(req('/'), env, sql, forbidden);
  const html = await response.text();
  assert.match(html, /data-publication-view="home"/); assert.match(html, /id="edition-data"/);
  assert.match(html, /&lt;\/template&gt;/); assert.doesNotMatch(html, /<img onerror|_focused|&quot;_key&quot;|private-source/);
  const head = await publication(req('/', 'HEAD'), env, sql, forbidden);
  assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal(await publication(req('/', 'POST'), env, sql, forbidden), null);
});
