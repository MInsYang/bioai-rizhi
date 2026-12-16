import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { apiRead, FUNDING_TITLE_PATTERN, FUNDING_NOISE_PATTERN } from './api.js';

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
});
test('funding date errors are rejected before querying', async () => {
  const sql = capture();
  await assert.rejects(apiRead('/api/records', { industry_event: 'funding', start: '2026-02-30' }, sql), { status: 422 });
  await assert.rejects(apiRead('/api/records', { industry_event: 'funding', start: '2026-12-16', end: '2026-12-01' }, sql), { status: 422 });
  assert.equal(sql.calls.length, 0);
});
