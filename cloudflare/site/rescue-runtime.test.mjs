import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { RescueStore } from './rescue-store.js';
import { dispatchRecovery, claimPages, runPages, scheduleNext } from './rescue-scheduler.js';
import { QUERY_VERSION } from './topics.js';

const HOUR = 3600000, DAY = 24 * HOUR;
const NOW = Date.parse('2026-12-26T02:07:00Z');
const iso = value => new Date(value).toISOString();
const slot = value => iso(value).slice(0, 13);
const TAG = 'a'.repeat(64);
const source = (id = 'source-1', extra = {}) => ({
  id, name: 'Synthetic source ' + id, registry_key: 'synthetic-' + id, adapter: 'rss', source_type: 'rss',
  url: 'https://' + id + '.example/feed', verified: true, enabled: true, ttl_hours: 1,
  config: { cloud_runtime_enabled: true, query_version: QUERY_VERSION, request_interval_seconds: 2,
    allowed_hosts: [new URL(extra.url || 'https://' + id + '.example/feed').hostname],
    official_feed_verified: true, official_industry_source: true, ai_biopharma_identity_verified: true }, ...extra,
});
const record = (id, extra = {}) => ({
  id, _key: 'url:https://source-1.example/' + id, registry_key: 'synthetic-source-1',
  title: 'Synthetic virtual-cell research', canonical_url: 'https://source-1.example/' + id,
  published_at: '2026-12-20T00:00:00Z', fetched_at: iso(NOW - DAY),
  content_text: 'A model predicts cellular perturbation responses in an independent test.',
  excerpt: 'A model predicts cellular perturbation responses in an independent test.',
  _focused: true, _listed: true, _academic: false, _digest: true, ...extra,
});
const emptyFeed = '<rss><channel><title>Synthetic feed</title></channel></rss>';
const fullFeed = '<rss><channel><item><title>AI virtual cell prediction study</title><link>https://source-1.example/research</link><description>We develop a machine learning model that predicts single-cell perturbation responses and validate predictions using independent biological experiments.</description><pubDate>Fri, 25 Dec 2026 08:00:00 GMT</pubDate></item></channel></rss>';

function fixture(t, now = NOW) {
  const db = new DatabaseSync(':memory:'), clock = { now }, alarms = { value: null, writes: 0 };
  t.after(() => db.close());
  t.mock.method(Date, 'now', () => clock.now);
  t.mock.method(globalThis, 'fetch', () => { throw new Error('Real network is forbidden in runtime tests'); });
  const storage = {
    sql: { exec(text, ...params) { const rows = db.prepare(text).all(...params); rows.toArray = () => rows; return rows; } },
    transactionSync(fn) { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } },
    getAlarm: async () => alarms.value,
    setAlarm: async value => { alarms.value = value; alarms.writes++; },
  };
  const store = new RescueStore(storage);
  store.put('overview', 'all', { records: 0, all_records: 0, selected_academic_records: 0 });
  return { db, store, clock, alarms };
}
function addSource(store, item = source(), due = NOW) {
  store.put('poll', item.id, item);
  store.put('source', item.id, { id: item.id, enabled: true, verified: true, consecutive_failures: 0, raw_count: 0, last_success_at: null });
  store.exec('INSERT INTO work(id,due) VALUES(?,?)', item.id, due);
  return item;
}
function bootstrap(store, overrides = {}) {
  const s = source(), seed = [
    ['record', 'seed-record', record('seed-record')],
    ['alternate', 'seed-alternate', record('seed-alternate')],
    ['poll', s.id, s],
    ['channel', 'synthetic-channel', { id: 'synthetic-channel', enabled: true }],
    ['company', 'synthetic-company', { slug: 'synthetic-company', status: 'active', include_in_company_wall: true }],
    ['event', 'synthetic-event', { id: 'synthetic-event', title: 'Synthetic approved event' }],
    ['graph', 'all', { nodes: [], edges: [] }],
    ['digest', '2026-12-24', { digest_date: '2026-12-24', record_ids: [], total_records: 0 }],
    ['review', '2026-12-24', { day: '2026-12-24', mode: 'cron' }],
    ['source', s.id, { id: s.id, enabled: true, verified: true, consecutive_failures: 0 }],
  ];
  store.stage({ seq: 0, tag: TAG, items: seed });
  return { counts: store.counts(), tags: [TAG], snapshot_at: iso(NOW - HOUR), ...overrides };
}

test('staging is replay-safe and failed batches roll back rows, identities and warmed caches', t => {
  const { store } = fixture(t);
  const batch = { seq: 0, tag: TAG, items: [['company', 'existing', { slug: 'existing' }]] };
  assert.equal(store.stage(batch).count, 1); assert.equal(store.stage(batch).repeat, true);
  assert.throws(() => store.stage({ ...batch, tag: 'b'.repeat(64) }), /Sequence conflict/);
  store.list('company'); store.list('record');
  assert.throws(() => store.stage({ seq: 1, tag: 'c'.repeat(64), items: [
    ['company', 'temporary', { slug: 'temporary' }], ['record', 'invalid', { id: 'invalid' }],
  ] }), /Missing provenance key/);
  assert.equal(store.get('company', 'temporary'), null); assert.equal(store.get('record', 'invalid'), null);
  assert.equal(store.exec('SELECT count(*) n FROM identity_map')[0].n, 0);
  assert.equal(store.exec('SELECT count(*) n FROM batches')[0].n, 1);
  assert.deepEqual(store.list('company').map(item => item.slug), ['existing']);
  assert.throws(() => store.transaction(() => {
    store.put('record', 'phantom', record('phantom')); store.list('record'); throw new Error('synthetic rollback');
  }), /synthetic rollback/);
  assert.deepEqual(store.list('record'), []); assert.equal(store.get('record', 'phantom'), null);
  assert.equal(store.exec('SELECT count(*) n FROM identity_map')[0].n, 0);
});

test('activation requires matching complete manifests and rolls back unsafe source activation', t => {
  const { store } = fixture(t), config = bootstrap(store);
  assert.throws(() => store.activate({ ...config, tags: ['d'.repeat(64)] }, NOW), /Incomplete recovery/);
  assert.throws(() => store.activate({ ...config, counts: { ...config.counts, record: 2 } }, NOW), /Incomplete recovery/);
  const s = store.get('poll', 'source-1'); s.verified = false; store.put('poll', s.id, s);
  assert.throws(() => store.activate(config, NOW), /Unverified source/);
  assert.equal(store.status(), null); assert.equal(store.exec('SELECT count(*) n FROM work')[0].n, 0);
  assert.equal(store.get('digest', '2026-12-26'), null);
  s.verified = true; store.put('poll', s.id, s);
  const active = store.activate(config, NOW);
  assert.equal(active.engine, 'cloudflare-sqlite'); assert.equal(active.activated_at, iso(NOW));
  assert.equal(store.exec('SELECT count(*) n FROM work')[0].n, 1);
  assert.equal(store.get('digest', '2026-12-26').total_records, 1);
  assert.deepEqual(store.activate({}, NOW + HOUR), active);
  assert.throws(() => store.stage({ seq: 1, tag: 'e'.repeat(64), items: [['graph', 'other', {}]] }), /already live/);
});

test('Beijing 08:00 closes a half-open deduplicated digest that later imports cannot rewrite', t => {
  const { store, clock } = fixture(t), s = source(), cutoff = Date.parse('2026-12-26T00:00:00Z');
  clock.now = cutoff - DAY - 1; store.insert(s, [record('before')]);
  clock.now = cutoff - DAY; store.insert(s, [record('start')]);
  clock.now = cutoff - HOUR;
  const key = 'doi:10.1000/synthetic-dedup';
  assert.equal(store.insert(s, [record('copy-a', { _key: key }), record('copy-b', { _key: key })]), 1);
  store.insert(s, [record('directory', { content_level: 'index_metadata', content_text: '', excerpt: '', _focused: false, _listed: false, _digest: false }),
    record('excluded', { _focused: false, _listed: false, _digest: false })]);
  clock.now = cutoff - HOUR / 2; store.insert(s, [record('paper', { _academic: true })]);
  clock.now = cutoff; store.insert(s, [record('end')]);
  assert.equal(store.digest(cutoff - 1).digest_date, '2026-12-25');
  const digest = store.digest(cutoff);
  assert.deepEqual(digest.record_ids, ['copy-a', 'start', 'paper']);
  assert.equal(digest.window_start, '2026-12-25T00:00:00.000Z'); assert.equal(digest.window_end, '2026-12-26T00:00:00.000Z');
  assert.equal(digest.total_records, 3); assert.deepEqual(digest.window_summary, { total: 5, index_only: 1, with_text: 4 });
  assert.equal(store.get('record', 'copy-b'), null);
  store.put('record', 'late-import', record('late-import', { fetched_at: iso(cutoff - 1000) }));
  assert.deepEqual(store.digest(cutoff + HOUR), digest);
});

test('upgrading directory metadata preserves its old detail and invalidates publication-list caches', t => {
  const { store } = fixture(t), s = source(), key = 'url:https://source-1.example/same';
  store.insert(s, [record('old-index', { _key: key, content_level: 'index_metadata', excerpt: '', content_text: '', _focused: false, _listed: false, _digest: false })]);
  assert.deepEqual(store.list('record').map(item => item.id), ['old-index']);
  assert.equal(store.insert(s, [record('new-body', { _key: key })]), 1);
  assert.deepEqual(store.list('record').map(item => item.id), ['new-body']);
  assert.equal(store.get('record', 'old-index').content_level, 'index_metadata');
  assert.equal(store.get('record', 'new-body').content_text, record('new-body').content_text);
  assert.equal(store.exec('SELECT id FROM identity_map WHERE key=?', key)[0].id, 'new-body');
  assert.equal(store.insert(s, [record('repeated-body', { _key: key })]), 0);
});

test('newly due work joins an existing hourly slot once with accurate task totals', async t => {
  const { store, clock } = fixture(t);
  addSource(store, source('source-1'), NOW); addSource(store, source('source-2'), NOW + 20 * 60000);
  assert.equal(dispatchRecovery(store, NOW).jobs, 1);
  const result = await runPages(store, { FETCH: async () => new Response(emptyFeed) }, NOW);
  assert.deepEqual(result, [{ status: 'success', inserted: 0 }]);
  assert.equal(store.get('tick', slot(NOW)).completed, 1);
  clock.now = NOW + 20 * 60000;
  const late = claimPages(store, clock.now);
  assert.equal(late.length, 1); assert.equal(late[0].id, 'source-2'); assert.equal(late[0].slot, slot(NOW));
  const tick = store.get('tick', slot(NOW));
  assert.deepEqual([tick.jobs, tick.sent, tick.completed, tick.pending], [2, 2, 1, 1]);
  assert.equal(claimPages(store, clock.now + 1).length, 0);
  assert.equal(dispatchRecovery(store, clock.now + 1).jobs, 2);
  assert.equal(store.get('tick', slot(NOW)).pending, 1);
});

test('claims serialize hosts, respect active leases and do not double-count expired leases', t => {
  const { store, clock } = fixture(t);
  addSource(store, source('source-1')); addSource(store, source('source-2', { url: 'https://source-1.example/other-feed' })); addSource(store, source('source-3'));
  dispatchRecovery(store, NOW);
  const first = claimPages(store, NOW);
  assert.deepEqual(first.map(item => item.id), ['source-1', 'source-3']);
  assert.equal(claimPages(store, NOW + 1000).length, 0);
  clock.now = NOW + 3000;
  assert.deepEqual(claimPages(store, clock.now).map(item => item.id), ['source-2']);
  clock.now = NOW + 120001;
  const renewed = claimPages(store, clock.now);
  assert.deepEqual(renewed.map(item => item.id), ['source-1', 'source-3']);
  assert.notEqual(renewed[0].lease, first[0].lease);
  assert.deepEqual([store.get('tick', slot(NOW)).jobs, store.get('tick', slot(NOW)).pending], [3, 3]);
});

test('a superseded in-flight lease cannot commit records or acknowledge the replacement lease', async t => {
  const { store, clock } = fixture(t); addSource(store); dispatchRecovery(store, NOW);
  let respond;
  const running = runPages(store, { FETCH: () => new Promise(resolve => { respond = resolve; }) }, NOW);
  for (let turn = 0; !respond && turn < 10; turn++) await Promise.resolve();
  assert.equal(typeof respond, 'function');
  clock.now = NOW + 120001;
  const replacement = claimPages(store, clock.now)[0]; assert.ok(replacement);
  respond(new Response(fullFeed));
  assert.deepEqual(await running, [{ status: 'superseded' }]);
  assert.equal(store.list('record').length, 0);
  assert.equal(store.exec('SELECT lease FROM work WHERE id=?', 'source-1')[0].lease, replacement.lease);
  assert.equal(store.get('source', 'source-1').last_success_at, null);
  assert.deepEqual([store.get('tick', slot(NOW)).completed, store.get('tick', slot(NOW)).pending], [0, 1]);
});

test('transient fetch failures retry durably then terminate once without inflating slot totals', async t => {
  const { store, clock } = fixture(t); addSource(store); dispatchRecovery(store, NOW); store.list('source');
  let requests = 0;
  const env = { FETCH: async () => { requests++; return new Response('synthetic unavailable', { status: 503, headers: { 'retry-after': '120' } }); } };
  for (let attempt = 1; attempt <= 3; attempt++) {
    const at = clock.now, result = await runPages(store, env, at);
    assert.equal(result[0].status, 'http_503');
    const work = store.exec('SELECT * FROM work WHERE id=?', 'source-1')[0];
    assert.equal(work.lease, null); assert.equal(work.failure, 'http_503');
    assert.equal(work.attempts, attempt < 3 ? attempt : 0);
    assert.equal(work.slot, attempt < 3 ? slot(NOW) : null);
    assert.ok(work.due >= at + (attempt < 3 ? 120000 : HOUR));
    if (attempt < 3) { assert.equal(store.get('tick', slot(NOW)).pending, 1); clock.now = work.due; }
  }
  assert.equal(requests, 3);
  const tick = store.get('tick', slot(NOW));
  assert.deepEqual([tick.jobs, tick.sent, tick.completed, tick.dead, tick.pending, tick.pages], [1, 1, 0, 1, 0, 3]);
  assert.equal(store.get('source', 'source-1').consecutive_failures, 1);
  assert.equal(store.list('source')[0].consecutive_failures, 1);
});

test('alarm planning handles overdue work and preserves an earlier pending wakeup', async t => {
  const { store, alarms, clock } = fixture(t);
  await scheduleNext(store, clock.now); assert.equal(alarms.writes, 0);
  addSource(store, source(), NOW - HOUR);
  await scheduleNext(store, clock.now); assert.equal(alarms.value, NOW + 2500);
  await scheduleNext(store, clock.now); assert.equal(alarms.writes, 1);
  clock.now = NOW + 3000;
  await scheduleNext(store, clock.now); assert.equal(alarms.value, NOW + 5500);
});

test('archive is bounded, stable between reads and contains only projection rows', t => {
  const { store }=fixture(t);
  store.activate(bootstrap(store),NOW);
  store.put('bookmark','private',{value:'private-canary'});
  for(let i=0;i<402;i++)store.put('source',String(i),{id:String(i)});
  const a=store.archive(0),b=store.archive(a.next);
  assert.equal(a.items.length,400);
  assert.equal(b.next,null);
  assert.equal(a.revision,b.revision);
  assert.equal(a.items.length+b.items.length,Object.values(a.counts).reduce((x,y)=>x+y,0));
  assert.doesNotMatch(JSON.stringify([a,b]),/private-canary/);
  store.put('overview','all',{updated:true});
  assert.notEqual(a.revision,store.archive(0).revision);
  assert.throws(()=>store.archive(-1));
});

test('activation rejects a directory missing its robots evidence before running a poll',t=>{
  const {store}=fixture(t);
  const manifest=bootstrap(store),s=store.get('poll','source-1');
  s.config.query_version='section-index-2026-12-v1';
  store.put('poll',s.id,s);
  assert.throws(()=>store.activate(manifest,NOW),/Unverified source/);
  assert.equal(store.status(),null);
});
