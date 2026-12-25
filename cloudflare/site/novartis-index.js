import recovery from '../../docs/bootstrap/bioai_source_recovery_20261225_v1.json' with {type:'json'};
import {XMLParser,XMLValidator} from 'fast-xml-parser';
const parser=new XMLParser({ignoreAttributes:false,parseTagValue:false,parseAttributeValue:false});
const fail=message=>{throw Object.assign(new Error(message),{permanent:true});};
const list=value=>value==null?[]:Array.isArray(value)?value:[value];
const exactLocation=/^https:\/\/rss\.globenewswire\.com\/HexMLItem\/Content\/FullText\/Attachments\/All\/Identifier\/([1-9]\d{0,10})\/language\/en\/keywordtags\/true\/\/timezone\/UTC$/;
const stamp=/^(20\d{2}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}$/;
export function novartisRows(body) {
  if(typeof body!=='string'||!body||new TextEncoder().encode(body).byteLength>500000)fail('Novartis feed exceeds reviewed size');
  if(/<!DOCTYPE|<!ENTITY/i.test(body)||XMLValidator.validate(body)!==true)fail('Invalid Novartis XML');
  let root;
  try{root=parser.parse(body).hexML;}catch{fail('Invalid Novartis XML');}
  if(!root||Object.keys(root).some(k=>!['head','body'].includes(k))||typeof root.head?.title!=='string'||
    root.head.title.trim().replace(/\s+/g,' ')!=='Novartis Pharma AG')fail('Novartis publisher identity changed');
  const releases=list(root.body?.press_releases?.press_release);
  if(!releases.length||releases.length>100)fail('Novartis listing size changed');
  const result=[],seen=new Set();
  for(const item of releases) {
    if(item['@_language']!=='en'||item['@_type']!=='5')continue;
    const id=item['@_id'],joint=item['@_joint_id'],title=item.headline,raw=item.published?.['@_date'],url=item.location?.['@_href'];
    if(!/^[1-9]\d{0,10}$/.test(id||'')||!/^[1-9]\d{0,10}$/.test(joint||'')||seen.has(joint))continue;
    if(typeof title!=='string'||title.trim().length<8||title.trim().length>500||/[<>\x00-\x1f\x7f]/.test(title))continue;
    if(typeof raw!=='string'||!stamp.test(raw)||!Number.isFinite(Date.parse(raw+'Z'))||new Date(raw+'Z').toISOString()!==raw+'.000Z')continue;
    const location=typeof url==='string'&&url.match(exactLocation);
    if(!location||location[1]!==joint)continue;
    seen.add(joint);
    result.push({title:title.trim(),published_at:raw+'.000Z',canonical_url:url,external_id:'novartis-hexml-'+joint,publication_date_raw:raw});
  }
  if(!result.length)fail('No reviewed Novartis releases');
  return result.sort((a,b)=>b.published_at.localeCompare(a.published_at)||a.external_id.localeCompare(b.external_id)).slice(0,8);
}

export const HEX_VERSION='novartis-global-hexml-v1';
const ref=recovery.sources.find(s=>s.registry_key==='novartis-global-hexml');
export async function novartisIndex(source,state,env,{request,record}) {
  const c=source.config;
  if(source.registry_key!==ref.registry_key || source.url!==ref.url || source.adapter!=='public_index' ||
      source.source_type!=='newsroom' || c.company_identity?.canonical_slug!=='novartis' ||
      c.query_version!==HEX_VERSION || c.official_index_verified!==true || c.collection_mode!=='index_metadata' ||
      c.request_interval_seconds!==3 || c.collection_mode_review?.index_url!==ref.url ||
      c.collection_mode_review?.validated_index_sha256!==ref.config.index_observation.body_sha256)
    fail('Unreviewed Novartis source');
  const response=await request(ref.url,['www.feeds.novartis.com'],env,
    {Accept:'application/xml,text/xml'},{allow_redirects:false});
  if(response.url!==ref.url || response.status!==200)fail('Unexpected Novartis response');
  const entries=novartisRows(response.body),records=[];
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(response.body));
  const index_content_hash=Array.from(new Uint8Array(hash),b=>b.toString(16).padStart(2,'0')).join('');
  const index_fetched_at=new Date(env.NOW?.()??Date.now()).toISOString();
  for (const {publication_date_raw,...entry} of entries) {
    const row=await record(source,{...entry,content_text:''},{format:'official_index',content_level:'index_metadata',
      fulltext_status:'not_fetched',index_url:ref.url,index_fetched_at,index_content_hash,classification_scope:'title_only',
      title_basis:'publisher_headline',publication_date_raw:publication_date_raw+'Z',publication_date_precision:'second',
      source_company_id:source.company_id},state,response);
    if(row)records.push(row);
  }
  return {done:true,state:{...state,query_version:HEX_VERSION,collection_mode:'index_metadata',card_count:entries.length,
    retrieved_total:entries.length,matched_total:records.length,bytes_total:response.bytes},records,response};
}
