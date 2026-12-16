// Publisher-initiated notifications only. No profile scraping or feed polling.
import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { classify } from './topics.js';
import { classifyIndustry } from './industry.js';

const hub = 'https://pubsubhubbub.appspot.com/subscribe';
const topic = id => 'https://www.youtube.com/xml/feeds/videos.xml?channel_id=' + id;
const validID = id => /^UC[\w-]{22}$/.test(id);
const reply = (status, text='') => new Response(text || null,{status,headers:{'Content-Type':'text/plain;charset=utf-8','Cache-Control':'no-store'}});
const bytes = x => new TextEncoder().encode(x);
const hex = x => Array.from(new Uint8Array(x),n=>n.toString(16).padStart(2,'0')).join('');
const key = (secret, hash) => crypto.subtle.importKey('raw',bytes(secret),{name:'HMAC',hash},false,['sign','verify']);
async function derive(env, id, scope) {
  if (!env.WEBSUB_SIGNING_KEY || env.WEBSUB_SIGNING_KEY.length < 32) throw Error('WebSub is not configured');
  const master=await key(env.WEBSUB_SIGNING_KEY,'SHA-256');
  return hex(await crypto.subtle.sign('HMAC',master,bytes('youtube/'+scope+'/'+id)));
}
const eligible = "adapter='youtube_websub' AND platform='YouTube' AND source_type='social' AND verified AND enabled AND config->>'collection_mode'='index_metadata'";
const validLease = "COALESCE((config->>'lease_until')::timestamptz,'epoch')>now()";

// Keep requests below Workers' subrequest budget. A short reservation prevents
// overlapping schedule/manual runs. HTTP 202 alone never activates a source.
export async function renewChannels(sql,env) {
  if(!env.WEBSUB_SIGNING_KEY)return {requested:0,accepted:0};
  const origin = new URL(env.SITE_ORIGIN);
  if(origin.origin!=='https://bioai-rizhi.pages.dev')throw Error('Invalid callback origin');
  const rows=await sql.query(`WITH due AS (
    SELECT id FROM sources WHERE ${eligible} AND COALESCE(next_poll_at,'epoch')<=now()
    ORDER BY next_poll_at NULLS FIRST,id LIMIT 10 FOR UPDATE SKIP LOCKED
  )
  UPDATE sources s SET next_poll_at=now()+interval '1 hour',
   config=s.config||jsonb_build_object('websub_requested_at',now(),'websub_status',
    CASE WHEN ${validLease} THEN 'renewing' ELSE 'pending' END,
    'cloud_runtime_enabled',(${validLease}))
   FROM due WHERE due.id=s.id RETURNING s.account_id,s.id`);
  let accepted=0;
  for(const src of rows) {
    const id=src.account_id;
    if(!validID(id))continue;
    const callback=origin.origin+'/api/youtube/'+id+'/'+await derive(env,id,'callback');
    const form=new URLSearchParams({'hub.mode':'subscribe','hub.topic':topic(id),'hub.callback':callback,
      'hub.verify':'async','hub.secret':await derive(env,id,'content'),'hub.lease_seconds':'432000'});
    let status=0;
    try {
      const res=await (env.FETCH||fetch)(hub,{method:'POST',redirect:'manual',signal:AbortSignal.timeout(8000),
        headers:{'Content-Type':'application/x-www-form-urlencoded'},body:form.toString()});
      status=res.status;
      if(res.ok)accepted++;
      await res.body?.cancel();
    } catch { /* Retry an unconfirmed request only on the next scheduled pass. */ }
    if(status<200||status>=300)await sql.query(`UPDATE sources SET consecutive_failures=consecutive_failures+1,
      last_error=$2, next_poll_at=now()+interval '3 hours' WHERE id=$1 AND ${eligible} AND config->>'websub_status' IN ('pending','renewing')`,
      [src.id,'YouTube hub subscription failed ('+status+')']);
  }
  return {requested:rows.length,accepted};
}

async function readLimited(request) {
  if(!request.body || Number(request.headers.get('content-length'))>131072)return null;
  const reader=request.body.getReader(),buf=new Uint8Array(131072);
  let len=0;
  while(true) {
    const {done,value}=await reader.read();
    if(done)break;
    if(len+value.length>buf.length){await reader.cancel();return null;}
    buf.set(value,len);len+=value.length;
  }
  return buf.slice(0,len);
}

function validTimestamp(value) {
  if(typeof value!=='string' || !/^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) || !Number.isFinite(Date.parse(value)))return false;
  const day=value.slice(0,10);
  return new Date(day+'T00:00:00Z').toISOString().slice(0,10)===day;
}

export async function videoRecords(raw,id,source,now) {
  const xml=new TextDecoder('utf-8',{fatal:true}).decode(raw);
  if(/<!DOCTYPE|<!ENTITY/i.test(xml)||XMLValidator.validate(xml)!==true)throw Error('Unsupported Atom notification');
  const feed=new XMLParser({parseTagValue:false,processEntities:true,ignoreAttributes:false}).parse(xml).feed;
  if(!feed)throw Error('Expected Atom');
  const entries=[].concat(feed.entry||[]);
  if(entries.length>20 || (!entries.length && !feed['at:deleted-entry']))throw Error('Unexpected notification size');
  const records=[];
  const index_content_hash=hex(await crypto.subtle.digest('SHA-256',raw));
  for(const entry of entries) {
    const video=entry['yt:videoId'],title=typeof entry.title==='string'?entry.title.trim():'';
    if(entry['yt:channelId']!==id || !/^[a-zA-Z0-9_-]{11}$/.test(video) || !title || title.length>500 ||
       !validTimestamp(entry.published) ||
       Date.parse(entry.published)>now+300000)throw Error('Invalid channel or video identity');
    const url='https://www.youtube.com/watch?v='+video;
    const published=new Date(entry.published).toISOString();
    const digest=hex(await crypto.subtle.digest('SHA-256',bytes(JSON.stringify([url,title,published]))));
    records.push({title,external_id:video,canonical_url:url,content_text:'',published_at:published,content_hash:digest,
      raw_payload:{format:'official_index',content_level:'index_metadata',fulltext_status:'not_fetched',
        index_url:source.url,index_fetched_at:new Date(now).toISOString(),index_content_hash,
        publication_date_raw:entry.published,publication_date_precision:'timestamp',
        classification:{...classify(title,''),input_scope:'title_only'},
        industry_classification:{...classifyIndustry(title,'',source.config),input_scope:'title_only'},
        retrieval:{adapter:'youtube_websub',channel_id:id,request_scope:'signed_atom_notification'}}});
  }
  return records;
}

export async function youtubeCallback(request,env,sql) {
  const url=new URL(request.url),p=url.searchParams;
  const match=url.pathname.match(/^\/api\/youtube\/(UC[\w-]{22})\/([a-f0-9]{64})$/);
  if(!match||!env.WEBSUB_SIGNING_KEY||match[2]!==await derive(env,match[1],'callback'))return reply(404);
  const id=match[1];
  if(request.method==='GET') {
    const challenge=p.get('hub.challenge')||'', lease=Number(p.get('hub.lease_seconds'));
    if(p.get('hub.mode')!=='subscribe'||p.get('hub.topic')!==topic(id)||!challenge||challenge.length>1024||
       !Number.isInteger(lease)||lease<60||lease>31536000)return reply(400);
    const updated=await sql.query(`UPDATE sources SET next_poll_at=now()+make_interval(secs=>floor($2::float8*0.65)),
      config=config||jsonb_build_object('websub_status','confirmed','lease_until',now()+make_interval(secs=>$2::float8),
      'confirmed_at',now(),'cloud_runtime_enabled',true,'integration_status','implemented'),
      consecutive_failures=0,last_error=NULL WHERE account_id=$1 AND ${eligible}
      AND (SELECT count(*) FROM sources WHERE account_id=$1 AND ${eligible})=1
      AND config->>'websub_status' IN ('pending','renewing') AND (config->>'websub_requested_at')::timestamptz>now()-interval '1 hour' RETURNING id`,[id,lease]);
    return updated.length===1?reply(200,challenge):reply(404);
  }
  if(request.method!=='POST')return reply(405);
  const signature=(request.headers.get('x-hub-signature-256')||request.headers.get('x-hub-signature')||'').match(/^(sha1|sha256)=([\da-f]+)$/i);
  if(!signature || signature[2].length!==(signature[1].toLowerCase()==='sha1'?40:64))return reply(403);
  const raw=await readLimited(request);
  if(!raw)return reply(413);
  const mac=await key(await derive(env,id,'content'),signature[2].length===40?'SHA-1':'SHA-256');
  if(!await crypto.subtle.verify('HMAC',mac,Uint8Array.from(signature[2].match(/../g),x=>parseInt(x,16)),raw))return reply(403);
  const rows=await sql.query(`SELECT id,url,config FROM sources WHERE account_id=$1 AND ${eligible} AND ${validLease}`,[id]);
  if(rows.length!==1)return reply(404);
  let records;
  try { records=await videoRecords(raw,id,rows[0],Date.now()); } catch {return reply(400);}
  // Recheck revocation in the same statement which stores the delivery.
  const saved=await sql.query(`UPDATE sources SET last_success_at=now(),consecutive_failures=0,last_error=NULL
    WHERE id=$1 AND account_id=$2 AND ${eligible} AND ${validLease}
    AND (SELECT count(*) FROM sources WHERE account_id=$2 AND ${eligible})=1
    RETURNING ingestion_store_records(id,NULL,$3::jsonb) AS inserted`,[rows[0].id,id,JSON.stringify(records)]);
  return reply(saved.length?204:404);
}
