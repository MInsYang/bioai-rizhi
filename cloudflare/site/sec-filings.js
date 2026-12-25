import recovery from '../../docs/bootstrap/bioai_source_recovery_20261225_v1.json' with {type:'json'};
// Public filings only. Never infer funding, clinical results or a partnership
// from a form code. The company-keyed list pins the issuer, not a name search.
import registry from '../../docs/bootstrap/bioai_sec_issuers_v1.json' with {type:'json'};
export const SEC_VERSION='sec-submissions-2026-12-v1';
const issuers=new Map([...registry.issuers,...recovery.issuers].map(r=>['sec-'+r.company_slug,r]));
const reject=msg=>{throw Object.assign(new Error(msg),{permanent:true});};
const forms=/^(?:8-K|6-K|10-K|10-Q|20-F|40-F|S-1|F-1|S-3|F-3|S-3ASR|F-3ASR|424B[1-5])(?:\/A)?$/;
export function filingRows(data,issuer) {
  if(String(data?.cik).padStart(10,'0')!==issuer.cik || !Array.isArray(data.tickers) ||
    !data.tickers.includes(issuer.ticker) || data.name!==issuer.issuer) reject('SEC issuer identity changed');
  const recent=data.filings?.recent;
  if(!Array.isArray(recent?.accessionNumber) || !['form','filingDate','primaryDocument'].every(k=>
    Array.isArray(recent[k]) && recent[k].length===recent.accessionNumber.length)) reject('Invalid SEC submissions list');
  const items=[],seen=new Set();
  for (const [i,accession] of recent.accessionNumber.entries()) {
    const form=recent.form[i],day=recent.filingDate[i],doc=recent.primaryDocument[i];
    if(!forms.test(form) || seen.has(accession)) continue;
    if(!/^\d{10}-\d{2}-\d{6}$/.test(accession) || !/^\d{4}-\d{2}-\d{2}$/.test(day) ||
       !Number.isFinite(Date.parse(day)) || new Date(day).toISOString().slice(0,10)!==day ||
       !/^[a-z0-9_-][a-z0-9_.-]{0,190}\.html?$/i.test(doc)) continue;
    seen.add(accession);
    const url='https://www.sec.gov/Archives/edgar/data/'+Number(issuer.cik)+'/'+accession.replaceAll('-','')+'/'+doc;
    items.push({canonical_url:url,external_id:accession,published_at:day+'T00:00:00.000Z',
      title:issuer.issuer+' · SEC Form '+form+' · '+day,content_text:''});
    if(items.length===8) break;
  }
  if(!items.length) reject('No attributable SEC filings in current response');
  return items;
}
export async function filings(source,state,env,{request,record}) {
  const issuer=issuers.get(source.registry_key),cfg=source.config;
  if(!issuer || issuer.url!==source.url || cfg.company_identity?.canonical_slug!==issuer.company_slug ||
    cfg.query_version!==SEC_VERSION || cfg.issuer_cik!==issuer.cik || cfg.issuer_ticker!==issuer.ticker ||
    cfg.collection_mode!=='index_metadata' || !cfg.official_index_verified || !Number.isFinite(cfg.request_interval_seconds) || cfg.request_interval_seconds<2 ||
    source.source_type!=='regulatory_filing' || source.adapter!=='public_index') reject('Unreviewed SEC source');
  const response=await request(issuer.url,['data.sec.gov'],env,{
    'User-Agent':'BioAI Daily researchub@wxinsight.freeqiye.com',Accept:'application/json'
  },{allow_redirects:false});
  if(response.url!==issuer.url || response.status!==200) reject('Unexpected SEC response');
  const items=filingRows(JSON.parse(response.body),issuer),records=[];
  const index_content_hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(response.body))),b=>b.toString(16).padStart(2,'0')).join('');
  const index_fetched_at=new Date(env.NOW?.()??Date.now()).toISOString();
  for (const row of items) {
    const r=await record(source,row,{format:'official_index',content_level:'index_metadata',fulltext_status:'not_fetched',
      index_url:issuer.url,index_fetched_at,index_content_hash,classification_scope:'title_only',title_basis:'issuer_form_filing_date',
      publication_date_raw:row.published_at.slice(0,10),publication_date_precision:'date',source_company_id:source.company_id},state,response);
    if(r)records.push(r);
  }
  return {done:true,state:{...state,query_version:SEC_VERSION,collection_mode:'index_metadata',card_count:items.length,
    retrieved_total:items.length,matched_total:records.length,bytes_total:response.bytes},records,response};
}
