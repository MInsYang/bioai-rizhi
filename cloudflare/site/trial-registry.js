import recovery from '../../docs/bootstrap/bioai_source_recovery_20261225_v1.json' with {type:'json'};
// A bounded directory snapshot, separate from the news/evidence/academic corpus.
// Use only the documented v2 public data API, with no contacts or results.
import spec from '../../docs/bootstrap/bioai_clinical_registry_v1.json' with {type:'json'};
export const TRIAL_VERSION='clinicaltrials-lead-sponsor-2026-12-v1';
const api='https://clinicaltrials.gov/api/v2/',hosts=['clinicaltrials.gov'];
const contracts=new Map([...spec.sources,...recovery.sources.filter(s=>s.source_type==='trial_registry')].map(s=>[s.registry_key,s]));
const invalid=message=>{throw Object.assign(new Error(message),{permanent:true});};
function day(s){
  return typeof s==='string' && /^20\d\d-\d\d-\d\d$/.test(s) && Number.isFinite(Date.parse(s)) &&
    new Date(s).toISOString().slice(0,10)===s;
}
export function trialTitles(data,sponsor) {
  if(!Array.isArray(data?.studies) || data.studies.length>20)invalid('Unexpected studies page');
  const items=[],seen=new Set();
  for(const study of data.studies) {
    const p=study?.protocolSection;
    if(p?.sponsorCollaboratorsModule?.leadSponsor?.name!==sponsor)continue;
    const {nctId:id,briefTitle:title}=p.identificationModule||{};
    const updated=p.statusModule?.lastUpdatePostDateStruct?.date;
    if(!/^NCT\d{8}$/.test(id) || seen.has(id) || !day(updated) || typeof title!=='string' ||
       !title.trim() || title.length>800 || /[\u0000-\u001f]/.test(title))continue;
    items.push({id,title,updated,url:'https://clinicaltrials.gov/study/'+id});seen.add(id);
    if(items.length===8)break;
  }
  // The last successful snapshot remains available with its original processing
  // date during a short outage. Never replace it with a challenge or schema drift.
  if(!items.length)invalid('No exact lead sponsor in current registry results');
  return items;
}
export async function trialRegistry(source,state,env,{request}) {
  const ref=contracts.get(source.registry_key),c=source.config;
  if(!ref || source.url!==ref.url || source.adapter!=='public_index' || source.source_type!=='trial_registry' ||
      c.collection_mode!=='registry_snapshot' || c.query_version!==TRIAL_VERSION ||
      c.company_identity?.canonical_slug!==ref.company_slug || c.lead_sponsor!==ref.config.lead_sponsor ||
      c.request_interval_seconds!==3) invalid('Unreviewed trial sponsor contract');
  const get=async url=>{
    const res=await request(url,hosts,env,{Accept:'application/json','User-Agent':'BioAI Daily researchub@wxinsight.freeqiye.com'},{allow_redirects:false});
    if(res.status!==200 || res.url!==url)invalid('Unreviewed trial registry response');
    return res;
  };
  const version=await get(api+'version');
  const stamp=JSON.parse(version.body)?.dataTimestamp;
  if(typeof stamp!=='string' || !day(stamp.slice(0,10)))invalid('Missing ClinicalTrials.gov processing date');
  await (env.SLEEP?env.SLEEP(3000):new Promise(resolve=>setTimeout(resolve,3000)));
  const response=await get(ref.url);
  const data=JSON.parse(response.body);
  const items=trialTitles(data,c.lead_sponsor);
  const registry={processed_on:stamp.slice(0,10),sponsor:c.lead_sponsor,items};
  return {done:true,state:{...state,query_version:TRIAL_VERSION,retrieved_total:data.studies.length,
    matched_total:items.length,bytes_total:version.bytes+response.bytes,registry},records:[],response};
}
