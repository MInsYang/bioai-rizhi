-- Run once after the first successful section sweep, in the operator's transaction.
-- Spread the next six-hour polls over six slots. ingestion_finish keeps that phase.
WITH candidates AS (
 SELECT s.id,s.next_poll_at AS prior,s.last_success_at
 FROM sources s WHERE enabled AND verified AND poll_profile='P1' AND adapter='official_html'
 AND config->>'cloud_runtime_enabled'='true' AND config->>'query_version'='section-index-2026-12-v1'
 AND config->>'collection_mode'='index_metadata' AND NOT config ? 'first_poll_slot'
 AND s.last_success_at IS NOT NULL AND NOT EXISTS (
   SELECT 1 FROM ingestion_jobs j WHERE j.source_id=s.id AND j.status IN ('queued','running','retry'))
 FOR UPDATE OF s
), phase AS (
 SELECT id, prior, (1+(row_number() over (ORDER BY id)-1)%6)::int slot FROM candidates
), changed AS (
 UPDATE sources s SET next_poll_at=date_trunc('hour',now())+make_interval(hours=>p.slot),
 config=s.config||jsonb_build_object('first_poll_slot',p.slot) FROM phase p WHERE p.id=s.id
 RETURNING s.id,p.prior,p.slot,s.next_poll_at
)
INSERT INTO audit_log(actor,action,entity_type,entity_id,before_value,after_value)
 SELECT 'operator:directory-monitors-2026-12','stagger_first_poll','source',id,
 jsonb_build_object('next_poll_at',prior),jsonb_build_object('next_poll_at',next_poll_at,'first_poll_slot',slot)
 FROM changed;
