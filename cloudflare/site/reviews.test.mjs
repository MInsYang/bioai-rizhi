import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile,readdir} from 'node:fs/promises';
import {createWorker} from './index.js';
import {REVIEW_CRON,runReview,readReviews,assess,usage} from './reviews.js';
import {getDigest} from './publication.js';
import {snapshotSQL} from './review-snapshot.js';

const noon=Date.parse('2026-12-25T04:40:00Z');
const at=Date.parse('2026-12-25T01:35:00Z');
const configuration=()=>({INGEST_QUEUE_ID:'selected',INGEST_QUEUE:{async metrics(){return {backlogCount:0};}},
  ANALYTICS_SQL:{async query({query,params}){
    assert.match(query,/SUM\(numBillableOperations\)/);
    assert.match(query,/timestamp < \$end/);
    assert.ok(!query.includes('accountTag'));
    return {rows:3,data:[{queueId:'selected',num:12},{queueId:'other',num:20},
      {queueId:'selected',num:params.start.startsWith('2026-12-24')?80:5}]};
  }}});
const snapshot=()=>({dispatch:{status:'succeeded',last_cron:'2026-12-25T01:07:00Z',jobs:12,
  completed:12,dead:0,pending:0,failed_24h:0},digest:{raw:5,unique:5,index_only:5,with_text:0,eligible:0},
  sources:{total:3,alerts:0,items:[]},estimate:{estimated_yesterday:108,estimated_today:36}});
function fake(){
  const calls=[];
  let saved;
  return {calls,async query(q,p){
    calls.push(q);
    if(q===snapshotSQL)return [snapshot()];
    if(q.startsWith('SELECT * FROM daily_digests'))return [{record_ids:[],total_records:0,generated_at:'2026-12-25T00:00:02Z'}];
    if(q.includes('FROM public_records'))return [];
    if(q.startsWith('INSERT INTO daily_cloud_reviews')){saved=JSON.parse(p[4]);return [{report:saved}];}
    if(q.startsWith('SELECT report FROM daily_cloud_reviews'))return saved?[{report:saved}]:[];
    throw new Error('Unexpected SQL');
  }};
}
test('09:35 Cron does not use queue delivery, analytics scope and dates are independent',async()=>{
  const sql=fake(),tasks=[];
  assert.equal(REVIEW_CRON,'35 1 * * *');
  await createWorker(()=>sql).scheduled({cron:REVIEW_CRON,scheduledTime:at},configuration(),{waitUntil(p){tasks.push(p);}});
  assert.equal(tasks.length,1);
  const r=await tasks[0];
  assert.equal(r.day,'2026-12-25');assert.equal(r.mode,'cron');assert.equal(r.status,'warning');
  assert.equal(r.queue.account_yesterday,112);assert.equal(r.queue.queue_yesterday,92);
  assert.equal(r.queue.account_today,37);assert.equal(r.queue.queue_today,17);
  assert.equal(r.queue.backlog,0);assert.equal(r.queue.oldest_seconds,0);
  assert.match(r.issues.join(' '),/标题/);
  assert.equal((await runReview(sql,configuration(),'catchup',noon)).mode,'cron');
  assert.equal(sql.calls.filter(q=>q===snapshotSQL).length,1);
  assert.equal((await readReviews(sql,at-1)).expected_day,'2026-12-24');
  assert.equal((await readReviews(sql,at)).expected_day,'2026-12-25');
  assert.equal((await readReviews(sql,Date.parse('2026-12-25T17:00:00Z'))).expected_day,'2026-12-25');
});
test('10:07 and 11:07 retry a missing review once, even with the queue unavailable',async()=>{
  const sql=fake(),reviewQuery=sql.query.bind(sql),env=configuration();
  let failures=0,digests=0;
  sql.query=async(q,p)=>{
    if(q.includes('ingestion_dispatch_hourly'))return [{job_id:'job'}];
    if(q.includes('generate_daily_digest')){digests++;return [];}
    if(q.includes('propose_industry_candidates'))return [];
    if(q.includes("UPDATE scheduler_runs SET status='failed'")){failures++;return [];}
    return reviewQuery(q,p);
  };
  env.INGEST_QUEUE.send=async()=>{throw Error('queue unavailable')};
  const worker=createWorker(()=>sql);
  for(const hour of ['02','03']){
    const tasks=[];
    await worker.scheduled({cron:'7 * * * *',scheduledTime:Date.parse('2026-12-25T'+hour+':07:00Z')},
      env,{waitUntil(p){tasks.push(p);}});
    const results=await Promise.allSettled(tasks);
    assert.equal(results.filter(r=>r.status==='rejected').length,1);
    assert.equal(results.find(r=>r.status==='rejected').reason.message,'queue unavailable');
    assert.ok(results.some(r=>r.value?.mode==='catchup'));
  }
  assert.equal(sql.calls.filter(q=>q===snapshotSQL).length,1);
  assert.equal(digests,2);assert.equal(failures,2);
});
test('unknown measurements remain distinct from zero and database estimates',async()=>{
  const env=configuration();
  env.INGEST_QUEUE.metrics=async()=>{throw Error('unavailable')};
  for(const data of [[],[{queueId:'selected',num:null}],[{queueId:'selected',num:-1}],Array(1000).fill({queueId:'selected',num:33})]){
    env.ANALYTICS_SQL.query=async()=>({data,rows:data.length});
    const u=await usage(env,at,noon);assert.equal(u.account,null);assert.equal(u.queue,null);
  }
  const report=await runReview(fake(),env,'manual',noon);
  assert.equal(report.queue.backlog,null);assert.equal(report.queue.account_today,null);
  assert.equal(report.queue.estimated_today,36);assert.match(report.issues.join(''),/读数/);
  env.ANALYTICS_SQL.query=async()=>({data:[{queueId:'selected',num:0}],rows:1});
  assert.deepEqual(await usage(env,at,noon),{account:0,queue:0});
});
test('quota and stale scheduler remain visible even if late jobs completed',()=>{
  const data=snapshot();
  Object.assign(data.dispatch,{status:'failed',quota_hit:true});
  data.queue={account_yesterday:10407,limit:10000};
  const r=assess(data,noon);
  assert.equal(r.status,'error');assert.match(r.issues.join(''),/已全部完成/);
  assert.match(r.issues.join(''),/未找到当天/);
  assert.match(r.issues.join(''),/最近 3 小时/);
});
test('anonymous callers cannot read or start checks, including alternate methods',async()=>{
  const worker=createWorker(()=>{throw Error('no anonymous queries')});
  for(const path of ['/api/admin/reviews','/internal/review']){
    for(const method of ['GET','POST']){
      const r=await worker.fetch(new Request('https://example.org'+path,{method}),{ADMIN_TOKEN:'a'.repeat(42)},{});
      assert.equal(r.status,401);assert.equal(r.headers.get('cache-control'),'no-store');
    }
  }
});

const url=process.env.API_TEST_DATABASE_URL;
test('real PostgreSQL snapshots keep empty digests immutable, filter local jobs, and store one row a day',
  {skip:!url||!['127.0.0.1','localhost'].includes(new URL(url).hostname)},async()=>{
    const {Client}=await import('pg');
    const c=new Client({connectionString:url});
    await c.connect();
    try{
      // Dedicated database, so hard-coded migration search paths remain intact.
      const db='cloud_review_'+crypto.randomUUID().replaceAll('-','');
      await c.query('CREATE DATABASE '+db);
      const target=new URL(url);target.pathname='/'+db;
      const local=new Client({connectionString:target.href});
      try{
        await local.connect();
        const migrations=new URL('../../backend/migrations/',import.meta.url);
        for(const name of (await readdir(migrations)).filter(n=>n.endsWith('.sql')).sort())
          await local.query(await readFile(new URL(name,migrations),'utf8'));
        const dbsql={query:async(q,p)=>(await local.query(q,p)).rows};
        await local.query(`INSERT INTO polling_profiles VALUES ('P0',1);
         INSERT INTO sources(id,name,source_type,url,poll_profile,enabled,verified,verification_status,adapter,config)
           VALUES(gen_random_uuid(),'Demo','newsroom','https://example.org','P0',true,true,'verified','public_index','{"cloud_runtime_enabled":true}'),
             (gen_random_uuid(),'Offline','newsroom','https://example.org/offline','P0',true,false,'pending','discover','{}');
         INSERT INTO ingestion_jobs(id,source_id,window_start,status,finished_at)
           SELECT gen_random_uuid(),id,'2026-12-24 23:00Z','succeeded','2026-12-25 00:13Z' FROM sources WHERE name='Demo';
         INSERT INTO ingestion_jobs(id,source_id,window_start,status)
           SELECT gen_random_uuid(),id,'2026-11-01 03:00Z','queued' FROM sources WHERE name='Offline';
         INSERT INTO scheduler_runs(scheduled_at,trigger_kind,status,error,started_at)
           VALUES('2026-12-24 23:00Z','cron','failed','daily write operations limit','2026-12-24 23:07Z');
         INSERT INTO raw_items(id,source_id,fetched_at,canonical_url,title,content_hash,raw_payload)
           SELECT gen_random_uuid(),id,dt::timestamptz,'https://example.org/'||dt,'Demo',repeat('a',62)||idx,'{"content_level":"index_metadata"}'
           FROM sources CROSS JOIN (VALUES ('2026-12-24 00:00Z','01'),('2026-12-24 23:59Z','02'),('2026-12-25 00:00Z','03')) f(dt,idx)
           WHERE name='Demo';
         INSERT INTO raw_items(id,source_id,fetched_at,published_at,canonical_url,title,content_text,content_hash,raw_payload)
           SELECT gen_random_uuid(),id,dt::timestamptz,pub::timestamptz,'https://example.org/text/'||idx,'Test '||idx,'Text '||idx,repeat('b',62)||idx,meta::jsonb
           FROM sources CROSS JOIN (VALUES
             ('2026-12-21 19:00Z','2026-12-21 13:00Z','01','{"classification":{"topic_ids":["organoids"]}}'),
             ('2026-12-25 00:10Z','2026-12-30 00:00Z','02','{"academic":{"journal":"Nature"},"classification":{"topic_ids":["organoids"],"ai_related":true}}'),
             ('2026-12-25 00:20Z','2026-12-21 19:00Z','03','{"academic":{"journal":"Unknown"},"classification":{"topic_ids":["organoids"],"ai_related":true}}')
           ) f(dt,pub,idx,meta) WHERE name='Demo';
         SELECT generate_daily_digest('2026-12-25T00:00:00Z')`);
        const d=await getDigest(dbsql,'2026-12-25');
        assert.equal(d.total_records,0);
        assert.deepEqual(d.window_summary,{total:2,with_text:0,index_only:2});
        const result=await runReview(dbsql,configuration(),'cron',at);
        assert.equal(result.content.industry.added,0);
        assert.equal(Date.parse(result.content.industry.latest_publication),Date.parse('2026-12-21T13:00:00Z'));
        assert.equal(result.content.academic.added,0);
        assert.equal(Date.parse(result.content.academic.last_fetched),Date.parse('2026-12-25T00:10:00Z'));
        assert.equal(result.content.academic.latest_publication,null);
        assert.match(result.issues.join(' '),/行业原文近 72 小时/);
        assert.equal(result.digest.raw,2);assert.equal(result.digest.unique,2);assert.equal(result.digest.index_only,2);
        assert.equal(result.digest.eligible,0);assert.equal(result.dispatch.completed,1);
        assert.equal(result.dispatch.quota_hit,true);assert.equal(result.dispatch.ready,0);
        assert.equal((await runReview(dbsql,configuration(),'manual',noon)).mode,'cron');
        assert.equal((await readReviews(dbsql,at)).items.length,1);
        assert.equal((await getDigest(dbsql,'2026-12-25')).original_selection_count,0);
      } finally {await local.end();await c.query('DROP DATABASE '+db+' WITH (FORCE)');}
    } finally {await c.end();}
});
