import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir } from 'node:fs/promises';
import { apiRead, FUNDING_TITLE_PATTERN, FUNDING_NOISE_PATTERN, FUNDING_COMPANY_SEARCH_SQL, normalizeIdentity } from './api.js';

const capture = () => {
  const calls = [];
  return { calls, query: async (text, args = []) => { calls.push({ text, args }); return text.startsWith('SELECT count(*)') ? [{ n: 0 }] : []; } };
};
test('funding constraints and effective dates apply to both count and page queries', async () => {
  const sql = capture();
  const result = await apiRead('/api/records', { industry_event: 'funding', academic: false, days: 0, start: '2026-12-01', end: '2026-12-15', q: 'Isomorphic', limit: 2, offset: 3 }, sql);
  assert.equal(result.total, 0);
  assert.equal(sql.calls.length, 2);
  for (const { text, args } of sql.calls) {
    assert.match(text, /FROM public_resources r WHERE/);
    assert.match(text, /LEAST\(COALESCE\(r.published_at,r.fetched_at\),r.fetched_at\) >=/);
    assert.equal(text.match(/AT TIME ZONE 'Asia\/Shanghai'/g).length,2);
    assert.match(text, /content_level' IS DISTINCT FROM 'index_metadata'/);
    assert.match(text, /in_scope' IS DISTINCT FROM 'false'/);
    assert.match(text, /relevant' IS DISTINCT FROM 'false'/);
    assert.ok(args.includes(FUNDING_TITLE_PATTERN));
    assert.ok(args.includes(FUNDING_NOISE_PATTERN));
    assert.ok(args.includes('%Isomorphic%'));
  }
  assert.deepEqual(sql.calls[1].args.slice(-2), [2, 3]);
  assert.match(sql.calls[1].text, /public_evidence pv JOIN public_events pe/);
  assert.match(sql.calls[1].text, /pv.raw_item_id=r.id AND pe.event_type='funding'/);
  const normal = capture();
  await apiRead('/api/records', { academic: false, days: 0 }, normal);
  assert.ok(normal.calls.every(call => !call.text.includes('funding_event_ids')));
});
test('graph filters relation before the cap and keeps reviewed publication source', async () => {
  const sql = capture();
  await apiRead('/api/graph', { predicate: 'invests_in', days: 0 }, sql);
  assert.match(sql.calls[0].text, /JOIN public_events e/);
  assert.match(sql.calls[0].text, /r.predicate=\$1.*ORDER BY.*LIMIT 300/s);
  assert.match(sql.calls[0].text, /e.event_type,e.details->>'amount' AS amount,e.details->>'stage' AS stage/);
  assert.deepEqual(sql.calls[0].args, ['invests_in']);
  const search = capture();
  await apiRead('/api/graph', { predicate: 'invests_in', days: 0, q: '寻因' }, search);
  for (const field of ['e.title', 'e.summary', 's.name_zh', 's.name_en', 'o.name_zh', 'o.name_en']) assert.ok(search.calls[0].text.includes(field + ' ILIKE'));
  assert.deepEqual(search.calls[0].args, [...Array(6).fill('%寻因%'), 'invests_in']);
});
test('both runtimes share the same financing and noise patterns', async () => {
  const source = await readFile(new URL('../../backend/public_api.py', import.meta.url), 'utf8');
  assert.ok(source.includes(`FUNDING_TITLE_PATTERN = '${FUNDING_TITLE_PATTERN}'`));
  assert.ok(source.includes(`FUNDING_NOISE_PATTERN = '${FUNDING_NOISE_PATTERN}'`));
  assert.ok(source.includes(`FUNDING_COMPANY_SEARCH_SQL = '''${FUNDING_COMPANY_SEARCH_SQL}'''`));
});
test('funding alias expansion is correlated to the record company and stays inside its search clause', async () => {
  const sql = capture();
  await apiRead('/api/records', { industry_event: 'funding', days: 0, q: 'Vitaura' }, sql);
  for (const { text, args } of sql.calls) {
    assert.match(text, /fc.id=r.company_id/);
    assert.match(text, /fa.company_id=fc.id/);
    assert.match(text, /fa.verification_status IN \('manual_reviewed','verified'\)/);
    assert.equal(args.filter(value => value === '%Vitaura%').length, 5);
    assert.ok(!text.includes('parent_company_id'));
    assert.ok(!text.includes('company_identity_links'));
  }
  const ordinary = capture();
  await apiRead('/api/records', { days: 0, q: 'Vitaura' }, ordinary);
  assert.ok(ordinary.calls.every(call => !call.text.includes('company_aliases')));
});
test('funding date errors are rejected before querying', async () => {
  const sql = capture();
  await assert.rejects(apiRead('/api/records', { industry_event: 'funding', start: '2026-02-30' }, sql), { status: 422 });
  await assert.rejects(apiRead('/api/records', { industry_event: 'funding', start: '2026-12-16', end: '2026-12-01' }, sql), { status: 422 });
  assert.equal(sql.calls.length, 0);
});

// Use only an explicitly supplied loopback test URL, never application secrets.
const testDatabaseURL = process.env.API_TEST_DATABASE_URL;
let isLocalTestDatabase = false;
try {
  const url = new URL(testDatabaseURL);
  isLocalTestDatabase = ['127.0.0.1', 'localhost'].includes(url.hostname)
    && ![...url.searchParams.keys()].some(key => ['host', 'hostaddr', 'service'].includes(key));
} catch { /* SQL-shape tests remain available without a local PostgreSQL server. */ }

test('PostgreSQL funding search resolves Chinese brand, English brand and legal name only for the linked company', { skip: !isLocalTestDatabase }, async () => {
  const { Client } = await import('pg');
  const databaseName = 'bioai_funding_alias_test_' + crypto.randomUUID().replaceAll('-', '');
  const adminURL = new URL(testDatabaseURL); adminURL.pathname = '/postgres';
  const control = new Client({ connectionString: adminURL.href });
  await control.connect();
  let db, created = false;
  try {
    await control.query(`CREATE DATABASE "${databaseName}"`); created = true;
    const isolatedURL = new URL(testDatabaseURL); isolatedURL.pathname = '/' + databaseName;
    // This fixture runs sequentially. Wait for its socket to close before
    // dropping the database, including on a failed assertion.
    db = new Client({ connectionString: isolatedURL.href });
    await db.connect();
    const sql = { query: async (text, args = []) => (await db.query(text, args)).rows };
    const migrations = new URL('../../backend/migrations/', import.meta.url);
    for (const file of (await readdir(migrations)).filter(file => file.endsWith('.sql')).sort()) await sql.query(await readFile(new URL(file, migrations), 'utf8'));
    await sql.query("INSERT INTO polling_profiles VALUES ('P0',1)");
    const company = crypto.randomUUID(), other = crypto.randomUUID();
    await sql.query("INSERT INTO companies(id,slug,name_zh,name_en,aliases,track,priority) VALUES($1,'funding-vitaura-fixture','百曜（北京）科技有限公司','Vitaura','[\"JSON only alias\"]','生物医药','P0')", [company]);
    await sql.query("INSERT INTO companies(id,slug,name_zh,name_en,parent_company_id,track,priority) VALUES($1,'funding-other-fixture','其他公司','Other Company',$2,'生物医药','P0')", [other, company]);
    for (const [owner, alias, status] of [[company, '百曜科技', 'manual_reviewed'], [company, 'Vitaura AI', 'verified'], [company, 'Unconfirmed Vitaura Alias', 'seed_unverified'], [company, 'Rejected Vitaura Alias', 'rejected'], [other, 'Vitaura', 'seed_unverified']]) {
      await sql.query("INSERT INTO company_aliases(company_id,alias,normalized,alias_type,verification_status) VALUES($1,$2,$3,'alias',$4)", [owner, alias, normalizeIdentity(alias), status]);
    }
    const source = crypto.randomUUID(), otherSource = crypto.randomUUID(), unlinkedSource = crypto.randomUUID();
    for (const [id, owner] of [[source, company], [otherSource, other], [unlinkedSource, null]]) await sql.query("INSERT INTO sources(id,company_id,name,source_type,url,poll_profile,verified,verification_status,enabled) VALUES($1,$2,'Funding alias fixture','rss',$3,'P0',true,'verified',true)", [id, owner, 'https://example.org/' + id]);
    const body = { classification: { in_scope: true, topic_ids: [] }, industry_classification: { relevant: true } };
    async function insert(sourceID, title, published = '2026-12-14', payload = body) {
      const id = crypto.randomUUID();
      await sql.query("INSERT INTO raw_items(id,source_id,external_id,title,canonical_url,published_at,fetched_at,content_text,content_hash,raw_payload) VALUES($1::uuid,$2,$1::uuid::text,$3,$4,$5,'2026-12-16','Synthetic financing evidence',$1::uuid::text,$6::jsonb)", [id, sourceID, title, 'https://example.org/' + id, published, JSON.stringify(payload)]);
      return id;
    }
    const expected = [];
    expected.push(await insert(source, '百曜科技获近2亿元新融资，华控基金等参投'));
    expected.push(await insert(source, '百曜科技获数千万战略投资，加速AI虚拟细胞产业落地', '2026-09-20'));
    expected.push(await insert(source, '百曜科技完成数千万元新一轮融资', '2026-06-10'));
    expected.push(await insert(source, 'Vitaura raises $20 million for AI drug discovery'));
    expected.push(await insert(source, 'Series C Announcing our $400M fundraise'));
    expected.push(await insert(source, 'Announcing Lila’s $350M Series A and Incredible Partners on Our Mission'));
    await insert(source, 'Announcing our $300M research campus');
    await insert(source, 'Announcing $8M fundraising conference');
    await insert(source, 'New laboratory product announcement');
    await insert(source, 'Hidden company raises $50 million', '2026-12-14', { ...body, classification: { in_scope: false } });
    await insert(source, 'Routine investor relations financing conference');
    await insert(otherSource, 'Other Company raises $9 million');
    await insert(unlinkedSource, 'Unlinked company raises $7 million', '2026-12-14', { ...body, source_company_id: company });
    const params = { industry_event: 'funding', academic: false, days: 0, limit: 100 };
    for (const q of ['百曜科技', 'Vitaura', 'VITAURA', '百曜（北京）科技有限公司', 'Vitaura AI']) {
      const result = await apiRead('/api/records', { ...params, q }, sql);
      assert.equal(result.total, expected.length, q);
      assert.deepEqual(new Set(result.items.map(row => row.id)), new Set(expected), q);
    }
    for (const q of ['Unconfirmed Vitaura Alias', 'Rejected Vitaura Alias', 'JSON only alias']) assert.equal((await apiRead('/api/records', { ...params, q }, sql)).total, 0, q);
    assert.equal((await apiRead('/api/records', { ...params, q: 'Vitaura', company: 'funding-other-fixture' }, sql)).total, 0);
    const ordinary = await apiRead('/api/records', { q: '百曜科技', days: 0, limit: 100 }, sql);
    assert.ok(!ordinary.items.some(row => row.id === expected[3]));
    await sql.query("UPDATE sources SET verified=false,verification_status='rejected' WHERE id=$1", [source]);
    assert.equal((await apiRead('/api/records', { ...params, q: 'Vitaura' }, sql)).total, 0);
  } finally {
    try {
      await db?.end();
      if (created) await control.query(`DROP DATABASE "${databaseName}"`);
    } finally {
      await control.end();
    }
  }
});

test('title-only financing leads are opt-in, omit unverified bodies and do not enter the reviewed stream',async()=>{
  const sql=capture();
  await assert.rejects(apiRead('/api/records',{industry_event:'funding_index'},sql),{status:422});
  assert.equal(sql.calls.length,0);
  await apiRead('/api/records',{industry_event:'funding_index',collection_mode:'index_metadata',days:30,academic:false,q:'诺禾'},sql);
  assert.equal(sql.calls.length,2);
  for(const {text,args} of sql.calls) {
    assert.match(text,/content_level'='index_metadata'/);
    assert.match(text,/fulltext_status'='not_fetched'/);
    assert.match(text,/r.published_at IS NOT NULL/);
    assert.match(text,/r.title !~\* 'raises/);
    assert.doesNotMatch(text,/funding_event_ids/);
    assert.ok(args.includes(FUNDING_TITLE_PATTERN));
  }
});
