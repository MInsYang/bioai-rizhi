-- public_index is strictly allowlisted by the worker. Add it to both sides
-- of the lease contract. Abort rather than overwriting a divergent function.
DO $migration$
DECLARE f regprocedure; body text; marker text:=$m$'rss','crossref','official_html'$m$;
BEGIN
 FOREACH f IN ARRAY ARRAY['ingestion_claim(uuid,text)'::regprocedure,
                          'ingestion_dispatch_hourly(timestamptz,text)'::regprocedure] LOOP
  body := pg_get_functiondef(f);
  IF (length(body)-length(replace(body,marker,'')))/length(marker)
     <> (CASE WHEN body LIKE '%FUNCTION %ingestion_claim(%' THEN 1 ELSE 3 END)
  THEN RAISE EXCEPTION 'Unexpected adapter list in %', f; END IF;
  -- Cloudflare queues accept at most 100 messages per batch. The worker
  -- slices results and records acknowledgement counts even on partial failure.
  EXECUTE replace(replace(body,marker,marker||$m$,'public_index'$m$),'LIMIT 100','LIMIT 200');
 END LOOP;
END $migration$;

-- Only reviewed literal names. Express a directory watch independently from a
-- verified source, the latest revision of an article, or a graph assertion.
CREATE TABLE company_title_watch (
 company_id uuid PRIMARY KEY REFERENCES companies(id) ON DELETE CASCADE,
 aliases text[] NOT NULL CHECK (cardinality(aliases) BETWEEN 1 AND 24),
 manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
 enabled boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now()
);
CREATE FUNCTION company_title_mentions(p_company uuid) RETURNS jsonb
LANGUAGE sql STABLE SET search_path=public,pg_temp AS $$
 SELECT jsonb_build_object('enabled',true,'items',COALESCE((
   SELECT jsonb_agg(m ORDER BY m.published_at DESC NULLS LAST,m.id) FROM (
    SELECT * FROM (
    SELECT DISTINCT ON (links.canonical_url) links.* FROM (
      SELECT r.id,r.canonical_url,r.title,r.published_at,r.source_name,r.company_slug,
             r.company_name,r.company_name_en,r.fetched_at
      FROM public_records r JOIN sources s ON s.id=r.source_id
      WHERE r.company_id<>w.company_id AND s.enabled AND s.verified
        AND s.config->>'cloud_runtime_enabled'='true'
        AND s.source_type NOT IN ('regulatory_filing','funding_clip','social')
        AND s.config->>'content_domain'='industry' AND r.canonical_url LIKE 'https://%'
        AND r.raw_payload->'academic' IS NULL
        AND EXISTS (SELECT 1 FROM unnest(w.aliases) a
          WHERE CASE WHEN a ~ '[一-鿿]' THEN strpos(lower(r.title),lower(a))>0
            ELSE r.title ~* ('(^|[^a-z0-9])' ||
              regexp_replace(a,'([^a-zA-Z0-9 ])',chr(92)||chr(92)||chr(92)||'1','g') ||
              '([^a-z0-9]|$)') END)
    ) links ORDER BY links.canonical_url,links.fetched_at DESC,links.id
    ) dedup ORDER BY published_at DESC NULLS LAST, fetched_at DESC,id LIMIT 12
   ) m
  ),'[]'::jsonb))
 FROM company_title_watch w WHERE w.company_id=p_company AND w.enabled
$$;
