WITH candidate_matches AS (
 SELECT i.id,min(e.id::text)::uuid AS eid
 FROM industry_candidates i JOIN public_evidence v ON v.raw_item_id=i.raw_item_id JOIN public_events e ON e.id=v.event_id
 WHERE i.status='pending' AND e.event_type='funding'
 AND EXISTS(SELECT 1 FROM audit_log al WHERE al.entity_id=e.id AND al.action='import_reviewed_funding_relations' AND al.after_value->>'checksum'=%s)
 GROUP BY i.id HAVING count(distinct e.id)=1
), done AS (
 UPDATE industry_candidates i SET status='published',event_id=m.eid,updated_at=now() FROM candidate_matches m
 WHERE i.id=m.id AND i.status='pending' AND i.event_id IS NULL RETURNING i.id,i.event_id,i.raw_item_id
)
INSERT INTO audit_log(actor,action,entity_type,entity_id,before_value,after_value)
 SELECT 'operator:funding-disclosures-2026-12','complete_candidate','industry_candidate',id,
 jsonb_build_object('status','pending','event_id',NULL,'raw_item_id',raw_item_id),
 jsonb_build_object('status','published','event_id',event_id,'raw_item_id',raw_item_id) FROM done
