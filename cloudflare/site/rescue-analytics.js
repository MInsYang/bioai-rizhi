/** Anonymous first-party measurements in the recovery Durable Object. */
const RETENTION_DAYS = 90, DAY = 86400000;
const initialized = new WeakSet();
const iso = value => new Date(value).toISOString();
const resultRows = cursor => cursor.toArray();
const bool = value => value === true || value === 1 ? 1 : 0;
const BROWSER = "is_test=0 AND traffic_class='browser'";
const WEB_BOUNDS = 'received_at>=? AND received_at<?';
const MCP_BOUNDS = 'started_at>=? AND started_at<?';

export function rescueAnalytics(storage) {
  if (!storage?.sql?.exec) throw new Error('SQLite analytics storage is unavailable');
  const exec = (text, params = []) => resultRows(storage.sql.exec(text, ...params));
  if (!initialized.has(storage)) {
    exec(`CREATE TABLE IF NOT EXISTS metrics_analytics_state (
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), collected_since TEXT NOT NULL)`);
    exec(`CREATE TABLE IF NOT EXISTS metrics_web_events (
      event_id TEXT PRIMARY KEY, received_at TEXT NOT NULL,
      event_type TEXT NOT NULL CHECK(event_type IN ('page_view','outbound_click','company_open','resource_open','mcp_copy','rss_click')),
      session_hash TEXT NOT NULL CHECK(length(session_hash)=64 AND session_hash NOT GLOB '*[^a-f0-9]*'),
      page_path TEXT NOT NULL CHECK(length(page_path) BETWEEN 1 AND 200),
      target TEXT CHECK(target IS NULL OR length(target) BETWEEN 1 AND 253),
      referrer_host TEXT CHECK(referrer_host IS NULL OR length(referrer_host) BETWEEN 1 AND 253),
      traffic_class TEXT NOT NULL CHECK(traffic_class IN ('browser','automated','unknown')),
      is_test INTEGER NOT NULL CHECK(is_test IN (0,1)),
      classification_version TEXT NOT NULL DEFAULT 'user_agent_heuristic_v1' CHECK(classification_version='user_agent_heuristic_v1'))`);
    exec('CREATE INDEX IF NOT EXISTS metrics_web_received_idx ON metrics_web_events(received_at)');
    exec(`CREATE TABLE IF NOT EXISTS metrics_mcp_calls (
      execution_id TEXT PRIMARY KEY, started_at TEXT NOT NULL,
      tool_name TEXT NOT NULL CHECK(tool_name IN ('search_resources','get_resource','search_companies','get_company','get_source_status')),
      success INTEGER NOT NULL CHECK(success IN (0,1)), duration_ms INTEGER NOT NULL CHECK(duration_ms>=0),
      traffic_class TEXT NOT NULL CHECK(traffic_class IN ('browser','automated','unknown')),
      is_test INTEGER NOT NULL CHECK(is_test IN (0,1)))`);
    exec('CREATE INDEX IF NOT EXISTS metrics_mcp_started_idx ON metrics_mcp_calls(started_at)');
    exec('INSERT INTO metrics_analytics_state(singleton,collected_since) VALUES(1,?) ON CONFLICT(singleton) DO NOTHING', [new Date().toISOString()]);
    initialized.add(storage);
  }

  let lastCleanup = 0;
  function cleanup(atTime = new Date()) {
    const cutoff = iso(new Date(atTime).getTime() - RETENTION_DAYS * DAY);
    exec('DELETE FROM metrics_web_events WHERE received_at<?', [cutoff]);
    const web = exec('SELECT changes() AS count')[0].count;
    exec('DELETE FROM metrics_mcp_calls WHERE started_at<?', [cutoff]);
    const result = { web_events_deleted: Number(web), mcp_calls_deleted: Number(exec('SELECT changes() AS count')[0].count) };
    lastCleanup = Date.now();
    return result;
  }
  cleanup();

  // Only the existing validated telemetry writes may cross this adapter.
  // It is deliberately not an arbitrary PostgreSQL-to-SQLite query gateway.
  async function query(text, params = []) {
    if (Date.now() - lastCleanup >= 3600000) cleanup();
    if (/^\s*INSERT INTO usage_web_events\s*\(/i.test(text) && params.length === 8) {
      exec(`INSERT INTO metrics_web_events(event_id,event_type,session_hash,page_path,target,referrer_host,traffic_class,is_test,received_at)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id) DO NOTHING`, [...params.slice(0, 7), bool(params[7]), new Date().toISOString()]);
      return [];
    }
    if (/^\s*INSERT INTO usage_mcp_calls\s*\(/i.test(text) && params.length === 7) {
      const [id, started, tool, success, duration, traffic, isTest] = params;
      exec(`INSERT INTO metrics_mcp_calls(execution_id,started_at,tool_name,success,duration_ms,traffic_class,is_test)
        VALUES(?,?,?,?,?,?,?) ON CONFLICT(execution_id) DO NOTHING`, [id, iso(started), tool, bool(success), duration, traffic, bool(isTest)]);
      return [];
    }
    throw new Error('Unsupported recovery analytics query');
  }

  function percentile(bounds, count, tool) {
    if (!count) return null;
    const position = (count - 1) * .95, offset = Math.floor(position);
    const values = exec(`SELECT duration_ms FROM metrics_mcp_calls WHERE ${MCP_BOUNDS} AND is_test=0${tool ? ' AND tool_name=?' : ''}
      ORDER BY duration_ms LIMIT 2 OFFSET ?`, [...bounds, ...(tool ? [tool] : []), offset]).map(item => Number(item.duration_ms));
    return values[0] + ((values[1] ?? values[0]) - values[0]) * (position - offset);
  }

  function analyticsRows(period) {
    cleanup();
    const bounds = [iso(period.start), iso(period.end)];
    const state = exec('SELECT collected_since FROM metrics_analytics_state WHERE singleton=1');
    const summary = exec(`SELECT count(*) FILTER(WHERE event_type='page_view') AS page_views,
      count(DISTINCT session_hash) FILTER(WHERE event_type='page_view') AS sessions,
      count(*) FILTER(WHERE event_type<>'page_view') AS clicks,
      count(*) FILTER(WHERE event_type='outbound_click') AS outbound_clicks,
      count(*) FILTER(WHERE event_type='resource_open') AS resource_opens,
      count(*) FILTER(WHERE event_type='company_open') AS company_opens,
      count(*) FILTER(WHERE event_type='mcp_copy') AS mcp_copies,
      count(*) FILTER(WHERE event_type='rss_click') AS rss_clicks
      FROM metrics_web_events WHERE ${WEB_BOUNDS} AND ${BROWSER}`, bounds);
    const aggregate = `count(*) AS tool_calls,count(*) FILTER(WHERE success=1) AS successes,
      count(*) FILTER(WHERE success=0) AS errors,avg(duration_ms) AS avg_duration_ms`;
    const mcp = exec(`SELECT ${aggregate} FROM metrics_mcp_calls WHERE ${MCP_BOUNDS} AND is_test=0`, bounds);
    mcp[0].p95_duration_ms = percentile(bounds, Number(mcp[0].tool_calls));
    const tools = exec(`SELECT tool_name AS tool,${aggregate} FROM metrics_mcp_calls WHERE ${MCP_BOUNDS} AND is_test=0
      GROUP BY tool_name ORDER BY tool_calls DESC,tool_name`, bounds);
    for (const tool of tools) tool.p95_duration_ms = percentile(bounds, Number(tool.tool_calls), tool.tool);
    const webDays = exec(`SELECT substr(datetime(received_at,'+8 hours'),1,10) AS date,
      count(*) FILTER(WHERE event_type='page_view') AS page_views,
      count(DISTINCT session_hash) FILTER(WHERE event_type='page_view') AS sessions,
      count(*) FILTER(WHERE event_type<>'page_view') AS clicks
      FROM metrics_web_events WHERE ${WEB_BOUNDS} AND ${BROWSER} GROUP BY 1`, bounds);
    const mcpDays = exec(`SELECT substr(datetime(started_at,'+8 hours'),1,10) AS date,
      count(*) AS mcp_tool_calls,count(*) FILTER(WHERE success=1) AS mcp_successes,count(*) FILTER(WHERE success=0) AS mcp_errors
      FROM metrics_mcp_calls WHERE ${MCP_BOUNDS} AND is_test=0 GROUP BY 1`, bounds);
    const daily = [];
    const coverageDay = new Date(Date.parse(state[0].collected_since) + 8 * 3600000).toISOString().slice(0, 10);
    for (let stamp = Date.parse(period.start_date + 'T00:00:00Z'); stamp <= Date.parse(period.end_date + 'T00:00:00Z'); stamp += DAY) {
      const date = new Date(stamp).toISOString().slice(0, 10), empty = date < coverageDay ? null : 0;
      daily.push({ date, page_views: empty, sessions: empty, clicks: empty, mcp_tool_calls: empty, mcp_successes: empty, mcp_errors: empty,
        ...(webDays.find(item => item.date === date) || {}), ...(mcpDays.find(item => item.date === date) || {}) });
    }
    const pages = exec(`SELECT page_path AS path,count(*) AS page_views,count(DISTINCT session_hash) AS sessions
      FROM metrics_web_events WHERE ${WEB_BOUNDS} AND ${BROWSER} AND event_type='page_view'
      GROUP BY page_path ORDER BY page_views DESC,page_path LIMIT 10`, bounds);
    const referrers = exec(`SELECT COALESCE(referrer_host,'(direct)') AS referrer_host,count(*) AS page_views,count(DISTINCT session_hash) AS sessions
      FROM metrics_web_events WHERE ${WEB_BOUNDS} AND ${BROWSER} AND event_type='page_view'
      GROUP BY referrer_host ORDER BY page_views DESC,referrer_host LIMIT 10`, bounds);
    const actions = exec(`SELECT event_type,target,count(*) AS count FROM metrics_web_events
      WHERE ${WEB_BOUNDS} AND ${BROWSER} AND event_type<>'page_view'
      GROUP BY event_type,target ORDER BY count DESC,event_type,target LIMIT 10`, bounds);
    const excluded = exec(`SELECT count(*) FILTER(WHERE is_test=1) AS test_events,
      count(*) FILTER(WHERE is_test=0 AND traffic_class='automated') AS automated_web_events,
      count(*) FILTER(WHERE is_test=0 AND traffic_class='unknown') AS unknown_web_events,
      (SELECT count(*) FROM metrics_mcp_calls WHERE ${MCP_BOUNDS} AND is_test=1) AS test_mcp_calls
      FROM metrics_web_events WHERE ${WEB_BOUNDS}`, [...bounds, ...bounds]);
    return [state, summary, mcp, tools, daily, pages, referrers, actions, excluded];
  }
  return { engine: 'cloudflare-sqlite', query, analyticsRows, cleanup };
}
