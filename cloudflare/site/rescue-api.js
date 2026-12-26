/** Read-only public projections restored from PostgreSQL. Never accepts SQL or writes. */
import {apiRead, ApiError, normalizeIdentity, FUNDING_TITLE_PATTERN, FUNDING_NOISE_PATTERN} from './api.js';
import {TOPICS} from './topics.js';
import {selectJournal, JOURNAL_POLICY_VERSION} from './journals.js';

const DAY=86400000, UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fail=(status,detail)=>{throw new ApiError(status,detail);};
const array=value=>Array.isArray(value)?value:[];
const lower=value=>String(value??'').normalize('NFKC').toLowerCase();
const contains=(value,q)=>lower(value).includes(lower(q));
const privateKey=/^(?:raw_payload|seed_payload|config|database_url|authorization|__proto__|constructor|prototype)$|(?:^|_)(?:password|passphrase|secret|token)(?:_|$)/i;
function publicValue(value) {
  if(Array.isArray(value))return value.map(publicValue);
  if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value)
    .filter(([key])=>!key.startsWith('_')&&!privateKey.test(key)).map(([key,v])=>[key,publicValue(v)]));
  return value;
}
function parameters(input) {
  if(input instanceof URLSearchParams)return input;
  return new URLSearchParams(Object.entries(input||{}).filter(([,v])=>v!=null).map(([k,v])=>[k,String(v)]));
}
function integer(p,key,fallback,min=0,max=Number.MAX_SAFE_INTEGER) {
  const raw=p.get(key);if(raw===null)return fallback;
  if(!/^\d+$/.test(raw)||!Number.isSafeInteger(Number(raw))||Number(raw)<min||Number(raw)>max)fail(422,`Invalid ${key}`);
  return Number(raw);
}
function boolean(p,key,fallback) {
  const raw=p.get(key);if(raw===null)return fallback;
  if(['true','1','yes','on','t','y'].includes(raw.toLowerCase()))return true;
  if(['false','0','no','off','f','n'].includes(raw.toLowerCase()))return false;
  fail(422,`${key} must be a boolean`);
}
function date(value,key) {
  if(value===null)return null;
  if(!/^\d{4}-\d{2}-\d{2}$/.test(value)||!Number.isFinite(Date.parse(value+'T00:00:00Z'))||new Date(value+'T00:00:00Z').toISOString().slice(0,10)!==value)fail(422,`Invalid ${key}`);
  return value;
}
const instant=value=>value==null?NaN:Date.parse(value);
function dateFilter(p) {
  const days=integer(p,'days',30,0,3660),start=date(p.get('start'),'start'),end=date(p.get('end'),'end');
  if(start&&end&&start>end)fail(422,'开始日期不能晚于结束日期');
  const from=start?Date.parse(start+'T00:00:00+08:00'):days?Date.now()-days*DAY:-Infinity;
  const until=end?Date.parse(end+'T00:00:00+08:00')+DAY:Infinity;
  return {active:Boolean(start||end||days),test:value=>!start&&!end&&!days||Number.isFinite(value)&&value>=from&&value<until};
}
function focusFilter(p,defaultFocused=false) {
  const topic=p.get('topic')||p.get('topic_id')||'',scope=p.get('scope');
  if(topic&&!TOPICS.some(t=>t.id===topic))fail(422,'未知主题');
  if(scope&&!['all','focused'].includes(scope))fail(422,'未知范围');
  const focused=scope==='all'?false:scope==='focused'?true:boolean(p,'focused',defaultFocused);
  return {topic,focused};
}
const eligible=r=>r.classification?.in_scope!==false&&r.industry_classification?.relevant!==false;
const topics=r=>array(r.classification?.topic_ids);
const topicMatch=(r,f)=>!(f.topic||f.focused)||eligible(r)&&(f.topic?topics(r).includes(f.topic):topics(r).length>0||r.industry_classification?.relevant===true);
function regionMatch(region,group) {
  if(!['cn','hk','global','cross'].includes(group))fail(422,'未知地区分类');
  if(region==null)return false;
  const r=String(region),cross=r.includes('/');
  return group==='cross'?cross:group==='cn'?r.startsWith('中国')&&!cross&&!r.includes('香港'):group==='hk'?r.includes('香港')&&!cross:!r.startsWith('中国')&&!cross;
}
function orderDate(a,b,field) {
  const av=field(a),bv=field(b),aa=Number.isFinite(av)?av:-Infinity,bb=Number.isFinite(bv)?bv:-Infinity;
  return (bb===aa?0:bb>aa?1:-1)||String(a.id||'').localeCompare(String(b.id||''));
}
function page(items,p,defaultLimit,max) {
  const limit=integer(p,'limit',defaultLimit,1,max),offset=integer(p,'offset',0);
  return {total:items.length,items:items.slice(offset,offset+limit).map(publicValue),limit,offset};
}
function id(value,key) {
  let v=value.replace(/^urn:uuid:/i,'').replace(/^\{(.*)\}$/,'$1');
  if(/^[0-9a-f]{32}$/i.test(v))v=v.replace(/^(........)(....)(....)(....)(............)$/,'$1-$2-$3-$4-$5');
  if(!UUID.test(v))fail(422,`${key} must be a UUID`);
  return v.toLowerCase();
}
function decoded(value) {try{return decodeURIComponent(value);}catch{fail(422,'Invalid path');}}
const academic=r=>typeof r._academic==='boolean'?r._academic:Boolean(r.academic&&typeof r.academic==='object')||['academic_api','preprint_api'].includes(r.source_type)||['pubmed-eutils','biorxiv','medrxiv','europe-pmc','crossref'].includes(r.registry_key);
const listingTime=r=>Math.min(instant(r.published_at??r.fetched_at),instant(r.fetched_at));
function recordView(row,detail=false) {
  const r=publicValue(row),directory=r.content_level==='index_metadata';
  if(r.academic&&typeof r.academic==='object')r.academic={...r.academic,journal_selection:selectJournal(r.academic)};
  r.content_level=directory?'index_metadata':null;
  r.fulltext_status=directory&&r.fulltext_status==='not_fetched'?'not_fetched':null;
  r.provenance=directory&&r.provenance?Object.fromEntries(['format','index_url','index_fetched_at','index_content_hash','publication_date_raw','publication_date_precision'].map(k=>[k,typeof r.provenance[k]==='string'?r.provenance[k]:null])):null;
  if(directory){if('excerpt'in r)r.excerpt='';if('content_text'in r)r.content_text='';}
  if(!detail){delete r.content_text;delete r.content_hash;}
  return r;
}
const funding=new RegExp(FUNDING_TITLE_PATTERN.replaceAll('[[:space:]]','\\s'),'i');
const fundingNoise=new RegExp(FUNDING_NOISE_PATTERN.replaceAll('[[:space:]]','\\s'),'i');
const fundingPlan=/raises? (full.year|revenue|earnings|profit)|guidance|筹划|拟融资|寻求融资|拟完成|seeks? funding|plans to raise/i;
function companyListView(row) {
  return Object.fromEntries(['id','slug','name_zh','name_en','track','region','focus','official_website','status','priority','topic_ids','events_30d','latest_event'].filter(k=>k in row).map(k=>[k,publicValue(row[k])]));
}

export async function rescueRead(path,input,store) {
  const p=parameters(input);
  if(path==='/api/topics'||path==='/api/journals')return apiRead(path,p,{query(){throw new Error('Unexpected database read');}});
  const list=kind=>array(store.list(kind));
  if(path==='/api/overview') {
    const result=store.get('overview','all');if(!result)fail(503,'Public overview unavailable');return publicValue(result);
  }
  if(path==='/api/companies') {
    const history=boolean(p,'history',false),q=p.get('q')||'',f=focusFilter(p),group=p.get('region_group');
    if(group)regionMatch('',group);
    let rows=list('company').filter(c=>(history||c.status==='active'&&c.include_in_company_wall===true)
      &&(!q||[c.name_zh,c.name_en,...array(c.aliases),...array(c.alias_records).map(a=>a.alias),...array(c.focus)].some(v=>contains(v,q)))
      &&(!p.get('track')||c.track===p.get('track'))&&(!p.get('region')||contains(c.region,p.get('region')))
      &&(!group||regionMatch(c.region,group))&&(!f.topic||array(c.topic_ids).includes(f.topic)));
    rows.sort((a,b)=>Number(!String(a.region||'').startsWith('中国'))-Number(!String(b.region||'').startsWith('中国'))||String(a.name_en||'').localeCompare(String(b.name_en||''))||String(a.slug).localeCompare(String(b.slug)));
    return page(rows.map(companyListView),p,150,200);
  }
  if(path==='/api/identity/resolve') {
    const name=p.get('name');if(!name||Array.from(name).length>200)fail(422,'Invalid name');
    const normalized=normalizeIdentity(name),candidates=[];
    for(const c of list('company')) {
      const aliases=array(c.alias_records).length?c.alias_records:[{alias:c.name_zh,alias_type:'name_zh',verification_status:'manual_reviewed'},{alias:c.name_en,alias_type:'name_en',verification_status:'manual_reviewed'},...array(c.aliases).map(alias=>({alias,alias_type:'alias',verification_status:'pending'}))];
      for(const a of aliases)if(a.alias&&normalizeIdentity(String(a.alias))===normalized)candidates.push({...Object.fromEntries(['id','slug','name_zh','name_en','status','parent_company_id'].map(k=>[k,c[k]??null])),alias_type:a.alias_type,verification_status:a.verification_status});
    }
    candidates.sort((a,b)=>String(a.slug).localeCompare(String(b.slug)));
    return publicValue({query:name,status:candidates.length===1?'matched':candidates.length?'ambiguous':'unresolved',candidates});
  }
  const companyMatch=path.match(/^\/api\/companies\/([^/]+)$/);
  if(companyMatch){const row=store.get('company',decoded(companyMatch[1]));if(!row)fail(404,'Company not found');return publicValue(row);}
  if(path==='/api/sources') {
    return list('source').filter(s=>s.source_type!=='social'||s.verified).sort((a,b)=>{
      const av=instant(a.last_success_at),bv=instant(b.last_success_at),aa=Number.isFinite(av)?av:-Infinity,bb=Number.isFinite(bv)?bv:-Infinity;
      return (aa===bb?0:bb>aa?1:-1)||String(a.name).localeCompare(String(b.name));
    }).map(publicValue);
  }
  const recordMatch=path.match(/^\/api\/records\/([^/]+)$/);
  if(recordMatch){const row=store.get('record',id(decoded(recordMatch[1]),'record_id'));if(!row)fail(404,'原文不存在或来源尚未验证');return recordView(row,true);}
  if(path==='/api/records') {
    const time=dateFilter(p),isAcademic=boolean(p,'academic',null),tier=p.get('journal_tier')||'selected',mode=p.get('collection_mode')||'',industryEvent=p.get('industry_event')||'';
    if(!['selected','all'].includes(tier))fail(422,'journal_tier must be selected or all');
    if(mode&&!['index_metadata','existing'].includes(mode))fail(422,'Unknown collection_mode');
    if(industryEvent&&!['funding','funding_index'].includes(industryEvent))fail(422,'Unknown industry_event');
    if(industryEvent==='funding_index'&&mode!=='index_metadata')fail(422,'Funding index requires index_metadata');
    const company=p.get('company'),source=p.get('source')==='pubmed'?'pubmed-eutils':p.get('source');
    const directoryContext=mode==='index_metadata'||company==='iambic-therapeutics'||source==='iambic-official-newsroom'||Boolean((company||source)&&list('source').some(s=>s.verified&&s.collection_mode==='index_metadata'&&(!company||s.company_slug===company)&&(!source||s.registry_key===source)));
    const focus=focusFilter(p,!directoryContext),q=p.get('q')||'';
    const matches=q&&typeof store.matchText==='function'?store.matchText(q):null;
    const companies=industryEvent&&q?new Map(list('company').map(c=>[c.slug,c])):null;
    const rows=list('record').filter(r=>{
      const a=academic(r),directory=r.content_level==='index_metadata';
      if(!time.test(listingTime(r))||(isAcademic!==null&&a!==isAcademic)||(company&&r.company_slug!==company)||(source&&r.registry_key!==source))return false;
      if(tier==='selected'&&isAcademic!==false&&a&&(selectJournal(r.academic).tier!=='selected'||r.classification?.ai_related!==true))return false;
      if(mode==='index_metadata'&&!directory||mode==='existing'&&directory||!directoryContext&&directory)return false;
      // The restored default-membership flag is authoritative for its exact policy.
      if(!directoryContext&&focus.focused&&tier==='selected'&&r._listed===false)return false;
      if(!topicMatch(r,focus))return false;
      if(q){
        const c=companies?.get(r.company_slug),companyText=c&&[c.name_zh,c.name_en,...array(c.alias_records).filter(a=>['manual_reviewed','verified'].includes(a.verification_status)).map(a=>a.alias)].some(v=>contains(v,q));
        if(!(matches?matches.has(r.id):[r.title,r.excerpt].some(v=>contains(v,q)))&&!companyText)return false;
      }
      if(industryEvent){
        if(a||!funding.test(r.title||'')||fundingNoise.test(r.title||''))return false;
        if(industryEvent==='funding'&&(directory||!eligible(r)))return false;
        if(industryEvent==='funding_index'&&(!directory||['regulatory_filing','software_release'].includes(r.source_type)||r.provenance?.format!=='official_index'||r.fulltext_status!=='not_fetched'||fundingPlan.test(r.title||'')||(time.active&&!r.published_at)))return false;
      }
      return true;
    }).sort((a,b)=>orderDate(a,b,listingTime));
    const result=page(rows,p,40,100);
    return {...result,items:result.items.map(r=>recordView(r)),...focus,collection_mode:mode||null,journal_tier:tier,journal_policy_version:JOURNAL_POLICY_VERSION};
  }
  const eventMatch=path.match(/^\/api\/events\/([^/]+)$/);
  if(eventMatch){const row=store.get('event',id(decoded(eventMatch[1]),'event_id'));if(!row)fail(404,'事件不存在或尚未发布');return publicValue(row);}
  if(path==='/api/events'||path==='/api/graph') {
    const time=dateFilter(p),focus=focusFilter(p),picked=boolean(p,'picked',false),q=p.get('q')||'',company=p.get('company'),region=p.get('region');
    if(region)regionMatch('',region);
    const companies=new Map(list('company').map(c=>[c.id,c])),records=focus.topic||focus.focused?new Map(list('record').map(r=>[r.id,r])):null;
    const matches=(e,extra=[])=>{
      if(!time.test(instant(e.occurred_at??e.published_at??e.display_date))||p.get('track')&&e.track!==p.get('track')||p.get('event_type')&&e.event_type!==p.get('event_type')||picked&&!e.editor_pick)return false;
      if(q&&![e.title,e.summary,...extra].some(v=>contains(v,q)))return false;
      const participants=array(e.companies).map(c=>companies.get(c.id)||c);
      if((company||region)&&!participants.some(c=>(!company||c.slug===company)&&(!region||regionMatch(c.region,region))))return false;
      if(focus.topic||focus.focused)return array(e.evidence).some(v=>{
        let r=records.get(v.raw_item_id);if(!r){r=store.get('record',v.raw_item_id);if(r)records.set(v.raw_item_id,r);}
        return r&&topicMatch(r,focus);
      });
      return true;
    };
    if(path==='/api/events') {
      const rows=list('event').filter(e=>matches(e)).sort((a,b)=>orderDate(a,b,e=>instant(e.display_date??e.occurred_at??e.published_at))).map(e=>{const row={...e};delete row.evidence;delete row.relations;return row;});
      return page(rows,p,60,200);
    }
    const graph=store.get('graph','all')||{nodes:[],edges:[]},events=new Map(list('event').map(e=>[e.id,e])),nodes=new Map(array(graph.nodes).map(n=>[n.id,n]));
    const edges=array(graph.edges).filter(edge=>{
      if(p.get('predicate')&&edge.predicate!==p.get('predicate'))return false;
      const e=events.get(edge.event_id);if(!e)return false;
      const s=nodes.get(edge.subject_id),o=nodes.get(edge.object_id);
      return matches(e,[s?.name_zh,s?.name_en,o?.name_zh,o?.name_en]);
    }).sort((a,b)=>orderDate(a,b,e=>instant(e.display_date))).slice(0,300);
    const ids=new Set(edges.flatMap(e=>[e.subject_id,e.object_id]));
    return publicValue({nodes:array(graph.nodes).filter(n=>ids.has(n.id)),edges,limit:300});
  }
  return null;
}
