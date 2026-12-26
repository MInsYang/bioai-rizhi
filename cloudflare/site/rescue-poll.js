import {initialState,adapters} from './ingestion.js';
import {canonicalUrl} from './api.js';
import {selectJournal} from './journals.js';
import {cleanHTML} from './official-html.js';

// One adapter turn, with no PostgreSQL/Queue access. The caller commits records,
// config updates and the checkpoint atomically before scheduling another turn.
const SUPPORTED=new Set(['rss','official_html','public_index','europepmc','pubmed','crossref','biorxiv']);
const DATED=new Set(['europepmc','pubmed','crossref','biorxiv']);
const ACADEMIC_KEYS=new Set(['pubmed-eutils','biorxiv','medrxiv','europe-pmc','crossref']);
const LIMITS={config:262144,checkpoint:262144,records:40,result:3_000_000};
const encoder=new TextEncoder();
const object=value=>value!==null && typeof value==='object' && !Array.isArray(value);
const text=value=>typeof value==='string'?value:'';
const clean=value=>cleanHTML(text(value).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,'$1')).trim();
const error=message=>Object.assign(new Error(message),{name:'RescuePollError',permanent:true});

function boundedCopy(value,limit,label) {
  let serialized;
  try {serialized=JSON.stringify(value);} catch {throw error('Invalid rescue '+label);}
  if(typeof serialized!=='string' || serialized.length>limit || encoder.encode(serialized).byteLength>limit)
    throw error('Rescue '+label+' exceeds its bound');
  return JSON.parse(serialized);
}

function sourceContract(source) {
  if(!object(source) || source.verified!==true || source.enabled===false || !SUPPORTED.has(source.adapter) ||
      !object(source.config) || ![true,'true'].includes(source.config.cloud_runtime_enabled) ||
      !text(source.id) || !text(source.registry_key) || !text(source.name))
    throw error('Rescue requires an enabled verified cloud source and supported adapter');
  let url;
  try {url=new URL(source.url);} catch {throw error('Rescue source URL is invalid');}
  if(url.protocol!=='https:' || url.username || url.password || (url.port && url.port!=='443'))
    throw error('Rescue source must use public HTTPS');
  const config=boundedCopy(source.config,LIMITS.config,'source config');
  return {...source,config,etag:source.etag??config.etag??null,last_modified:source.last_modified??config.last_modified??null};
}

// The shared adapters retain title fallbacks for their historical raw archive.
// Rescue publication requires actual source text; a fallback title is never a
// body or abstract. Approved directory records instead keep their empty body.
function hasSourceBody(row,source) {
  const body=text(row.content_text).trim(),title=text(row.title).trim(),p=row.raw_payload||{};
  if(!body || body===title)return false;
  if(source.adapter==='europepmc')return !!clean(p.original?.abstractText);
  if(source.adapter==='crossref' || source.adapter==='biorxiv')return !!clean(p.original?.abstract);
  if(source.adapter==='pubmed')
    return [...text(p.raw_xml).matchAll(/<AbstractText\b[^>]*>([\s\S]*?)<\/AbstractText\s*>/gi)].some(m=>!!clean(m[1]));
  if(source.adapter==='rss') {
    const xml=text(p.raw_xml);
    const fullTitle=clean(xml.match(/<(?:[\w.-]+:)?title\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?title\s*>/i)?.[1]);
    if(body===fullTitle)return false;
    return [...xml.matchAll(/<(?:[\w.-]+:)?(?:encoded|content|description|summary)\b[^>]*>([\s\S]*?)<\/(?:[\w.-]+:)?(?:encoded|content|description|summary)\s*>/gi)]
      .some(m=>{const value=clean(m[1]);return !!value && value!==fullTitle && value!==title;});
  }
  return source.adapter==='official_html' && p.format==='official_html';
}

function doi(value) {
  let result=text(value).trim().replace(/^(?:doi:\s*|https?:\/\/(?:dx\.)?doi\.org\/)/i,'');
  try {result=decodeURIComponent(result);} catch {return null;}
  return /^10\.\d{4,9}\/[^\s]+$/i.test(result)?result.toLowerCase():null;
}

function identity(row,academic,url) {
  // Match public_resources' indexed DOI -> PMID priority. Preprints use their
  // actual versioned URL so a later manuscript version cannot replace v1.
  if(academic?.status==='indexed') {
    const identifier=doi(academic.doi);
    if(identifier)return 'doi:'+identifier;
    const pmid=String(academic.pmid??'').trim();
    if(/^\d{1,15}$/.test(pmid))return 'pmid:'+pmid;
  }
  return 'url:'+url;
}

async function recordId(key) {
  // RFC 9562 custom UUIDv8; stable across retries and across scholarly sources.
  const bytes=new Uint8Array(await crypto.subtle.digest('SHA-256',encoder.encode('bioai-rescue:'+key))).slice(0,16);
  bytes[6]=(bytes[6]&15)|128;bytes[8]=(bytes[8]&63)|128;
  const hex=[...bytes].map(value=>value.toString(16).padStart(2,'0')).join('');
  return hex.slice(0,8)+'-'+hex.slice(8,12)+'-'+hex.slice(12,16)+'-'+hex.slice(16,20)+'-'+hex.slice(20);
}

function provenance(payload,directory) {
  if(!directory)return null;
  return Object.fromEntries(['format','index_url','index_fetched_at','index_content_hash','publication_date_raw','publication_date_precision']
    .map(key=>[key,typeof payload[key]==='string'?payload[key]:null]));
}

async function publicRecord(row,source,now) {
  const payload=row.raw_payload;
  if(!object(payload) || !object(payload.classification))throw error('Rescue adapter returned an invalid record');
  const directory=payload.content_level==='index_metadata';
  if(directory && (row.content_text!=='' || payload.fulltext_status!=='not_fetched' || payload.format!=='official_index'))
    throw error('Rescue directory record violates its empty-body contract');
  if(!directory && !hasSourceBody(row,source))return null;
  const academic=object(payload.academic)?{...payload.academic,journal_selection:selectJournal(payload.academic)}:null;
  const classification=payload.classification,industry=object(payload.industry_classification)?payload.industry_classification:null;
  const isAcademic=academic!==null || ['academic_api','preprint_api'].includes(source.source_type) || ACADEMIC_KEYS.has(source.registry_key);
  const topics=Array.isArray(classification.topic_ids)?classification.topic_ids:[];
  const scope=classification.in_scope!==false && industry?.relevant!==false;
  const focused=scope && (topics.length>0 || industry?.relevant===true);
  const journal=academic?.journal_selection.tier==='selected' && classification.ai_related===true;
  const publish=!directory && focused && (!isAcademic || journal);
  const url=canonicalUrl(row.canonical_url),key=identity(row,academic,url);
  const body=directory?'':text(row.content_text);
  return {
    id:await recordId(key),source_id:source.id,title:row.title,content_text:body,excerpt:body.slice(0,400),
    canonical_url:url,published_at:row.published_at??null,fetched_at:new Date(now).toISOString(),
    source_name:source.name,source_type:source.source_type,registry_key:source.registry_key,
    company_slug:source.company_slug??null,company_name:source.company_name??null,company_name_en:source.company_name_en??null,
    external_id:row.external_id??null,content_hash:row.content_hash,academic,classification,industry_classification:industry,
    content_level:directory?'index_metadata':null,fulltext_status:directory?'not_fetched':null,
    provenance:provenance(payload,directory),
    _focused:publish,_listed:publish,_academic:isAcademic,
    _digest:!directory && scope && topics.length>0 && (!academic || journal),_key:key,
  };
}

/**
 * Runs one existing, bounded adapter turn. No persistence or scheduling occurs.
 * env.FETCH is optional; env.knownReleases must read the rescue store, never PG.
 * `updates` merges into source.config; `checkpoint:null` clears a completed turn.
 * RSS and official fulltext sources feed news; approved public indexes remain
 * title-only, and registry snapshots only update last_collection.registry.
 */
export async function rescuePoll(input,checkpoint,env={},now=Date.now()) {
  if(!Number.isFinite(now) || !Number.isFinite(new Date(now).valueOf()))throw error('Invalid rescue polling time');
  const started=Date.now(),source=sourceContract(input);
  if(checkpoint!==undefined && checkpoint!==null && !object(checkpoint))throw error('Invalid rescue checkpoint');
  const prior=boundedCopy(checkpoint??{},LIMITS.checkpoint,'checkpoint');
  const state=initialState(source,prior,now);
  const known=typeof env.knownReleases==='function'?env.knownReleases:async()=>[];
  const adapter=adapters(known)[source.adapter];
  if(typeof adapter!=='function')throw error('Unsupported rescue adapter');
  const page=await adapter(source,state,{...env,NOW:()=>now});
  if(typeof page?.done!=='boolean' || !object(page.state) || !Array.isArray(page.records) ||
      page.records.length>LIMITS.records || !page.response || ![200,304].includes(page.response.status))
    throw error('Rescue adapter returned an invalid or oversized page');
  // Validate even a completed state before returning any cursor update.
  const next=boundedCopy(page.state,LIMITS.checkpoint,'checkpoint');
  const unique=new Map();let withoutBody=0,duplicates=0;
  for(const row of page.records) {
    const converted=await publicRecord(row,source,now);
    if(!converted){withoutBody++;continue;}
    const old=unique.get(converted._key);
    if(old){duplicates++;if(old.content_level!=='index_metadata' || converted.content_level==='index_metadata')continue;}
    unique.set(converted._key,converted);
  }
  const records=[...unique.values()];
  const stats={http_status:page.response.status,duration_ms:Math.max(0,Date.now()-started),
    bytes_fetched:page.response.bytes??0,retrieved_total:next.retrieved_total??0,matched_total:next.matched_total??0,
    bytes_total:next.bytes_total??0,rejected_links:next.rejected_links??0,query_version:next.query_version,
    records_returned:records.length,without_body:withoutBody,duplicates,
    ...(next.collection_mode==='index_metadata'?{collection_mode:'index_metadata',content_level:'index_metadata',
      fulltext_status:'not_fetched',classification_scope:'title_only',index_url:page.response.url,
      card_count:next.card_count??0,excluded_pdf_count:next.excluded_pdf_count??0}:{}),
    ...(next.release_probe?{release_probe:next.release_probe}:{}),
    ...(source.source_type==='trial_registry' && next.registry?{registry:next.registry,collection_mode:'registry_snapshot'}:{}),
  };
  const updates={query_version:next.query_version,last_collection:stats};
  if(page.done) {
    if(DATED.has(source.adapter))updates.cursor_date=next.target_date;
    const header=name=>page.response.headers?.get(name)??null;
    updates.etag=header('etag')??(page.response.status===304?source.etag:null);
    updates.last_modified=header('last-modified')??(page.response.status===304?source.last_modified:null);
  }
  return boundedCopy({done:page.done,checkpoint:page.done?null:next,updates,records,stats},LIMITS.result,'result');
}
