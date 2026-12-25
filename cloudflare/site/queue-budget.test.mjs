import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile, readdir} from 'node:fs/promises';
import {userInfo} from 'node:os';

const migrations = new URL('../../backend/migrations/', import.meta.url);
const migrationName = '019_queue_budget.sql';
const targets = [
  ['crossref', 'crossref', 'https://api.crossref.org/', 'focus-2026-10-v2-298f305c9095'],
  ['recursion-official-newsroom', 'official_html', 'https://ir.recursion.com/news-events/press-releases', 'industry-2026-10-v2'],
  ['isomorphic-labs-official-announcements', 'official_html', 'https://www.isomorphiclabs.com/announcements', 'industry-2026-10-v2'],
  ['owkin-official-newsroom', 'official_html', 'https://www.owkin.com/news', 'industry-2026-10-v2'],
  ['vitaura-official-newsroom', 'official_html', 'https://www.vitaura.cn/news.html', 'vitaura-newsroom-2026-12-v1'],
];

test('queue budget migration changes source schedules without replacing queue or publication RPCs', async () => {
  const sql = await readFile(new URL(migrationName, migrations), 'utf8');
  assert.doesNotMatch(sql, /CREATE\s+(?:OR REPLACE\s+)?(?:FUNCTION|VIEW)|\b(?:DELETE FROM|TRUNCATE|DROP)\b/i);
  assert.doesNotMatch(sql, /UPDATE\s+(?:ingestion_jobs|raw_items|events|daily_digests|polling_profiles)\b/i);
  assert.match(sql, /INSERT INTO audit_log/);
  assert.match(sql, /s\.enabled AND s\.verified/);
  assert.match(sql, /s\.poll_profile='P0'/);
});

test('queue budget behavior in an explicitly selected disposable Unix-socket PostgreSQL',
  {skip: process.env.BIOAI_TEST_QUEUE_BUDGET_SQL !== '1'}, async t => {
    // Do not read .env, runtime secrets, production URLs, or an existing database.
    assert.match(process.env.PGHOST || '', /^\/tmp\/bioai-queue-budget-[A-Za-z0-9_-]+$/);
    assert.equal(process.env.PGDATABASE, 'queue_budget_test');
    assert.match(process.env.PGPORT || '', /^\d{4,5}$/);
    const {default: pg} = await import('pg');
    const client = new pg.Client({host: process.env.PGHOST, port: Number(process.env.PGPORT),
      database: process.env.PGDATABASE, user: process.env.PGUSER || userInfo().username,
      password: '', ssl: false, connectionTimeoutMillis: 5000,
      application_name: 'bioai-queue-budget-fixture'});
    let checks = 0;
    const eq = (actual, expected, label) => {assert.deepEqual(actual, expected, label); checks++;};
    await client.connect();
    try {
      await client.query('BEGIN');
      const previous = (await readdir(migrations)).filter(x => x.endsWith('.sql') && x < migrationName).sort();
      eq(previous.length, 18, 'full previous migration chain');
      for (const name of previous) await client.query(await readFile(new URL(name, migrations), 'utf8'));
      const migration = await readFile(new URL(migrationName, migrations), 'utf8');
      await client.query('SAVEPOINT clean_schema');
      await client.query(migration);
      eq((await client.query("SELECT ttl_hours FROM polling_profiles WHERE id='P0_3H'")).rows[0].ttl_hours, 3, 'works before first seed');
      eq((await client.query('SELECT count(*)::int n FROM sources')).rows[0].n, 0, 'empty installation stays empty');
      await client.query('ROLLBACK TO SAVEPOINT clean_schema');
      await client.query("INSERT INTO polling_profiles VALUES ('P0',1),('P1',6),('P2',24)");

      for (const [key, adapter, url, version] of targets) {
        await client.query(`INSERT INTO sources(id,registry_key,name,source_type,url,poll_profile,
          enabled,verified,verification_status,adapter,last_success_at,next_poll_at,config)
          VALUES(gen_random_uuid(),$1,$1,'newsroom',$2,'P0',true,true,'verified',$3,
          date_trunc('hour',now()),date_trunc('hour',now())+interval '1 hour',
          jsonb_build_object('query_version',$4::text,'cloud_runtime_enabled',true,'request_interval_seconds',10))`,
          [key, url, adapter, version]);
      }
      for (const [key, adapter] of [['pubmed-eutils','pubmed'], ['europe-pmc','europepmc'], ['ordinary-company-news','official_html'], ['ordinary-rss','rss']]) {
        await client.query(`INSERT INTO sources(id,registry_key,name,source_type,url,poll_profile,
          enabled,verified,verification_status,adapter,next_poll_at,config)
          VALUES(gen_random_uuid(),$1,$1,'newsroom','https://example.org/'||$1,'P0',true,true,'verified',$2,
          now()-interval '1 hour','{"cloud_runtime_enabled":true,"query_version":"fixture"}')`, [key, adapter]);
      }
      const before = (await client.query('SELECT registry_key,to_jsonb(s) value FROM sources s ORDER BY registry_key')).rows;
      const rpcBefore = (await client.query(`SELECT proname,pg_get_functiondef(p.oid) body FROM pg_proc p
        WHERE proname IN ('ingestion_claim','ingestion_finish','ingestion_dispatch_hourly','ingestion_fail')
        AND pronamespace='public'::regnamespace ORDER BY proname`)).rows;
      await client.query('SAVEPOINT baseline');

      // Every eligible source moves, TTLs come from the same profile finish() reads.
      await client.query(migration);
      const changed = (await client.query(`SELECT registry_key,p.ttl_hours,
        next_poll_at=date_trunc('hour',last_success_at)+interval '3 hours' next_correct
        FROM sources s JOIN polling_profiles p ON p.id=s.poll_profile
        WHERE s.poll_profile='P0_3H' ORDER BY registry_key`)).rows;
      eq(changed.length, 5, 'only five reviewed expensive sweeps');
      for (const row of changed) {eq(row.ttl_hours, 3, row.registry_key+' public TTL'); eq(row.next_correct, true, row.registry_key+' first new due time');}
      eq((await client.query("SELECT count(*)::int n FROM audit_log WHERE actor='migration:019_queue_budget'")).rows[0].n, 5, 'one rollback record per source');
      const after = (await client.query('SELECT registry_key,to_jsonb(s) value FROM sources s ORDER BY registry_key')).rows;
      for (const row of after) {
        const original = before.find(x => x.registry_key === row.registry_key).value;
        if (targets.some(x => x[0] === row.registry_key)) {
          eq({...row.value,poll_profile:original.poll_profile,next_poll_at:original.next_poll_at}, original, row.registry_key+' other fields unchanged');
        } else eq(row.value, original, row.registry_key+' hourly schedule preserved');
      }
      await client.query(migration);
      eq((await client.query("SELECT count(*)::int n FROM audit_log WHERE actor='migration:019_queue_budget'")).rows[0].n, 5, 'reapplying does not duplicate audits');
      await client.query("UPDATE sources SET poll_profile='P0' WHERE registry_key='owkin-official-newsroom'");
      await client.query(migration);
      eq((await client.query("SELECT poll_profile FROM sources WHERE registry_key='owkin-official-newsroom'")).rows[0].poll_profile, 'P0', 'reapplying preserves an explicit later operator rollback');
      await client.query("UPDATE sources SET poll_profile='P0_3H' WHERE registry_key='owkin-official-newsroom'");
      eq((await client.query("SELECT ttl_hours FROM polling_profiles WHERE id='P0'")).rows[0].ttl_hours, 1, 'global hourly profile preserved');
      eq((await client.query(`SELECT proname,pg_get_functiondef(p.oid) body FROM pg_proc p
        WHERE proname IN ('ingestion_claim','ingestion_finish','ingestion_dispatch_hourly','ingestion_fail')
        AND pronamespace='public'::regnamespace ORDER BY proname`)).rows, rpcBefore, 'lease and scheduling implementations unchanged');

      // The actual RPC schedules an existing active job from its new profile.
      await client.query(`INSERT INTO ingestion_jobs(id,source_id,window_start,status,attempts,lease_token,lease_expires_at)
        SELECT gen_random_uuid(),id,date_trunc('hour',now()),'running',1,gen_random_uuid(),now()+interval '2 minutes'
        FROM sources WHERE registry_key='crossref'`);
      const activeJob = (await client.query("SELECT * FROM ingestion_jobs WHERE source_id=(SELECT id FROM sources WHERE registry_key='crossref')")).rows[0];
      await client.query(migration);
      eq((await client.query('SELECT * FROM ingestion_jobs WHERE id=$1',[activeJob.id])).rows[0], activeJob, 'active job/checkpoint/lease preserved');
      const finish = (await client.query("SELECT ingestion_finish($1,$2,'[]'::jsonb,'{\"query_version\":\"focus-2026-10-v2-298f305c9095\"}'::jsonb,'{\"http_status\":200}'::jsonb) value",[activeJob.id,activeJob.lease_token])).rows[0].value;
      eq(finish.status, 'succeeded', 'existing consumer completes normally');
      eq((await client.query("SELECT next_poll_at=date_trunc('hour',now())+interval '3 hours' valid FROM sources WHERE registry_key='crossref'")).rows[0].valid, true, 'finish dynamically reads three-hour profile');
      const dispatched = (await client.query("SELECT * FROM ingestion_dispatch_hourly(now(),'manual')")).rows;
      eq(dispatched.some(x => x.source_id === activeJob.source_id), false, 'not dispatched again before three-hour TTL');
      await client.query('ROLLBACK TO SAVEPOINT baseline');

      // Operator decisions and identity/query changes are skipped independently.
      const variations = [
        ["enabled=false", 'disabled'],
        ["verified=false,verification_status='pending'", 'unverified'],
        ["config=jsonb_set(config,'{cloud_runtime_enabled}','false')", 'cloud paused'],
        ["poll_profile='P1'", 'manually rescheduled'],
        ["next_poll_at=NULL", 'indefinitely deferred'],
        ["url='https://example.org/operator-moved'", 'changed official URL'],
        ["config=jsonb_set(config,'{query_version}','\"operator-version\"')", 'changed parser query'],
      ];
      for (const [set, label] of variations) {
        await client.query('SAVEPOINT operator_change');
        await client.query("UPDATE sources SET "+set+" WHERE registry_key='crossref'");
        const original = (await client.query("SELECT to_jsonb(s) value FROM sources s WHERE registry_key='crossref'")).rows[0].value;
        await client.query(migration);
        eq((await client.query("SELECT to_jsonb(s) value FROM sources s WHERE registry_key='crossref'")).rows[0].value, original, label+' preserved');
        eq((await client.query("SELECT count(*)::int n FROM audit_log WHERE actor='migration:019_queue_budget'")).rows[0].n, 4, label+' does not block the other targets');
        await client.query('ROLLBACK TO SAVEPOINT operator_change');
      }
      await client.query("UPDATE sources SET next_poll_at=now()+interval '2 days' WHERE registry_key='crossref'");
      const deferred = (await client.query("SELECT next_poll_at FROM sources WHERE registry_key='crossref'")).rows[0].next_poll_at;
      await client.query(migration);
      eq((await client.query("SELECT next_poll_at FROM sources WHERE registry_key='crossref'")).rows[0].next_poll_at, deferred, 'later manual deferral preserved');
      await client.query('ROLLBACK TO SAVEPOINT baseline');
      await client.query("UPDATE sources SET last_success_at=NULL,next_poll_at=now()-interval '1 day' WHERE registry_key='crossref'");
      await client.query(migration);
      eq((await client.query("SELECT next_poll_at<now() valid FROM sources WHERE registry_key='crossref'")).rows[0].valid, true, 'first-ever poll remains due');
      await client.query('ROLLBACK TO SAVEPOINT baseline');
      await client.query("INSERT INTO polling_profiles VALUES('P0_3H',12)");
      await client.query('SAVEPOINT conflicting_profile');
      await assert.rejects(client.query(migration), /different operator-defined interval/); checks++;
      await client.query('ROLLBACK TO SAVEPOINT conflicting_profile');
      eq((await client.query("SELECT count(*)::int n FROM sources WHERE poll_profile='P0_3H'")).rows[0].n, 0, 'profile collision leaves all schedules intact');
      t.diagnostic(`${checks} PostgreSQL behavior assertions passed; all fixture changes rolled back`);
    } finally {
      try {await client.query('ROLLBACK');} finally {await client.end();}
    }
  });
