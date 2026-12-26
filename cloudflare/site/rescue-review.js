/** Daily operations review from recovery observations, never from guessed PG totals. */
const HOUR = 3600000, DAY = 24 * HOUR;
const list = (store, kind) => {
  const value = store.list(kind);
  return Array.isArray(value) ? value : [];
};
const instant = value => value == null || value === '' ? NaN : typeof value === 'number' ? value : Date.parse(value);
const iso = value => new Date(value).toISOString();
const date = value => iso(value).slice(0, 10);
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null;
const stamp = (value, now = Infinity) => Number.isFinite(instant(value)) && instant(value) <= now ? iso(instant(value)) : null;
const modes = new Map([['cron', 'cron'], ['scheduled', 'cron'], ['manual', 'manual'], ['catchup', 'catchup'], ['catch-up', 'catchup'], ['catch_up', 'catchup']]);
const latest = values => values.filter(Number.isFinite).reduce((best, value) => Math.max(best, value), -Infinity);

function sourceHealth(store, now) {
  const configured = new Map();
  for (const source of [...list(store, 'poll'), ...list(store, 'channel')]) if (source?.id) configured.set(source.id, source);
  const items = [...configured.values()].map(source => {
    const current = store.get('source', source.id), push = source.adapter === 'youtube_websub';
    // A WebSub channel is itself operational state, including its latest lease.
    const state = push ? { ...source, ...(current || {}), config: source.config } : current;
    const enabled = typeof state?.enabled === 'boolean' ? state.enabled : typeof source.enabled === 'boolean' ? source.enabled : null;
    const failures = count(state?.consecutive_failures);
    const last = stamp(push ? [source.last_success_at, current?.last_success_at].filter(value => stamp(value, now)).sort((a, b) => instant(b) - instant(a))[0] : state?.last_success_at, now);
    const next = stamp(state?.next_poll_at), ttl = Number(state?.ttl_hours ?? source.ttl_hours);
    const threshold = Math.max(48, Number.isFinite(ttl) && ttl > 0 ? 3 * ttl : 48);
    const lease = push ? stamp(source.config?.lease_until) : null;
    const missing = !state || enabled === null || failures === null;
    const stale = push ? !lease || instant(lease) <= now : !last || now - instant(last) >= threshold * HOUR || !next || instant(next) < now - 2 * HOUR;
    const matched = count(state?.matched ?? source.config?.last_collection?.matched_total);
    return {
      id: source.id, name: String(source.name || current?.name || source.registry_key || source.id).slice(0, 300),
      registry_key: source.registry_key ?? null, enabled, failures, last_success_at: last,
      next_poll_at: next, stale, matched, observed: Boolean(state), missing,
      ...(push ? { subscription_expires_at: lease } : { stale_after_hours: threshold }),
      alert: enabled !== true || missing || failures > 0 || stale,
    };
  }).sort((a, b) => Number(b.alert) - Number(a.alert) || a.name.localeCompare(b.name, 'en'));
  return {
    total: items.filter(item => item.enabled === true).length, configured_total: items.length,
    alerts: items.filter(item => item.alert).length, missing: items.filter(item => item.missing).length,
    items,
  };
}

function dispatchSnapshot(store, cutoff, now) {
  const slot = iso(cutoff - HOUR).slice(0, 13), morning = store.get('tick', slot);
  const ticks = [];
  for (let hour = 0; hour <= 24; hour++) {
    const tick = store.get('tick', iso(now - hour * HOUR).slice(0, 13));
    if (tick && instant(tick.started_at) >= now - DAY && instant(tick.started_at) <= now) ticks.push(tick);
  }
  const succeeded = ticks.filter(tick => tick.status === 'succeeded').map(tick => instant(tick.finished_at || tick.started_at));
  const dispatch = {
    slot, observed: Boolean(morning), status: morning ? String(morning.status || 'unknown') : 'missing',
    started_at: stamp(morning?.started_at, now), finished_at: stamp(morning?.finished_at, now),
    last_finish: stamp(morning?.last_finish, now), last_cron: stamp(latest(succeeded), now),
    jobs: count(morning?.jobs), completed: count(morning?.completed), dead: count(morning?.dead),
    pending: count(morning?.pending), sent: count(morning?.sent),
    failed_24h: ticks.length >= 24 && ticks.every(tick => ['succeeded', 'failed', 'running'].includes(tick.status)) ? ticks.filter(tick => tick.status === 'failed').length : null,
    observed_hours_24h: ticks.length, quota_hit: null, ready: null, expired: null, retries: null, terminal: null,
  };
  // The overview can retain the latest dispatcher timestamp if a tick expired.
  const overview = store.get('overview', 'all');
  const recent = overview?.scheduler_latest_run;
  if (recent?.trigger_kind === 'cron' && recent.status === 'succeeded' && stamp(recent.finished_at || recent.started_at, now)) {
    const last = latest([instant(dispatch.last_cron), instant(recent.finished_at || recent.started_at)]);
    dispatch.last_cron = stamp(last, now);
  }
  return dispatch;
}

function resourceSummary(store, cutoff, now, day) {
  const records = list(store, 'record'), visible = records.filter(item => item._focused === true && item.content_level !== 'index_metadata' &&
    Number.isFinite(instant(item.fetched_at)) && instant(item.fetched_at) <= now &&
    (!Number.isFinite(instant(item.published_at)) || instant(item.published_at) <= now));
  const content = {};
  for (const [desk, academic] of [['industry', false], ['academic', true]]) {
    const items = visible.filter(item => (item._academic === true) === academic);
    content[desk] = {
      added: items.filter(item => instant(item.fetched_at) >= cutoff - DAY && instant(item.fetched_at) < cutoff).length,
      last_fetched: stamp(latest(items.map(item => instant(item.fetched_at))), now),
      latest_publication: stamp(latest(items.map(item => instant(item.published_at))), now),
    };
  }
  const unique = new Map();
  for (const item of records) if (instant(item.fetched_at) >= cutoff - DAY && instant(item.fetched_at) < cutoff) unique.set(item._key || item.id, item);
  const windowed = [...unique.values()];
  const text = item => item.content_level !== 'index_metadata' &&
    (Boolean(String(item.excerpt ?? '').trim()) || Boolean(String((store.get('record', item.id) || {}).content_text ?? '').trim()));
  const stored = store.get('digest', day);
  const ids = Array.isArray(stored?.record_ids) ? [...new Set(stored.record_ids)] : null;
  const current = ids?.map(id => store.get('record', id)).filter(item => item?._focused === true && item.content_level !== 'index_metadata');
  return {
    content,
    digest: {
      raw: null, unique: windowed.length,
      index_only: windowed.filter(item => item.content_level === 'index_metadata').length,
      with_text: windowed.filter(text).length,
      eligible: windowed.filter(item => item._digest === true && item._focused === true && text(item)).length,
      generated_at: stamp(stored?.generated_at, now), selected: count(stored?.total_records),
      public: current ? current.length : null,
      window_start: iso(cutoff - DAY), window_end: iso(cutoff),
    },
  };
}

function queueSnapshot(queue) {
  const result = { in_use: false };
  for (const key of ['limit', 'account_yesterday', 'account_today', 'queue_yesterday', 'queue_today', 'backlog', 'oldest_seconds']) result[key] = count(queue?.[key]);
  return result;
}

export function saveReview(store, mode, now = Date.now(), queue = {}) {
  now = instant(now);
  if (!Number.isFinite(now)) throw new TypeError('Invalid review time');
  mode = modes.get(mode);
  if (!mode) throw new TypeError('Unknown review mode');
  // UTC midnight is Beijing 08:00. During Beijing's early morning the most
  // recent closed digest still belongs to the preceding Beijing calendar day.
  const day = date(now), cutoff = Date.parse(day + 'T00:00:00Z'), existing = store.get('review', day);
  if (existing && (existing.mode === 'cron' || mode === 'catchup' || mode === 'manual' && existing.mode !== 'manual')) return existing;
  const activation = typeof store.status === 'function' ? store.status() : store.get('state', 'active');
  const activated_at = stamp(activation?.activated_at, now);
  const dispatch = dispatchSnapshot(store, cutoff, now), sources = sourceHealth(store, now);
  const { content, digest } = resourceSummary(store, cutoff, now, day);
  const warnings = [], errors = [], notes = [
    '原 PostgreSQL 数据库因 quota exceeded 暂不可用；当前由 Cloudflare SQLite 恢复库提供服务。',
    '恢复库保存公开去重投影，不持有历史原始入库总量；原始入库数及未观测的任务指标保持未采集。',
  ];
  if (!dispatch.observed) warnings.push('07:07 时段未采集到当前恢复引擎的任务记录；可能尚未部署或该时段未执行，不能据此判断为零任务。');
  else if (dispatch.jobs === 0) notes.push('07:07 时段没有派发采集任务，本时段的采集结果未观测；成功派发不代表新增正文。');
  else if ([dispatch.jobs, dispatch.completed, dispatch.pending, dispatch.dead, dispatch.sent].some(value => value === null)) warnings.push('07:07 任务记录不完整，缺失的任务计数保持未采集。');
  if (dispatch.dead > 0 || dispatch.pending > 0 || dispatch.status === 'failed') errors.push('07:07 时段存在失败或尚未完成的采集任务，请核对当前来源状态。');
  if (!dispatch.last_cron || now - instant(dispatch.last_cron) > 3 * HOUR) warnings.push('最近 3 小时未观测到成功的恢复引擎自动派发；恢复前的派发记录不在本引擎观测范围内。');
  if (!activated_at || instant(activated_at) > cutoff - DAY) notes.push('本日报窗口包含恢复前的历史时段；来源快照和已保存原文可读取，但该时段的任务过程未被恢复引擎观测。');
  if (!digest.generated_at) errors.push('未找到本期已经生成的 08:00 日报，生成情况保持未采集。');
  else if (digest.selected === null || digest.public === null) warnings.push('本期日报选集数据不完整，缺失的选入或公开计数保持未采集。');
  else if (digest.selected === 0) {
    if (digest.eligible > 0) warnings.push('当前窗口有符合条件的原文，但冻结日报没有选入；请核对实际入库时间。');
    else if (digest.unique > 0 && digest.unique === digest.index_only) warnings.push('本期只有标题与链接，没有可选入日报的正文或论文摘要。');
    else if (digest.with_text === 0) warnings.push('本期没有新增可用于日报的正文或摘要；历史文章不用于填充日报。');
    else warnings.push('本期正文或摘要没有通过全部日报主题和期刊筛选。');
  } else if (digest.public === 0) warnings.push('日报生成时已选入记录，但当前没有可公开的原文。');
  for (const [desk, label] of [['industry', '行业原文'], ['academic', '重点期刊论文']]) {
    if (!content[desk].last_fetched || now - instant(content[desk].last_fetched) >= 3 * DAY) warnings.push(`${label}近 72 小时无新增公开记录，请核对来源更新和筛选情况。`);
  }
  if (sources.total === 0) errors.push('未找到已启用的云端采集或订阅来源。');
  if (sources.alerts > 0) warnings.push(`${sources.alerts} 个来源抓取失败、更新超期、订阅到期或状态缺测，请查看来源状态。`);
  const measuredQueue = queueSnapshot(queue);
  if (measuredQueue.account_yesterday === null || measuredQueue.account_today === null) notes.push('部分 Cloudflare 官方操作数未获取，保持未采集；恢复引擎直接采集，无需采集队列。');
  const report = {
    engine: 'cloudflare-sqlite', day, checked_at: iso(now), mode,
    status: errors.length ? 'error' : warnings.length ? 'warning' : 'ok',
    issues: [...errors, ...warnings, ...notes],
    observation: { activated_at, snapshot_at: stamp(activation?.snapshot_at, now), historical_tasks_observed: false, primary_database_status: 'quota_exceeded' },
    queue: measuredQueue, dispatch, sources, content, digest,
  };
  store.put('review', day, report);
  return report;
}

export function readReview(store, now = Date.now()) {
  now = instant(now);
  if (!Number.isFinite(now)) throw new TypeError('Invalid review time');
  return {
    expected_day: date(now - 95 * 60000),
    items: [...list(store, 'review')].filter(report => /^\d{4}-\d{2}-\d{2}$/.test(report?.day || ''))
      .sort((a, b) => b.day.localeCompare(a.day)).slice(0, 14),
  };
}
