import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import { rescueAnalytics } from './rescue-analytics.js';
import { handleTelemetry, recordMcpExecution, readAnalytics, handleAdminAnalytics, sessionHash } from './analytics.js';

const ORIGIN = 'https://bioai.example.test';
const env = { SITE_ORIGIN: ORIGIN, ANALYTICS_SALT: 'fixture-secret-'.repeat(4) };
const browser = 'Mozilla/5.0 AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const event = (extra = {}) => ({ event_id: crypto.randomUUID(), session_id: crypto.randomUUID(), event_type: 'page_view', path: '/#frontpage', ...extra });
const telemetry = (body = event(), headers = {}) => new Request(ORIGIN + '/api/telemetry', { method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/json', 'user-agent': browser, ...headers }, body: JSON.stringify(body) });
function fixture(t) {
  const db = new DatabaseSync(':memory:'); t.after(() => db.close());
  const storage = { sql: { exec(text, ...params) { return { toArray: () => db.prepare(text).all(...params) }; } } };
  return { db, storage, metrics: rescueAnalytics(storage) };
}
const utcEnd = () => new Date(Date.now() + 86400000).toISOString();
const webInsert = `INSERT INTO metrics_web_events(event_id,received_at,event_type,session_hash,page_path,target,referrer_host,traffic_class,is_test) VALUES(?,?,?,?,?,?,?,?,?)`;
function web(db, at, extra = {}) {
  const row = { id: crypto.randomUUID(), at, event: 'page_view', hash: 'a'.repeat(64), path: '/', target: null, referrer: null, traffic: 'browser', test: 0, ...extra };
  db.prepare(webInsert).run(row.id, row.at, row.event, row.hash, row.path, row.target, row.referrer, row.traffic, row.test);
}
function mcp(db, at, duration, extra = {}) {
  const row = { tool: 'search_resources', success: 1, traffic: 'unknown', test: 0, ...extra };
  db.prepare('INSERT INTO metrics_mcp_calls(execution_id,started_at,tool_name,success,duration_ms,traffic_class,is_test) VALUES(?,?,?,?,?,?,?)').run(crypto.randomUUID(), at, row.tool, row.success, duration, row.traffic, row.test);
}

test('recovery telemetry retains validation, anonymous hashing and idempotent event acceptance', async t => {
  const { db, metrics } = fixture(t), sample = event({ referrer_host: 'example.org' });
  assert.equal((await handleTelemetry(telemetry(sample), env, () => metrics)).status, 202);
  assert.equal((await handleTelemetry(telemetry(sample), env, () => metrics)).status, 202);
  const rows = db.prepare('SELECT * FROM metrics_web_events').all();
  assert.equal(rows.length, 1); assert.equal(rows[0].session_hash, await sessionHash(sample.session_id, env));
  assert.doesNotMatch(JSON.stringify(rows), new RegExp(sample.session_id));
  assert.ok(!JSON.stringify(rows).includes(browser));
  assert.ok(!JSON.stringify(rows).includes(env.ANALYTICS_SALT));
  const report = await readAnalytics(metrics, 7, utcEnd());
  assert.equal(report.summary.page_views, 1); assert.equal(report.summary.sessions, 1);
  assert.equal(report.engine, 'cloudflare-sqlite'); assert.equal(report.measurement_scope, 'since_recovery');
  assert.match(report.methodology.coverage, /previous PostgreSQL measurements are not included/);
});

test('recovery collection omits opt-outs and rejects private request data before opening SQLite', async () => {
  const blocked = () => { throw new Error('Should not open SQLite'); };
  assert.equal((await handleTelemetry(telemetry(event(), { dnt: '1' }), env, blocked)).status, 204);
  assert.equal((await handleTelemetry(telemetry(event(), { 'sec-gpc': '1' }), env, blocked)).status, 204);
  assert.equal((await handleTelemetry(telemetry(event({ query: 'private query' })), env, blocked)).status, 422);
  assert.equal((await handleTelemetry(telemetry(event(), { origin: 'https://other.test' }), env, blocked)).status, 403);
});

test('recovery MCP writes registered execution results only and remains fail open', async t => {
  const { db, metrics } = fixture(t), tasks = [], ctx = { waitUntil(task) { tasks.push(task); } };
  const request = new Request(ORIGIN + '/mcp', { headers: { 'user-agent': 'native-client' } });
  recordMcpExecution(request, env, ctx, metrics, { tool_name: 'get_company', success: false, duration_ms: 12.8, started_at: new Date().toISOString(), query: 'private query', arguments: { password: 'private' } });
  await Promise.all(tasks);
  const rows = db.prepare('SELECT * FROM metrics_mcp_calls').all();
  assert.equal(rows.length, 1); assert.equal(rows[0].success, 0); assert.equal(rows[0].duration_ms, 13);
  assert.doesNotMatch(JSON.stringify(rows), /private query|password|arguments/);
  recordMcpExecution(request, env, ctx, metrics, { tool_name: 'tools/list', success: true, duration_ms: 1, started_at: new Date().toISOString() });
  await Promise.all(tasks); assert.equal(db.prepare('SELECT count(*) AS n FROM metrics_mcp_calls').get().n, 1);
  const report = await readAnalytics(metrics, 7, utcEnd());
  assert.equal(report.mcp.tool_calls, 1); assert.equal(report.mcp.errors, 1); assert.equal(report.mcp.error_rate, 1);
});

test('SQLite metrics reproduce browser exclusions, distinct sessions, Beijing days and interpolated P95', async t => {
  const { db, metrics } = fixture(t);
  const end = utcEnd(), midnight = Date.parse(end.slice(0, 10) + 'T00:00:00Z');
  const before = new Date(midnight - 86400000 + 15 * 3600000).toISOString();
  const after = new Date(midnight - 86400000 + 17 * 3600000).toISOString();
  db.prepare('UPDATE metrics_analytics_state SET collected_since=?').run(new Date(midnight - 7 * 86400000).toISOString());
  web(db, before); web(db, after, { path: '/briefings', referrer: 'example.org' });
  web(db, after, { event: 'outbound_click', target: 'source.test' });
  web(db, after, { traffic: 'automated' }); web(db, after, { traffic: 'unknown' }); web(db, after, { test: 1 });
  mcp(db, before, 10); mcp(db, after, 30, { success: 0 }); mcp(db, after, 50, { tool: 'get_company' }); mcp(db, after, 5000, { test: 1 });
  const report = await readAnalytics(metrics, 7, end);
  assert.equal(report.summary.page_views, 2); assert.equal(report.summary.sessions, 1); assert.equal(report.summary.clicks, 1);
  assert.equal(report.summary.outbound_clicks, 1); assert.equal(report.mcp.tool_calls, 3);
  assert.equal(report.mcp.successes, 2); assert.equal(report.mcp.errors, 1); assert.equal(report.mcp.avg_duration_ms, 30);
  assert.equal(report.mcp.p95_duration_ms, 48); assert.equal(report.mcp.tools.find(item => item.tool === 'search_resources').p95_duration_ms, 29);
  assert.deepEqual(report.excluded, { test_events: 1, automated_web_events: 1, unknown_web_events: 1, test_mcp_calls: 1 });
  const days = report.daily.filter(item => item.page_views > 0); assert.equal(days.length, 2);
  assert.ok(days.every(item => item.sessions === 1));
  assert.deepEqual(report.top_actions, [{ event_type: 'outbound_click', target: 'source.test', count: 1 }]);
  assert.equal(report.top_referrers.length, 2);
});

test('recovery collection start survives reinitialization and pre-start calendar days are missing', async t => {
  const { db, storage, metrics } = fixture(t);
  const initial = db.prepare('SELECT collected_since FROM metrics_analytics_state').get().collected_since;
  const again = rescueAnalytics(storage);
  assert.equal(db.prepare('SELECT collected_since FROM metrics_analytics_state').get().collected_since, initial);
  const report = await readAnalytics(again, 7, new Date(Date.now() + 1000));
  assert.equal(report.collected_since, initial); assert.equal(report.daily.length, 7);
  assert.equal(report.daily[0].page_views, null); assert.equal(report.daily.at(-1).page_views, 0);
  assert.equal(report.mcp.avg_duration_ms, null); assert.equal(report.mcp.p95_duration_ms, null); assert.equal(report.mcp.error_rate, null);
  assert.equal(report.retention_days, 90);
  await assert.rejects(metrics.query('SELECT * FROM private_table'), /Unsupported recovery analytics query/);
});

test('recovery retention deletes only measurements older than 90 days', t => {
  const { db, metrics } = fixture(t), now = new Date(), boundary = new Date(now.getTime() - 90 * 86400000).toISOString(), old = new Date(now.getTime() - 91 * 86400000).toISOString();
  web(db, old); web(db, boundary); mcp(db, old, 10); mcp(db, boundary, 20);
  assert.deepEqual(metrics.cleanup(now), { web_events_deleted: 1, mcp_calls_deleted: 1 });
  assert.equal(db.prepare('SELECT count(*) n FROM metrics_web_events').get().n, 1);
  assert.equal(db.prepare('SELECT count(*) n FROM metrics_mcp_calls').get().n, 1);
  assert.ok(db.prepare('SELECT name FROM sqlite_master WHERE type=\'table\'').all().every(item => item.name.startsWith('metrics_')));
});

test('recovery admin analytics preserve request validation and existing response fields', async t => {
  const { metrics } = fixture(t);
  assert.equal((await handleAdminAnalytics(new Request(ORIGIN + '/api/admin/analytics?days=90'), metrics)).status, 422);
  assert.equal((await handleAdminAnalytics(new Request(ORIGIN + '/api/admin/analytics?days=7&days=1'), metrics)).status, 422);
  const response = await handleAdminAnalytics(new Request(ORIGIN + '/api/admin/analytics?days=30'), metrics);
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store');
  const report = await response.json(); assert.equal(report.daily.length, 30); assert.equal(report.timezone, 'Asia/Shanghai');
});

test('admin recovery review explains direct collection and missing work while preserving original PG display', async () => {
  const window = {};
  vm.runInNewContext(await readFile(new URL('../../dist/admin-panel.js', import.meta.url), 'utf8'), { window, Intl });
  const report = { day: '2026-12-26', checked_at: '2026-12-26T01:35:00Z', engine: 'cloudflare-sqlite', mode: 'catch-up', status: 'warning', dispatch: { jobs: 0, sent: 0, completed: 0, status: 'missing' }, issues: ['该时段尚未部署 <script>'] };
  const html = window.AdminPanel.reviewsMarkup({ items: [report] });
  assert.match(html, /无需采集队列/); assert.match(html, /未采集/); assert.match(html, /补查/);
  assert.match(html, /&lt;script&gt;/); assert.doesNotMatch(html, /<script>|队列额度与积压/);
  const original = window.AdminPanel.reviewsMarkup({ items: [{ ...report, engine: undefined, mode: 'cron' }] });
  assert.match(original, /队列额度与积压/); assert.match(original, /定时复查/); assert.match(original, /未获取/);
  const analytics = window.AdminPanel.analyticsMarkup({ engine: 'cloudflare-sqlite', collected_since: report.checked_at, summary: {}, mcp: {}, daily: [{ date: '2026-12-25', page_views: null, clicks: null, mcp_tool_calls: null }], excluded: {} });
  assert.match(analytics, /恢复后的统计起点/); assert.match(analytics, /恢复前的统计尚未接回/);
  assert.doesNotMatch(analytics, /<circle /);
});
