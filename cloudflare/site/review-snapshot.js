import {academicSQL, publicationRecordGate} from './publication.js';

// Reserve the first four parameters for the probe, then reuse the public site's
// exact scope, content and selected-journal rules for both desks.
const args = [null, null, null, null];
const visible = publicationRecordGate(args);
export const publicationArgs = args.slice(4);

// The 07:07 acquisition belongs to the UTC 23:00 job slot. The 08:00 digest
// selects the half-open UTC day ending one hour after the start of that slot.
// Re-evaluate the selection gates from 017, never rewrite frozen record_ids.
export const snapshotSQL = `WITH bounds AS (
  SELECT $1::date AS day, $1::date::timestamp AT TIME ZONE 'UTC' AS cutoff,
         $2::timestamptz AS checked
), slot AS (
  SELECT cutoff-interval '1 hour' AS window_start FROM bounds
), runs AS (
  SELECT r.* FROM scheduler_runs r, bounds b WHERE r.trigger_kind='cron'
    AND r.started_at>b.checked-interval '24 hours' AND r.started_at<=b.checked
), morning AS (
  SELECT status,dispatched_count,COALESCE(strpos(error,'daily write operations limit')>0,false) AS quota_hit
  FROM scheduler_runs,slot WHERE trigger_kind='cron' AND scheduled_at=slot.window_start
), jobs AS (
  SELECT count(*) AS jobs,count(*) FILTER (WHERE status='succeeded') AS completed,
    count(*) FILTER (WHERE status IN ('queued','running','retry')) AS pending,
    count(*) FILTER (WHERE status='dead') AS dead, max(finished_at) AS last_finish
  FROM ingestion_jobs j JOIN slot USING(window_start)
), active AS (
  SELECT s.*,s.adapter='youtube_websub' AS push
  FROM sources s WHERE s.enabled AND s.verified AND
    (s.config->>'cloud_runtime_enabled'='true' OR
     (s.adapter='youtube_websub' AND (s.created_at<now()-interval '24 hours' OR s.config ? 'lease_until')))
), pending AS (
  SELECT count(*) FILTER (WHERE j.status IN ('queued','retry') AND j.available_at<=now()) AS ready,
    count(*) FILTER (WHERE j.status='running' AND j.lease_expires_at<now()) AS expired
  FROM ingestion_jobs j JOIN active a ON j.source_id=a.id
  WHERE j.status IN ('queued','retry','running') AND NOT a.push AND a.adapter NOT IN ('unsupported','discover')
), health AS (
  SELECT id,registry_key,name,last_success_at,consecutive_failures AS failures,
    CASE WHEN push THEN COALESCE((config->>'lease_until')::timestamptz<=now(),true)
      ELSE last_success_at IS NULL OR last_success_at<now()-interval '48 hours'
        OR next_poll_at IS NULL OR next_poll_at<now()-interval '2 hours' END AS stale,
    (config->'last_collection'->>'matched_total')::int AS matched, true AS enabled,
    registry_key=ANY($3::text[]) OR adapter IN ('pubmed','europepmc','crossref') AS tracked
  FROM active
), details AS (
  SELECT name,last_success_at,failures,stale,matched,enabled FROM health WHERE tracked OR failures>0 OR stale
  UNION ALL SELECT name,last_success_at,consecutive_failures,false,NULL,false FROM sources
    WHERE registry_key=ANY($3::text[]) AND (NOT enabled OR NOT verified)
), windowed AS (
  SELECT r.raw_payload AS p,COALESCE(r.raw_payload->>'content_level'='index_metadata',false) AS directory,
    btrim(COALESCE(r.content_text,''))<>'' AS has_text
  FROM public_resources r, bounds b
  WHERE r.fetched_at>=b.cutoff-interval '24 hours' AND r.fetched_at<b.cutoff
), funnel AS (
  SELECT count(*) AS "unique",count(*) FILTER(WHERE directory) AS index_only,
    count(*) FILTER(WHERE NOT directory AND has_text) AS with_text,
    count(*) FILTER(WHERE NOT directory AND has_text
      AND p->'classification'->>'in_scope' IS DISTINCT FROM 'false'
      AND p->'industry_classification'->>'relevant' IS DISTINCT FROM 'false'
      AND jsonb_array_length(COALESCE(p->'classification'->'topic_ids','[]'))>0
      AND (p->'academic' IS NULL OR (p->'academic'->'journal_selection'->>'tier'='selected'
        AND p->'classification'->>'ai_related'='true'))) AS eligible
  FROM windowed
), published AS (
  SELECT CASE WHEN ${academicSQL('r')} THEN 'academic' ELSE 'industry' END AS desk,
    r.fetched_at,r.published_at
  FROM public_resources r CROSS JOIN bounds b
  WHERE r.fetched_at<=b.checked AND ${visible}
), desks AS (
  SELECT d.desk,max(p.fetched_at) AS last_fetched,
    max(p.published_at) FILTER(WHERE p.published_at<=b.checked) AS latest_publication,
    count(*) FILTER(WHERE p.fetched_at>=b.cutoff-interval '24 hours' AND p.fetched_at<b.cutoff) AS added
  FROM (VALUES ('academic'),('industry')) AS d(desk)
    CROSS JOIN bounds b LEFT JOIN published p ON d.desk=p.desk
  GROUP BY d.desk
), workload AS (
  -- Fallback only: one read per attempt, one write and delete per acknowledged
  -- page. It cannot see all duplicate deliveries, host-gate deferrals or other queues.
  SELECT sum(1+CASE WHEN result IN ('success','not_modified','checkpoint','dead','source_revoked') THEN 2 ELSE 0 END)
      FILTER(WHERE started_at<cutoff) AS previous,
    sum(1+CASE WHEN result IN ('success','not_modified','checkpoint','dead','source_revoked') THEN 2 ELSE 0 END)
      FILTER(WHERE started_at>=cutoff) AS current_day,
    count(*) FILTER(WHERE result='retry' AND started_at<cutoff) AS retries,
    count(*) FILTER(WHERE result='dead' AND started_at<cutoff) AS terminal
  FROM ingestion_attempts a,bounds b WHERE a.started_at>=b.cutoff-interval '24 hours' AND a.started_at<b.checked
)
SELECT to_jsonb(jobs.*)||to_jsonb(pending.*)||jsonb_build_object(
    'status',coalesce(morning.status,'missing'),'sent',morning.dispatched_count,
    'quota_hit',coalesce(morning.quota_hit,false),'failed_24h',(SELECT count(*) FROM runs WHERE status='failed'),
    'last_cron',(SELECT max(finished_at) FROM runs WHERE status='succeeded'),
    'retries',workload.retries,'terminal',workload.terminal) AS dispatch,
  to_jsonb(funnel)||jsonb_build_object('raw',(SELECT count(*) FROM raw_items r
    WHERE r.fetched_at>=b.cutoff-interval '24 hours' AND r.fetched_at<b.cutoff)) AS digest,
  (SELECT jsonb_object_agg(desk,to_jsonb(x)-'desk') FROM desks x) AS content,
  jsonb_build_object('total',(SELECT count(*) FROM health),
    'alerts',(SELECT count(*) FROM health WHERE failures>0 OR stale),
    'missing',(SELECT count(*) FROM unnest($4::text[]) e(key) WHERE NOT EXISTS(SELECT 1 FROM health h WHERE h.registry_key=e.key)),
    'items',COALESCE((SELECT jsonb_agg(to_jsonb(x) ORDER BY x.enabled DESC,x.stale DESC,x.failures DESC,x.name)
        FROM details x),'[]'::jsonb)) AS sources,
  jsonb_build_object('estimated_yesterday',workload.previous,'estimated_today',workload.current_day) AS estimate
FROM bounds b CROSS JOIN jobs CROSS JOIN pending CROSS JOIN funnel CROSS JOIN workload LEFT JOIN morning ON true`;
