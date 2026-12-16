"""The single read model for the website: source records and reviewed facts stay separate."""
import datetime as dt
import uuid
from fastapi import APIRouter, HTTPException, Query
from .db import connection

router = APIRouter(prefix='/api')
FUNDING_TITLE_PATTERN = '(完成|获得|获|宣布|筹集|募资).{0,55}(融资|融資|战略投资|股权投资|投資|资本投资)|融资.{0,24}(完成|落地)|(^|[^a-z])(pre[ -]?[a-c]|series[[:space:]]+[a-h])([0-9+ -]|$|轮).{0,30}(资金|融资|融資|轮|investment|financing|funding|round)|(^|[^a-z])(raises?|raised|secures?|secured)[[:space:]].{0,45}([$€£0-9]|million|billion|funding|financing)|(^|[^a-z])ipo([^a-z]|$)|(investment|funding|financing)[[:space:]]+round|(closes?|closed|completes?|announces?|announced|secures?|secured).{0,65}(financing|funding|strategic investment|series[[:space:]]+[a-h]([^a-z]|$))|initial[[:space:]]+public[[:space:]]+offering|超亿元.{0,20}融资|(^|[^a-z])announcing[[:space:]].{0,42}[$€£][0-9][0-9.,]*[[:space:]]*(m|b|million|billion)[[:space:]]+(fundraise|series[[:space:]]+[a-h])([^a-z]|$)'
FUNDING_NOISE_PATTERN = '投资者关系|投资者会议|投资者交流|投融资论坛|投资论坛|融资峰会|investor[[:space:]]+relations|conference|capital[[:space:]]+expenditure|研发(投资|投入)|研發(投資|投入)|授信|credit[[:space:]]+(facility|line)|(?:research|development)[[:space:]]+(?:grants?|awards?)|research[[:space:]]+and[[:space:]]+development[[:space:]]+investment'
# Match only the record's directly linked company and confirmed aliases.
FUNDING_COMPANY_SEARCH_SQL = '''EXISTS(SELECT 1 FROM companies fc WHERE fc.id=r.company_id
  AND (fc.name_zh ILIKE {query} OR fc.name_en ILIKE {query}
    OR EXISTS(SELECT 1 FROM company_aliases fa WHERE fa.company_id=fc.id
      AND fa.verification_status IN ('manual_reviewed','verified') AND fa.alias ILIKE {query})))'''
ACADEMIC_SQL = "(jsonb_typeof(r.raw_payload->'academic')='object' OR r.source_type IN ('academic_api','preprint_api') OR r.registry_key IN ('pubmed-eutils','biorxiv','medrxiv','europe-pmc','crossref'))"
RECORD_CONTENT_FIELDS = """r.raw_payload->>'content_level' AS content_level,
 r.raw_payload->>'fulltext_status' AS fulltext_status,
 CASE WHEN r.raw_payload->>'content_level'='index_metadata' THEN jsonb_build_object(
 'format',r.raw_payload->>'format','index_url',r.raw_payload->>'index_url',
 'index_fetched_at',r.raw_payload->>'index_fetched_at','index_content_hash',r.raw_payload->>'index_content_hash',
 'publication_date_raw',r.raw_payload->>'publication_date_raw','publication_date_precision',r.raw_payload->>'publication_date_precision') END AS provenance"""


def decorate_record(row):
    directory = row.get('content_level') == 'index_metadata'
    row['content_level'] = 'index_metadata' if directory else None
    row['fulltext_status'] = 'not_fetched' if directory and row.get('fulltext_status') == 'not_fetched' else None
    provenance = row.get('provenance')
    row['provenance'] = {key: provenance.get(key) if isinstance(provenance.get(key), str) else None
                         for key in ('format', 'index_url', 'index_fetched_at', 'index_content_hash', 'publication_date_raw', 'publication_date_precision')} if directory and isinstance(provenance, dict) else None
    if directory:
        for key in ('excerpt', 'content_text'):
            if key in row: row[key] = ''
    return row

# Expressions used with psycopg parameters must escape literal percent signs.
def region_clause(region, alias='c'):
    expressions = {
        'cn': f"{alias}.region LIKE '中国%%' AND {alias}.region NOT LIKE '%%/%%' AND {alias}.region NOT LIKE '%%香港%%'",
        'hk': f"{alias}.region LIKE '%%香港%%' AND {alias}.region NOT LIKE '%%/%%'",
        'global': f"{alias}.region NOT LIKE '中国%%' AND {alias}.region NOT LIKE '%%/%%'",
        'cross': f"{alias}.region LIKE '%%/%%'",
    }
    return expressions.get(region)


def dates(days, start, end, field):
    if start and end and start > end:
        raise HTTPException(422, '开始日期不能晚于结束日期')
    where, args = [], []
    if start:
        where.append(field + " >= (%s::date::timestamp AT TIME ZONE 'Asia/Shanghai')"); args.append(start)
    elif days:
        where.append(field + " >= now()-make_interval(days=>%s)"); args.append(days)
    if end:
        where.append(field + " < ((%s::date+1)::timestamp AT TIME ZONE 'Asia/Shanghai')"); args.append(end)
    return where, args


def event_query(q='', track='', region='', event_type='', days=30, start=None, end=None, company='', picked=False, graph_search=False):
    clauses, args = dates(days, start, end, 'COALESCE(e.occurred_at,e.published_at)')
    if q:
        fields = ['e.title', 'e.summary'] + (['s.name_zh', 's.name_en', 'o.name_zh', 'o.name_en'] if graph_search else [])
        clauses.append('('+' OR '.join(field+' ILIKE %s' for field in fields)+')'); args += ['%'+q+'%'] * len(fields)
    for key, val in [('track', track), ('event_type', event_type)]:
        if val: clauses.append('e.'+key+'=%s'); args.append(val)
    if picked: clauses.append('e.editor_pick')
    if region or company:
        sub = "ee.event_id=e.id AND ee.entity_type='company'"
        if company: sub += ' AND c.slug=%s'; args.append(company)
        if region:
            rc = region_clause(region)
            if not rc: raise HTTPException(422, '未知地区分类')
            sub += ' AND ('+rc+')'
        clauses.append('EXISTS(SELECT 1 FROM event_entities ee JOIN companies c ON c.id=ee.entity_id WHERE '+sub+')')
    return ' AND '.join(clauses) or 'true', args


EVENT_FIELDS = '''e.*,COALESCE(e.occurred_at,e.published_at) AS display_date,
 COALESCE((SELECT jsonb_agg(jsonb_build_object('id',c.id,'slug',c.slug,'track',c.track,'name',COALESCE(NULLIF(c.name_zh,''),c.name_en)))
 FROM event_entities ee JOIN companies c ON c.id=ee.entity_id WHERE ee.event_id=e.id AND ee.entity_type='company'),'[]') AS companies,
 COALESCE((SELECT jsonb_agg(DISTINCT v.academic) FROM public_evidence v WHERE v.event_id=e.id AND v.academic IS NOT NULL),'[]') AS academic'''

@router.get('/overview')
def overview():
    with connection() as c:
        counts = c.execute('''SELECT
         (SELECT count(*) FROM companies WHERE status='active' AND include_in_company_wall) AS companies,
         (SELECT count(*) FROM public_events) AS events,
         (SELECT count(*) FROM public_records) AS records,
         (SELECT count(*) FROM sources WHERE verified AND enabled AND adapter<>'unsupported' AND (adapter<>'youtube_websub' OR (config->>'lease_until')::timestamptz>now())) AS connected_sources,
         (SELECT count(*) FROM sources WHERE verified AND enabled AND config->>'cloud_runtime_enabled'='true' AND adapter<>'unsupported' AND (adapter<>'youtube_websub' OR (config->>'lease_until')::timestamptz>now())) AS cloud_connected_sources,
         (SELECT count(*) FROM sources) AS sources,
         (SELECT max(last_success_at) FROM sources WHERE verified) AS last_success_at,
         (SELECT count(*) FROM relations r JOIN public_events e ON e.id=r.event_id) AS relations''').fetchone()
        counts['cadence_hours'] = 1
        counts['scheduler_last_dispatch_at'] = c.execute("SELECT max(created_at) AS value FROM ingestion_jobs").fetchone()['value']
        counts['tracks'] = c.execute('SELECT track,count(*) AS count FROM companies WHERE status=\'active\' AND include_in_company_wall GROUP BY track ORDER BY track').fetchall()
        return counts

@router.get('/events')
def events(q: str='', track: str='', region: str='', event_type: str='', days: int=Query(30,ge=0,le=3660),
           start: dt.date|None=None, end: dt.date|None=None, company: str='', picked: bool=False,
           limit: int=Query(60,ge=1,le=200), offset: int=Query(0,ge=0)):
    where, args = event_query(q,track,region,event_type,days,start,end,company,picked)
    with connection() as c:
        total=c.execute('SELECT count(*) n FROM public_events e WHERE '+where,args).fetchone()['n']
        items=c.execute('SELECT '+EVENT_FIELDS+' FROM public_events e WHERE '+where+' ORDER BY display_date DESC NULLS LAST,e.id LIMIT %s OFFSET %s',args+[limit,offset]).fetchall()
    return dict(total=total,items=items,limit=limit,offset=offset)

@router.get('/events/{event_id}')
def event_detail(event_id: uuid.UUID):
    with connection() as c:
        event=c.execute('SELECT '+EVENT_FIELDS+' FROM public_events e WHERE e.id=%s',(event_id,)).fetchone()
        if not event: raise HTTPException(404,'事件不存在或尚未发布')
        event['evidence']=c.execute('SELECT * FROM public_evidence WHERE event_id=%s',(event_id,)).fetchall()
        event['relations']=c.execute('SELECT * FROM relations WHERE event_id=%s',(event_id,)).fetchall()
    return event

@router.get('/graph')
def graph(q: str='', track: str='', region: str='', event_type: str='', days: int=Query(30,ge=0,le=3660), start: dt.date|None=None,end: dt.date|None=None, predicate: str=''):
    where,args=event_query(q,track,region,event_type,days,start,end,graph_search=True)
    if predicate: where += ' AND r.predicate=%s'; args.append(predicate)
    with connection() as c:
        edges=c.execute('''SELECT r.id,r.subject_id,r.object_id,r.predicate,r.event_id,e.title,e.event_type,e.details->>'amount' AS amount,e.details->>'stage' AS stage,e.evidence_count,
         COALESCE(e.occurred_at,e.published_at) AS display_date
         FROM relations r JOIN public_events e ON e.id=r.event_id
         JOIN companies s ON s.id=r.subject_id JOIN companies o ON o.id=r.object_id
         WHERE r.subject_type='company' AND r.object_type='company' AND '''+where+
         ' ORDER BY display_date DESC NULLS LAST,r.id LIMIT 300',args).fetchall()
        ids=list({e[k] for e in edges for k in ('subject_id','object_id')})
        nodes=c.execute('SELECT id,slug,name_zh,name_en,track,region FROM companies WHERE id=ANY(%s)',(ids,)).fetchall() if ids else []
    return dict(nodes=nodes,edges=edges,limit=300)

@router.get('/records')
def records(q: str='', academic: bool|None=None, company: str='', source: str='', collection_mode: str='', days: int=Query(30,ge=0,le=3660),
            limit: int=Query(40,ge=1,le=100),offset: int=Query(0,ge=0), industry_event: str='', start: dt.date|None=None, end: dt.date|None=None):
    effective_time='LEAST(COALESCE(r.published_at,r.fetched_at),r.fetched_at)'
    clauses,args=dates(days,start,end,effective_time)
    if academic is not None:
        clauses.append(ACADEMIC_SQL+' IS '+('TRUE' if academic else 'NOT TRUE'))
    if industry_event not in ('', 'funding', 'funding_index'): raise HTTPException(422, 'Unknown industry_event')
    if industry_event == 'funding_index':
        if collection_mode != 'index_metadata': raise HTTPException(422, 'Funding index requires index_metadata')
        clauses += [ACADEMIC_SQL+' IS NOT TRUE', "r.source_type NOT IN ('regulatory_filing','software_release')", "r.raw_payload->>'format'='official_index'",
                    "r.raw_payload->>'fulltext_status'='not_fetched'", "btrim(COALESCE(r.content_text,''))=''",
                    'r.title ~* %s','r.title !~* %s',
                    "r.title !~* 'raises? (full.year|revenue|earnings|profit)|guidance|筹划|拟融资|寻求融资|拟完成|seeks? funding|plans to raise'"]
        args += [FUNDING_TITLE_PATTERN,FUNDING_NOISE_PATTERN]
        if start or end or days: clauses.append('r.published_at IS NOT NULL')
    if industry_event == 'funding':
        clauses += [ACADEMIC_SQL+' IS NOT TRUE', "r.source_type NOT IN ('regulatory_filing','software_release')", "r.raw_payload->>'content_level' IS DISTINCT FROM 'index_metadata'",
                    "r.raw_payload->'classification'->>'in_scope' IS DISTINCT FROM 'false'",
                    "r.raw_payload->'industry_classification'->>'relevant' IS DISTINCT FROM 'false'",
                    "(jsonb_array_length(CASE WHEN jsonb_typeof(r.raw_payload->'classification'->'topic_ids')='array' THEN r.raw_payload->'classification'->'topic_ids' ELSE '[]'::jsonb END)>0 OR r.raw_payload->'industry_classification'->>'relevant'='true')",
                    'r.title ~* %s', 'r.title !~* %s']
        args += [FUNDING_TITLE_PATTERN, FUNDING_NOISE_PATTERN]
    if q:
        pattern = '%'+q+'%'
        search = 'r.title ILIKE %s OR r.content_text ILIKE %s'
        args += [pattern]*2
        if industry_event:
            search += ' OR ' + FUNDING_COMPANY_SEARCH_SQL.format(query='%s')
            args += [pattern]*3
        clauses.append('('+search+')')
    if company: clauses.append('r.company_slug=%s');args.append(company)
    if source: clauses.append('r.registry_key=%s');args.append('pubmed-eutils' if source=='pubmed' else source)
    if collection_mode not in ('', 'index_metadata', 'existing'):
        raise HTTPException(422, 'Unknown collection_mode')
    if collection_mode == 'index_metadata': clauses.append("r.raw_payload->>'content_level'='index_metadata'")
    elif collection_mode == 'existing' or not (company or source): clauses.append("r.raw_payload->>'content_level' IS DISTINCT FROM 'index_metadata'")
    where=' AND '.join(clauses) or 'true'
    funding_event_fields = ",COALESCE((SELECT jsonb_agg(DISTINCT pe.id) FROM public_evidence pv JOIN public_events pe ON pe.id=pv.event_id WHERE pv.raw_item_id=r.id AND pe.event_type='funding'),'[]'::jsonb) AS funding_event_ids" if industry_event == 'funding' else ''
    with connection() as c:
        total=c.execute('SELECT count(*) n FROM public_resources r WHERE '+where,args).fetchone()['n']
        rows=c.execute('''SELECT r.id,r.title,left(r.content_text,400) AS excerpt,r.canonical_url,r.published_at,r.fetched_at,
         r.source_name,r.source_type,r.company_slug,r.company_name,r.company_name_en,r.registry_key,r.external_id,
         r.raw_payload->'academic' AS academic,r.raw_payload->'classification' AS classification,r.raw_payload->'industry_classification' AS industry_classification,'''+RECORD_CONTENT_FIELDS+funding_event_fields+''' FROM public_resources r WHERE '''+where+
         ' ORDER BY '+effective_time+' DESC,r.id LIMIT %s OFFSET %s',args+[limit,offset]).fetchall()
    return dict(total=total,items=[decorate_record(row) for row in rows],limit=limit,offset=offset,collection_mode=collection_mode or None)

@router.get('/records/{record_id}')
def record_detail(record_id: uuid.UUID):
    with connection() as c:
        row=c.execute('''SELECT r.id,r.title,r.content_text,r.canonical_url,r.published_at,r.fetched_at,r.source_name,r.source_type,
         r.company_slug,r.company_name,r.registry_key,r.external_id,r.content_hash,r.raw_payload->'academic' AS academic,r.raw_payload->'classification' AS classification,r.raw_payload->'industry_classification' AS industry_classification,'''+RECORD_CONTENT_FIELDS+'''
         FROM public_records r WHERE r.id=%s''',(record_id,)).fetchone()
        if not row: raise HTTPException(404,'原文不存在或来源尚未验证')
        return decorate_record(row)

@router.get('/sources')
def source_coverage():
    with connection() as c:
        return c.execute('''SELECT s.id,s.name,s.registry_key,s.source_type,s.url,s.verified,s.verification_status,s.enabled,s.adapter,s.config->>'collection_mode' AS collection_mode,
         s.config->>'integration_status' AS integration_status, COALESCE(s.config->>'cloud_runtime_enabled'='true' AND
         (s.adapter<>'youtube_websub' OR (s.config->>'lease_until')::timestamptz>now()),false) AS cloud_runtime_enabled,
         s.last_success_at,s.next_poll_at,s.consecutive_failures,c.slug AS company_slug,c.name_zh,c.name_en,p.ttl_hours,
         CASE WHEN s.source_type='trial_registry' AND s.enabled AND s.verified AND s.adapter='public_index'
        AND s.config->>'collection_mode'='registry_snapshot' AND s.last_success_at>now()-interval '48 hours'
        THEN jsonb_array_length(s.config->'last_collection'->'registry'->'items') END AS snapshot_count,
      (SELECT count(*) FROM raw_items r WHERE r.source_id=s.id) AS raw_count
         FROM sources s LEFT JOIN companies c ON c.id=s.company_id JOIN polling_profiles p ON p.id=s.poll_profile
         WHERE s.source_type<>'social' OR s.verified ORDER BY s.last_success_at DESC NULLS LAST,s.name''').fetchall()
