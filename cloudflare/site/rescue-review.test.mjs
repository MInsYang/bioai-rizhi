import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { RescueStore } from './rescue-store.js';
import { saveReview, readReview } from './rescue-review.js';

const HOUR = 3600000, DAY = 24 * HOUR, NOW = Date.parse('2026-12-26T01:35:00Z');
const iso = value => new Date(value).toISOString();
const source = (id, extra = {}) => ({ id, name: 'Source ' + id, registry_key: 'source-' + id, adapter: 'rss', enabled: true, verified: true, ttl_hours: 1, config: { last_collection: { matched_total: 0 }, secret: 'NEVER EXPOSE' }, ...extra });
const health = (extra = {}) => ({ enabled: true, verified: true, next_poll_at: iso(NOW + HOUR), last_success_at: iso(NOW - HOUR), consecutive_failures: 0, last_error: 'NEVER EXPOSE', ...extra });
const record = (id, extra = {}) => ({ id, _key: 'record:' + id, _focused: true, _academic: false, _digest: true, fetched_at: '2026-12-25T22:00:00Z', published_at: '2020-01-01T00:00:00Z', excerpt: 'Source excerpt', content_text: 'NEVER EXPOSE', ...extra });
function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const storage = {
    sql: { exec(text, ...params) { const rows = db.prepare(text).all(...params); return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() }; } },
    transactionSync(fn) { db.exec('BEGIN'); try { const result = fn(); db.exec('COMMIT'); return result; } catch (error) { db.exec('ROLLBACK'); throw error; } },
  };
  const store = new RescueStore(storage);
  store.put('state', 'active', { engine: 'cloudflare-sqlite', activated_at: '2026-12-20T00:00:00Z', snapshot_at: '2026-12-19T22:00:00Z' });
  store.put('poll', 'healthy', source('healthy'));
  store.put('source', 'healthy', health());
  store.put('tick', '2026-12-25T23', { started_at: '2026-12-25T23:07:00Z', finished_at: '2026-12-25T23:07:01Z', status: 'succeeded', jobs: 2, sent: 2, completed: 2, pending: 0, dead: 0, last_finish: '2026-12-25T23:12:00Z' });
  store.put('tick', '2026-12-26T01', { started_at: '2026-12-26T01:07:00Z', finished_at: '2026-12-26T01:07:01Z', status: 'succeeded', jobs: 0, sent: 0, completed: 0, pending: 0, dead: 0 });
  store.put('record', 'industry', record('industry'));
  store.put('record', 'paper', record('paper', { _academic: true }));
  store.put('digest', '2026-12-26', { digest_date: '2026-12-26', window_start: '2026-12-25T00:00:00Z', window_end: '2026-12-26T00:00:00Z', generated_at: '2026-12-26T00:00:05Z', record_ids: ['industry', 'paper'], total_records: 2 });
  return { db, store };
}

test('SQLite review reads the actual 07:07 slot, collection-time desks and frozen digest', t => {
  const { store } = fixture(t);
  store.put('record', 'directory', record('directory', { _focused: false, _digest: false, content_level: 'index_metadata', excerpt: '', content_text: '' }));
  store.put('record', 'excluded', record('excluded', { _focused: false, _digest: false }));
  const original = store.get('digest', '2026-12-26'); original.record_ids.push('revoked'); original.total_records = 3;
  store.put('digest', '2026-12-26', original);
  const report = saveReview(store, 'cron', NOW, { account_today: 0, account_yesterday: 1 });
  assert.equal(report.engine, 'cloudflare-sqlite'); assert.equal(report.day, '2026-12-26');
  assert.equal(report.dispatch.slot, '2026-12-25T23'); assert.equal(report.dispatch.jobs, 2);
  assert.equal(report.dispatch.completed, 2); assert.equal(report.dispatch.pending, 0);
  assert.equal(report.dispatch.last_finish, '2026-12-25T23:12:00.000Z');
  assert.equal(report.dispatch.last_cron, '2026-12-26T01:07:01.000Z'); assert.equal(report.dispatch.failed_24h, null);
  assert.equal(report.digest.raw, null); assert.equal(report.digest.unique, 4); assert.equal(report.digest.index_only, 1);
  assert.equal(report.digest.with_text, 3); assert.equal(report.digest.eligible, 2);
  assert.equal(report.digest.selected, 3); assert.equal(report.digest.public, 2);
  assert.equal(report.content.industry.added, 1); assert.equal(report.content.academic.added, 1);
  assert.equal(report.content.industry.latest_publication, '2020-01-01T00:00:00.000Z');
  assert.equal(report.sources.total, 1); assert.equal(report.sources.alerts, 0); assert.equal(report.sources.items[0].matched, 0);
  assert.equal(report.queue.account_today, 0); assert.equal(report.queue.queue_today, null);
  assert.match(report.issues.join('\n'), /quota exceeded/); assert.equal(report.status, 'ok');
  assert.doesNotMatch(JSON.stringify(report), /NEVER EXPOSE|content_text|_focused|"config"|last_error|record_ids/);
});

test('missing recovery observations stay null and identify history before activation', t => {
  const { store, db } = fixture(t);
  db.prepare("DELETE FROM objects WHERE kind IN ('tick','source','digest')").run();
  store.put('state', 'active', { activated_at: '2026-12-26T01:00:00Z', snapshot_at: '2026-12-26T00:45:00Z' });
  const report = saveReview(store, 'manual', NOW);
  for (const key of ['jobs', 'sent', 'completed', 'dead', 'pending', 'last_finish', 'failed_24h', 'quota_hit', 'ready', 'expired', 'retries', 'terminal']) assert.equal(report.dispatch[key], null, key);
  assert.equal(report.dispatch.observed, false); assert.equal(report.sources.items[0].failures, null);
  assert.equal(report.sources.alerts, 1); assert.equal(report.sources.missing, 1);
  assert.equal(report.digest.generated_at, null); assert.equal(report.digest.selected, null); assert.equal(report.digest.public, null);
  assert.equal(report.queue.account_today, null); assert.equal(report.observation.historical_tasks_observed, false);
  assert.match(report.issues.join('\n'), /历史时段|未被恢复引擎观测/); assert.equal(report.status, 'error');
});

test('source alerts count each source once, apply TTL thresholds and verify WebSub leases', t => {
  const { store } = fixture(t);
  store.put('poll', 'healthy', source('healthy', { ttl_hours: 24 }));
  store.put('source', 'healthy', health({ last_success_at: iso(NOW - 60 * HOUR) }));
  store.put('poll', 'stale', source('stale')); store.put('source', 'stale', health({ last_success_at: iso(NOW - 49 * HOUR), consecutive_failures: 3 }));
  store.put('poll', 'failed', source('failed')); store.put('source', 'failed', health({ consecutive_failures: 2 }));
  store.put('poll', 'missing', source('missing'));
  store.put('poll', 'disabled', source('disabled')); store.put('source', 'disabled', health({ enabled: false }));
  for (const [id, lease] of [['live-channel', NOW + HOUR], ['expired-channel', NOW - 1]]) {
    store.put('channel', id, source(id, { adapter: 'youtube_websub', consecutive_failures: 0, config: { lease_until: iso(lease), secret: 'NEVER EXPOSE' } }));
  }
  const report = saveReview(store, 'cron', NOW);
  assert.equal(report.sources.configured_total, 7); assert.equal(report.sources.total, 6);
  assert.equal(report.sources.alerts, 5); assert.equal(report.sources.missing, 1);
  assert.equal(report.sources.items.find(item => item.id === 'healthy').stale_after_hours, 72);
  assert.equal(report.sources.items.find(item => item.id === 'healthy').stale, false);
  assert.equal(report.sources.items.find(item => item.id === 'live-channel').stale, false);
  assert.equal(report.sources.items.find(item => item.id === 'expired-channel').stale, true);
  assert.match(report.issues.join('\n'), /5 个来源/);
});

test('72-hour freshness excludes title-only, out-of-scope and future publication records', t => {
  const { store } = fixture(t);
  store.put('record', 'industry', record('industry', { fetched_at: iso(NOW - 73 * HOUR) }));
  store.put('record', 'paper', record('paper', { fetched_at: iso(NOW - 74 * HOUR), _academic: true }));
  store.put('record', 'scope', record('scope', { _academic: true, _focused: false, fetched_at: iso(NOW - HOUR) }));
  store.put('record', 'future', record('future', { _academic: true, published_at: iso(NOW + DAY), fetched_at: iso(NOW - HOUR) }));
  store.put('record', 'index', record('index', { _academic: false, content_level: 'index_metadata', fetched_at: iso(NOW - HOUR) }));
  const report = saveReview(store, 'cron', NOW);
  assert.match(report.issues.join('\n'), /行业原文近 72 小时/); assert.match(report.issues.join('\n'), /重点期刊论文近 72 小时/);
  assert.equal(report.content.academic.last_fetched, iso(NOW - 74 * HOUR));
  assert.notEqual(report.content.academic.latest_publication, iso(NOW + DAY));
});

test('daily reports protect scheduled observations and apply manual/catch-up precedence', t => {
  const { store } = fixture(t);
  const manual = saveReview(store, 'manual', NOW);
  assert.deepEqual(saveReview(store, 'catch-up', NOW + 1000), manual);
  const updated = saveReview(store, 'manual', NOW + 2000); assert.notEqual(updated.checked_at, manual.checked_at);
  const scheduled = saveReview(store, 'cron', NOW + 3000); assert.equal(scheduled.mode, 'cron');
  assert.deepEqual(saveReview(store, 'manual', NOW + HOUR), scheduled);
  assert.deepEqual(saveReview(store, 'catchup', NOW + HOUR), scheduled);
  assert.deepEqual(saveReview(store, 'cron', NOW + HOUR), scheduled);
  assert.equal(store.list('review').length, 1);
});

test('review dates use the most recent closed 08:00 window and the 09:35 expected-day threshold', t => {
  const { store } = fixture(t);
  assert.equal(readReview(store, NOW - 1).expected_day, '2026-12-25');
  assert.equal(readReview(store, NOW).expected_day, '2026-12-26');
  assert.equal(readReview(store, Date.parse('2026-12-26T17:00:00Z')).expected_day, '2026-12-26');
  assert.equal(saveReview(store, 'manual', Date.parse('2026-12-26T17:00:00Z')).day, '2026-12-26');
  for (let offset = 1; offset <= 20; offset++) {
    const day = iso(NOW - offset * DAY).slice(0, 10); store.put('review', day, { day, mode: 'cron' });
  }
  const review = readReview(store, NOW);
  assert.equal(review.items.length, 14); assert.equal(review.items[0].day, '2026-12-26');
  assert.ok(review.items.every((item, index, all) => index === 0 || all[index - 1].day > item.day));
  assert.throws(() => saveReview(store, 'unknown', NOW), /Unknown review mode/);
  assert.throws(() => readReview(store, 'invalid'), /Invalid review time/);
});

test('observed zero-job slots remain distinct from missing slots and completed jobs', t => {
  const { store } = fixture(t);
  store.put('tick', '2026-12-25T23', { started_at: '2026-12-25T23:07:00Z', finished_at: '2026-12-25T23:07:01Z', status: 'succeeded', jobs: 0, sent: 0, completed: 0, pending: 0, dead: 0 });
  const report = saveReview(store, 'cron', NOW, { account_today: 0, account_yesterday: 0, secret: 'NEVER EXPOSE', queue_today: '0' });
  assert.equal(report.dispatch.observed, true); assert.equal(report.dispatch.jobs, 0); assert.equal(report.dispatch.last_finish, null);
  assert.match(report.issues.join('\n'), /没有派发采集任务/);
  assert.equal(report.queue.account_today, 0); assert.equal(report.queue.queue_today, null); assert.equal(report.queue.in_use, false);
  assert.doesNotMatch(JSON.stringify(report), /NEVER EXPOSE/);
});
