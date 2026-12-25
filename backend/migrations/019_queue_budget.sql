-- Five reviewed multi-page sources consume ~54 queue messages per hourly sweep.
-- Retain hourly PubMed, Europe PMC, RSS and one-page company news. Move only
-- these expensive complete sweeps to three hours; never change publication,
-- verification, enabled/cloud flags, host request intervals or an active job.
-- polling_profiles is the existing authority for both finish() and public TTLs.
DO $queue_budget$
DECLARE
 source_row sources;
 next_due timestamptz;
BEGIN
 INSERT INTO polling_profiles(id,ttl_hours) VALUES('P0_3H',3)
 ON CONFLICT(id) DO NOTHING;
 IF (SELECT ttl_hours FROM polling_profiles WHERE id='P0_3H')<>3 THEN
  RAISE EXCEPTION 'P0_3H already has a different operator-defined interval';
 END IF;

 FOR source_row IN
  SELECT s.* FROM sources s JOIN (VALUES
   ('crossref','crossref','https://api.crossref.org/','focus-2026-10-v2-298f305c9095'),
   ('recursion-official-newsroom','official_html','https://ir.recursion.com/news-events/press-releases','industry-2026-10-v2'),
   ('isomorphic-labs-official-announcements','official_html','https://www.isomorphiclabs.com/announcements','industry-2026-10-v2'),
   ('owkin-official-newsroom','official_html','https://www.owkin.com/news','industry-2026-10-v2'),
   ('vitaura-official-newsroom','official_html','https://www.vitaura.cn/news.html','vitaura-newsroom-2026-12-v1')
  ) reviewed(registry_key,adapter,url,query_version)
   ON s.registry_key=reviewed.registry_key AND s.adapter=reviewed.adapter
    AND s.url=reviewed.url AND s.config->>'query_version'=reviewed.query_version
  WHERE s.enabled AND s.verified AND s.config->>'cloud_runtime_enabled'='true'
   AND s.poll_profile='P0'
   AND s.next_poll_at IS NOT NULL
   AND (SELECT ttl_hours FROM polling_profiles WHERE id='P0')=1
   AND NOT EXISTS(SELECT 1 FROM audit_log a WHERE a.actor='migration:019_queue_budget'
    AND a.action='update_poll_budget' AND a.entity_id=s.id)
  ORDER BY s.registry_key FOR UPDATE OF s
 LOOP
  -- Preserve a later operator deferral and keep first-ever polls immediately due.
  -- Existing queued/running/checkpoint jobs complete with their existing leases.
  next_due:=CASE WHEN source_row.last_success_at IS NULL THEN source_row.next_poll_at
   ELSE GREATEST(source_row.next_poll_at,
    date_trunc('hour',source_row.last_success_at)+interval '3 hours') END;
  UPDATE sources SET poll_profile='P0_3H',next_poll_at=next_due
   WHERE id=source_row.id;
  INSERT INTO audit_log(actor,action,entity_type,entity_id,before_value,after_value)
   VALUES('migration:019_queue_budget','update_poll_budget','source',source_row.id,
    jsonb_build_object('registry_key',source_row.registry_key,
     'url',source_row.url,'adapter',source_row.adapter,
     'query_version',source_row.config->>'query_version',
     'poll_profile',source_row.poll_profile,'next_poll_at',source_row.next_poll_at,'ttl_hours',1),
    jsonb_build_object('registry_key',source_row.registry_key,
     'url',source_row.url,'adapter',source_row.adapter,
     'query_version',source_row.config->>'query_version',
     'poll_profile','P0_3H','next_poll_at',next_due,'ttl_hours',3));
 END LOOP;
END $queue_budget$;
