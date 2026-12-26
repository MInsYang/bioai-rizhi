import { TOPICS } from './topics.js';

// The rescue store contains publication flags beside the public API snapshot.
// Read those flags here, but return only the fields used by public templates.
const rows = (store, kind) => store.list(kind) || [];
const time = value => value == null || value === '' ? NaN : new Date(value).getTime();
const day = value => value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? '').slice(0, 10);
const idOrder = (a, b) => String(a.id ?? a.slug ?? '').localeCompare(String(b.id ?? b.slug ?? ''), 'en');
const descendingTime = (a, b, field) => {
  const left = time(a[field]), right = time(b[field]);
  return (Number.isFinite(right) ? right : -Infinity) - (Number.isFinite(left) ? left : -Infinity) || idOrder(a, b);
};
const clean = value => {
  if (Array.isArray(value)) return value.map(clean);
  if (!value || typeof value !== 'object' || value instanceof Date) return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith('_') && !/^(?:raw_payload|seed_payload|config|database_url|authorization|password|passphrase|secret|access_token|refresh_token|lease_token|content_text|source_id|content_hash|constructor|prototype)$/i.test(key)).map(([key, item]) => [key, clean(item)]));
};
const pick = (item, fields) => Object.fromEntries(fields.filter(key => item[key] !== undefined).map(key => [key, clean(item[key])]));
const recordFields = ['id', 'title', 'canonical_url', 'published_at', 'fetched_at', 'source_name', 'source_type', 'registry_key', 'company_slug', 'company_name', 'company_name_en', 'academic', 'excerpt'];
const publicRecord = item => pick(item, recordFields);
const publicEvent = item => pick(item, ['id', 'title', 'summary', 'display_date', 'occurred_at', 'published_at', 'event_type', 'evidence_count', 'companies']);
const publicCompany = item => pick(item, ['slug', 'name_zh', 'name_en', 'track', 'region']);
const academic = item => item._academic === true;
const focused = item => item._focused === true;

// Match public_resources: body before directory, PubMed before other copies,
// then newest collection. Selection happens before any page-specific filters.
function resources(store) {
  const ordered = [...rows(store, 'record')].sort((a, b) =>
    Number(a.content_level === 'index_metadata') - Number(b.content_level === 'index_metadata') ||
    Number(b.registry_key === 'pubmed-eutils') - Number(a.registry_key === 'pubmed-eutils') ||
    descendingTime(a, b, 'fetched_at'));
  const seen = new Set();
  return ordered.filter(item => {
    const key = item._key || 'record:' + item.id;
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}

export function rescueIndexHeadlines(store, at = new Date()) {
  const finish = time(at), start = finish - 30 * 86400000;
  const relevant = /(^|[^a-z])AI([^a-z]|$)|artificial intelligence|organoid|virtual cell|digital twin|人工智能|类器官|虚拟细胞|虚拟器官|虚拟胚胎|智能制药/i;
  const excluded = /quantum dots|quantum materials|量子材料|量子点|奖项|荣誉|评选|榜单|获奖|award|webinar|大会|参展|横评|推荐/i;
  const priority = /合作|融资|数据|临床|开发|实验室|collaborat|financing|partner|trial/i;
  const candidates = resources(store).filter(item => item.content_level === 'index_metadata' &&
    item.provenance?.format === 'official_index' && item.fulltext_status === 'not_fetched' && item.company_slug &&
    ['newsroom', 'blog', 'investor_relations'].includes(item.source_type) &&
    time(item.published_at) >= start && time(item.published_at) <= finish && relevant.test(item.title || '') && !excluded.test(item.title || ''))
    .sort((a, b) => time(b.published_at) - time(a.published_at) || Number(priority.test(b.title)) - Number(priority.test(a.title)) || idOrder(a, b));
  const seen = new Set(), selected = candidates.filter(item => {
    if (seen.has(item.company_slug)) return false;
    seen.add(item.company_slug); return true;
  });
  return { items: selected.slice(0, 4).map(item => pick(item, ['id', 'title', 'company_name', 'company_name_en', 'source_name', 'published_at', 'content_level'])) };
}

export function rescueReadEdition(store, at = new Date()) {
  const start = time(at) - 30 * 86400000;
  const candidates = resources(store).filter(focused).map(item => {
    const dates = [time(item.published_at), time(item.fetched_at)].filter(Number.isFinite);
    return { item, listing: dates.length ? Math.min(...dates) : NaN };
  }).filter(row => row.listing >= start).sort((a, b) => b.listing - a.listing || idOrder(a.item, b.item));
  const counts = [0, 0];
  const selected = candidates.filter(({item}) => ++counts[Number(academic(item))] <= 20).map(({item}) => item);
  const records = selected.map(publicRecord);
  const eventRows = [...rows(store, 'event')].sort((a, b) => descendingTime({ ...a, date: a.occurred_at || a.published_at }, { ...b, date: b.occurred_at || b.published_at }, 'date')).slice(0, 6);
  const companyRows = rows(store, 'company').filter(item => item.include_in_company_wall === true && item.status === 'active')
    .sort((a, b) => String(a.name_zh || '\uffff').localeCompare(String(b.name_zh || '\uffff'), 'en') || String(a.slug).localeCompare(String(b.slug), 'en'));
  const companies = companyRows.slice(0, 8).map(publicCompany), events = eventRows.map(publicEvent);
  const overview = store.get('overview', 'all') || {};
  return {
    edition: {
      links: rescueIndexHeadlines(store, at),
      overview: { companies: companyRows.length, last_success_at: overview.last_success_at ?? null },
      industry: { items: selected.filter(item => !academic(item)).map(publicRecord) },
      papers: { items: selected.filter(academic).map(publicRecord) },
      ev: { items: events.map(item => pick(item, ['id', 'title', 'display_date', 'event_type'])) },
    },
    records: { items: records.slice(0, 8) }, events: { items: events }, companies: { items: companies },
  };
}

export function rescueGetDigest(store, selectedDay) {
  const stored = selectedDay ? store.get('digest', selectedDay) : [...rows(store, 'digest')].sort((a, b) => day(b.digest_date).localeCompare(day(a.digest_date)))[0];
  if (!stored) return null;
  const digest = pick(stored, ['digest_date', 'window_start', 'window_end', 'generated_at']);
  const selected = Array.isArray(stored.record_ids) ? [...new Set(stored.record_ids)] : [];
  const records = selected.map(id => store.get('record', id)).filter(item => item && focused(item))
    .sort((a, b) => Number(Boolean(a.academic)) - Number(Boolean(b.academic)) || descendingTime(a, b, 'fetched_at'));
  digest.items = records.map(item => ({ ...publicRecord(item), excerpt: String(item.content_text ?? item.excerpt ?? '').slice(0, 400), ...(Array.isArray(item.classification?.topic_ids) ? { topics: clean(item.classification.topic_ids) } : {}) }));
  digest.original_selection_count = Number(stored.total_records || 0);
  digest.total_records = digest.items.length;
  if (digest.original_selection_count === 0 && digest.window_start && digest.window_end) {
    if (stored.window_summary && typeof stored.window_summary === 'object') {
      digest.window_summary = pick(stored.window_summary, ['total', 'index_only', 'with_text']);
    } else {
      const windowRows = resources(store).filter(item => time(item.fetched_at) >= time(digest.window_start) && time(item.fetched_at) < time(digest.window_end));
      digest.window_summary = {
        total: windowRows.length,
        index_only: windowRows.filter(item => item.content_level === 'index_metadata').length,
        with_text: windowRows.filter(item => item.content_level !== 'index_metadata' && String((store.get('record', item.id) || item).content_text ?? item.excerpt ?? '').trim()).length,
      };
    }
  }
  return digest;
}

export function rescueWeeklyBriefing(store, window) {
  const inWindow = value => time(value) >= time(window.start) && time(value) < time(window.end);
  const records = resources(store).filter(item => focused(item) && inWindow(item.fetched_at)).sort((a, b) => descendingTime(a, b, 'fetched_at'));
  const events = rows(store, 'event').filter(item => inWindow(item.occurred_at || item.published_at))
    .sort((a, b) => descendingTime({ ...a, date: a.occurred_at || a.published_at }, { ...b, date: b.occurred_at || b.published_at }, 'date'));
  return {
    window, total: records.length, academic_count: records.filter(academic).length,
    industry_count: records.filter(item => !academic(item)).length,
    source_count: new Set(records.map(item => item._source_id || item.source_id || item.registry_key || item.source_name).filter(Boolean)).size,
    latest_collected_at: records[0]?.fetched_at ?? null, event_count: events.length,
    topics: TOPICS.map(item => ({ ...item, count: records.filter(record => Array.isArray(record.classification?.topic_ids) && record.classification.topic_ids.includes(item.id)).length })),
    items: records.slice(0, 30).map(publicRecord), events: events.slice(0, 10).map(item => ({ ...publicEvent(item), display_date: item.occurred_at || item.published_at })),
    record_limit: 30, event_limit: 10,
  };
}

export function rescueSitemapEntries(store, kind) {
  if (kind === 'records') return resources(store).filter(focused).sort(idOrder).map(item => ({ id: item.id }));
  if (kind === 'events') return [...rows(store, 'event')].sort(idOrder).map(item => ({ id: item.id }));
  if (kind === 'companies') return rows(store, 'company').filter(item => item.include_in_company_wall === true && item.status === 'active')
    .map(item => ({ slug: item.slug })).sort((a, b) => String(a.slug).localeCompare(String(b.slug), 'en'));
  if (kind === 'digests') return rows(store, 'digest').filter(item => Array.isArray(item.record_ids) && item.record_ids.some(id => focused(store.get('record', id) || {})))
    .map(item => ({ digest_date: day(item.digest_date) })).sort((a, b) => a.digest_date.localeCompare(b.digest_date));
  return [];
}
