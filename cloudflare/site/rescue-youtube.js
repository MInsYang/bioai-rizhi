/** Storage adapter for the existing authenticated WebSub implementation. No SQL is executed. */
const HOUR=3600000;
const channelID=value=>/^UC[\w-]{22}$/.test(value||'');
const eligible=s=>s?.verified===true&&s.enabled===true&&s.adapter==='youtube_websub'&&s.platform==='YouTube'&&s.source_type==='social'&&s.config?.collection_mode==='index_metadata'&&channelID(s.account_id);
const timestamp=value=>value==null?NaN:Date.parse(value);
const leased=(s,now)=>timestamp(s.config?.lease_until)>now;
const copy=s=>({...s,config:{...s.config}});
const iso=value=>new Date(value).toISOString();
const arr=value=>Array.isArray(value)?value:[];

async function publicRecord(row,source,now) {
  const p=row.raw_payload||{};
  if(!/^[\w-]{11}$/.test(row.external_id||'')||row.canonical_url!=='https://www.youtube.com/watch?v='+row.external_id||
    typeof row.title!=='string'||!row.title.trim()||row.title.length>500||row.content_text!==''||
    !Number.isFinite(timestamp(row.published_at))||timestamp(row.published_at)>now+300000||p.format!=='official_index'||p.content_level!=='index_metadata'||p.fulltext_status!=='not_fetched')throw new Error('Invalid authenticated video projection');
  const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(row.canonical_url))),n=>n.toString(16).padStart(2,'0')).join('');
  // Stable custom UUID (version 8), independent of redelivery, title changes and source ordering.
  const id=digest.slice(0,8)+'-'+digest.slice(8,12)+'-8'+digest.slice(13,16)+'-'+((parseInt(digest[16],16)&3)|8).toString(16)+digest.slice(17,20)+'-'+digest.slice(20,32);
  return {id,_key:'url:'+row.canonical_url,_listed:false,_focused:false,_digest:false,_academic:false,
    title:row.title,canonical_url:row.canonical_url,external_id:row.external_id,content_text:'',excerpt:'',
    published_at:row.published_at,fetched_at:iso(now),content_hash:row.content_hash,
    source_name:source.name,source_type:source.source_type,registry_key:source.registry_key,
    company_slug:source.company_slug??null,company_name:source.company_name??source.name_zh??null,company_name_en:source.company_name_en??source.name_en??null,
    content_level:'index_metadata',fulltext_status:'not_fetched',academic:null,
    provenance:Object.fromEntries(['format','index_url','index_fetched_at','index_content_hash','publication_date_raw','publication_date_precision'].map(k=>[k,typeof p[k]==='string'?p[k]:null])),
    classification:p.classification??null,industry_classification:p.industry_classification??null};
}

/** Pass the returned object to renewChannels(sql, env) and youtubeCallback(request, env, sql).
 * store.list/put and accept are synchronous, so lease/revocation checks and insertion
 * have no await boundary between them. Hub signatures, bounds and XML remain in youtube.js.
 */
export function rescueYoutube(store,accept) {
  if(typeof store?.list!=='function'||typeof store?.put!=='function'||typeof accept!=='function')throw new TypeError('Synchronous channel store and accept required');
  const channels=()=>arr(store.list('channel'));
  const save=s=>store.put('channel',s.id,s);
  return {async query(statement,params=[]) {
    const now=Date.now();
    if(statement.includes('WITH due AS')&&statement.includes('websub_requested_at')) {
      const due=channels().filter(s=>eligible(s)&&(s.next_poll_at==null||timestamp(s.next_poll_at)<=now))
        .sort((a,b)=>(a.next_poll_at==null?-Infinity:timestamp(a.next_poll_at))-(b.next_poll_at==null?-Infinity:timestamp(b.next_poll_at))||String(a.id).localeCompare(String(b.id))).slice(0,10);
      for(const source of due){const s=copy(source);s.next_poll_at=iso(now+HOUR);Object.assign(s.config,{websub_requested_at:iso(now),websub_status:leased(s,now)?'renewing':'pending',cloud_runtime_enabled:leased(s,now)});save(s);}
      return due.map(s=>({id:s.id,account_id:s.account_id}));
    }
    if(statement.includes("'websub_status','confirmed'")) {
      const [account,lease]=params,rows=channels().filter(s=>eligible(s)&&s.account_id===account);
      if(rows.length!==1||!Number.isInteger(lease)||lease<60||lease>31536000)return [];
      const s=copy(rows[0]);
      if(!['pending','renewing'].includes(s.config.websub_status)||!(timestamp(s.config.websub_requested_at)>now-HOUR))return [];
      s.next_poll_at=iso(now+Math.floor(lease*0.65)*1000);s.consecutive_failures=0;s.last_error=null;
      Object.assign(s.config,{websub_status:'confirmed',lease_until:iso(now+lease*1000),confirmed_at:iso(now),cloud_runtime_enabled:true,integration_status:'implemented'});save(s);return [{id:s.id}];
    }
    if(statement.startsWith('SELECT id,url,config FROM sources WHERE account_id=$1')) {
      return channels().filter(s=>eligible(s)&&s.account_id===params[0]&&leased(s,now)).map(copy);
    }
    if(statement.includes('RETURNING ingestion_store_records')) {
      const [sourceId,account,json]=params,initial=channels().find(s=>s.id===sourceId);
      if(!initial)return [];
      const raw=JSON.parse(json);if(!Array.isArray(raw)||raw.length>20)throw new Error('Invalid notification size');
      const records=await Promise.all(raw.map(r=>publicRecord(r,initial,now)));
      // Hashing yields; re-read after it and do not yield between this check, accept and save.
      const current=channels().filter(s=>eligible(s)&&s.account_id===account);
      if(current.length!==1||current[0].id!==sourceId||!leased(current[0],Date.now()))return [];
      const s=copy(current[0]);
      const inserted=accept(s,records);
      if(!Number.isSafeInteger(inserted)||inserted<0||inserted>records.length)throw new Error('Synchronous accept must return an inserted count');
      s.last_success_at=iso(Date.now());s.consecutive_failures=0;s.last_error=null;save(s);return [{inserted}];
    }
    if(statement.includes('consecutive_failures=consecutive_failures+1')&&statement.includes('websub_status')) {
      const s=channels().find(s=>s.id===params[0]);if(!eligible(s)||!['pending','renewing'].includes(s.config.websub_status))return [];
      const updated=copy(s);updated.consecutive_failures=Number(updated.consecutive_failures||0)+1;updated.last_error=params[1];updated.next_poll_at=iso(now+3*HOUR);save(updated);return [];
    }
    throw new Error('Unsupported WebSub storage operation');
  }};
}
