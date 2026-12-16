-- Single rollout only. Preserve each failure, source attribution and job history.
-- Never interrupt a running lease or pause a source that already succeeded.
WITH waiting AS (
 SELECT j.id FROM ingestion_jobs j JOIN sources s ON s.id=j.source_id
 WHERE s.registry_key=ANY(%s) AND s.verified AND s.enabled AND s.last_success_at IS NULL
 AND s.config->>'query_version' IN ('industry-extended-rss-2026-12-v1','section-index-2026-12-v1','github-public-releases-v1')
 AND j.status='retry' AND j.attempts>=3 AND j.lease_token IS NULL AND s.last_error=j.last_error
 FOR UPDATE OF j
), stopped AS (
 UPDATE ingestion_jobs j SET status='dead',finished_at=now() FROM waiting w WHERE w.id=j.id AND j.status='retry'
 RETURNING j.source_id,j.id
), eligible AS (
 SELECT s.id,s.next_poll_at,s.registry_key,s.last_error,s.config->>'integration_status' prior
 FROM sources s WHERE s.registry_key=ANY(%s) AND s.verified AND s.enabled AND s.last_success_at IS NULL
 AND s.config->>'query_version' IN ('industry-extended-rss-2026-12-v1','section-index-2026-12-v1','github-public-releases-v1')
 AND s.config->>'cloud_runtime_enabled'='true' AND s.last_error IS NOT NULL
 AND (s.id IN (SELECT source_id FROM stopped) OR EXISTS (
 SELECT 1 FROM ingestion_jobs j WHERE j.source_id=s.id AND j.status='dead' AND j.last_error=s.last_error))
 AND NOT EXISTS (SELECT 1 FROM ingestion_jobs j WHERE j.source_id=s.id AND j.status IN ('running','queued'))
 FOR UPDATE OF s
), changed AS (
 UPDATE sources s SET enabled=false,next_poll_at=NULL,
 config=s.config||jsonb_build_object('cloud_runtime_enabled',false,'integration_status','needs_review')
 FROM eligible e WHERE s.id=e.id RETURNING s.id,e.next_poll_at,e.registry_key,e.last_error,e.prior
)
INSERT INTO audit_log(actor,action,entity_type,entity_id,before_value,after_value)
 SELECT 'operator:directory-monitors-2026-12','pause_failed_directory_source','source',id,
 jsonb_build_object('enabled',true,'next_poll_at',next_poll_at,'cloud_runtime_enabled',true,'integration_status',prior),
 jsonb_build_object('enabled',false,'cloud_runtime_enabled',false,'registry_key',registry_key,'last_error',last_error,
 'integration_status','needs_review','job_id',(SELECT id FROM stopped WHERE source_id=changed.id)) FROM changed;
