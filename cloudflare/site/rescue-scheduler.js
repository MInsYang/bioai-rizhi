import {rescuePoll} from './rescue-poll.js';
const HOUR=3600000;
const iso=n=>new Date(n).toISOString();
const slotOf=n=>iso(n).slice(0,13);

// An alarm processes a few distinct hosts. Work is leased before any network I/O.
// A separate hourly cron can restart the alarm even after a failed invocation.
export function dispatchRecovery(store,now=Date.now()){
  const slot=slotOf(now);
  return store.transaction(()=>{
    const prior=store.get('tick',slot);if(prior)return prior;
    const due=store.exec("SELECT count(*) n FROM work WHERE due<=? AND slot IS NULL",now)[0].n;
    store.exec('UPDATE work SET slot=? WHERE due<=? AND slot IS NULL',slot,now);
    const tick={started_at:iso(now),status:'succeeded',jobs:due,sent:due,completed:0,pending:due,dead:0,finished_at:iso(Math.max(now,Date.now()))};
    store.put('tick',slot,tick);
    const o=store.get('overview','all');
    o.scheduler_last_dispatch_at=iso(now);
    o.scheduler_latest_run={scheduled_at:iso(now),trigger_kind:'cron',status:'succeeded',dispatched_count:due,started_at:tick.started_at,finished_at:tick.finished_at};
    store.put('overview','all',o);
    store.exec("DELETE FROM objects WHERE kind='tick' AND id<?",slotOf(now-35*24*HOUR));
    return tick;
  });
}
export function claimPages(store,now=Date.now(),count=4){
  return store.transaction(()=>{
    const jobs=[],hosts=new Set();
    for(const work of store.exec('SELECT * FROM work WHERE due<=? ORDER BY due,id LIMIT 20',now)){
      const source=store.get('poll',work.id);
      if(!source||!source.enabled||!source.verified)continue;
      const host=new URL(source.url).hostname;
      if(hosts.has(host)||store.get('host',host)?.until>now)continue;
      const lease=crypto.randomUUID();
      const slot=work.slot??slotOf(now);
      if(!work.slot){
        // A source may mature after this hour's initial dispatch.
        const tick=store.get('tick',slot);
        if(tick){
          tick.jobs++;tick.sent++;tick.pending++;
          store.put('tick',slot,tick);
        }
      }
      store.exec('UPDATE work SET lease=?,due=?,slot=? WHERE id=?',lease,now+120000,slot,work.id);
      store.put('host',host,{until:now+1000*Math.max(2,Number(source.config.request_interval_seconds)||2)});
      hosts.add(host);jobs.push({...work,lease,slot,source});
      if(jobs.length===count)break;
    }
    return jobs;
  });
}
function complete(store,work,page,error,now){
  const s=work.source,ok=!!page;
  return store.transaction(()=>{
    const active=store.exec('SELECT lease FROM work WHERE id=?',s.id)[0];
    if(active?.lease!==work.lease)return {status:'superseded'};
    const pub=store.get('source',s.id);
    if(!pub?.enabled||!pub.verified)throw Error('Disabled');
    let delay,reason=null;
    const attempts=ok?0:work.attempts+1;
    const terminal=!!error&&(error.permanent===true||attempts>=3);
    const done=terminal||page?.done;
    const inserted=ok?store.insert(s,page.records):0;
    const tick=store.get('tick',work.slot),hourly=Math.max(Number(s.ttl_hours)||1,1);
    if(ok){
      delay=done?hourly*HOUR:Math.max(2000,Number(s.config.request_interval_seconds||1)*1000);
      if(done){
        s.config={...s.config,...page.updates};s.etag=page.updates.etag;s.last_modified=page.updates.last_modified;
        s.last_success_at=pub.last_success_at=iso(now);
        pub.consecutive_failures=0;
        pub.raw_count=(pub.raw_count||0)+inserted+work.added;
        if(page.stats.registry?.items)pub.snapshot_count=page.stats.registry.items.length;
        store.put('poll',s.id,s);
        const o=store.get('overview','all');o.last_success_at=iso(now);store.put('overview','all',o);
      }
    }else{
      reason=Number.isInteger(error.http_status)?'http_'+error.http_status:
        /timeout/i.test(error.message)?'timeout':error.name==='RescuePollError'?'validation':'fetch_or_parse';
      if(terminal)pub.consecutive_failures=(pub.consecutive_failures||0)+1;
      delay=terminal?Math.max(hourly,Math.min(24,2**Math.min(5,pub.consecutive_failures)))*HOUR:attempts*60000;
      if(error.retry_after>0)delay=Math.max(delay,Math.min(86400,error.retry_after)*1000);
    }
    const due=now+delay;
    pub.next_poll_at=iso(due);
    if(done)store.put('source',s.id,pub);
    const checkpoint=ok?(page.checkpoint?JSON.stringify(page.checkpoint):null):work.checkpoint;
    store.exec(`UPDATE work SET lease=NULL,due=?,slot=?,attempts=?,checkpoint=?,finished=?,failure=?,pages=?,added=? WHERE id=?`,
      due,done?null:work.slot,done?0:attempts,checkpoint,done?now:work.finished,reason,done?0:work.pages+1,done?0:work.added+inserted,s.id);
    if(tick){
      if(done){tick[ok?'completed':'dead']++;tick.pending=Math.max(0,tick.pending-1);tick.last_finish=iso(now);}
      tick.added=(tick.added||0)+inserted;tick.pages=(tick.pages||0)+1;store.put('tick',work.slot,tick);
    }
    return {status:ok?(done?'success':'checkpoint'):reason,inserted};
  });
}
export async function runPages(store,env={},now=Date.now()){
  const jobs=claimPages(store,now);
  const results=await Promise.all(jobs.map(async job=>{
    let page,err;
    try{
      page=await rescuePoll(job.source,job.checkpoint?JSON.parse(job.checkpoint):null,{
        FETCH:env.FETCH,knownReleases:async id=>store.list('record').filter(r=>r.source_id===id&&r.published_at&&/^elix-tech\/kmol:\d+$/.test(r.external_id||''))
          .sort((a,b)=>Date.parse(b.published_at)-Date.parse(a.published_at)).slice(0,8)
      },now);
    }catch(e){err=e;}
    return complete(store,job,page,err,Date.now());
  }));
  return results;
}
export async function scheduleNext(store,now=Date.now(),replaceWatchdog=false){
  const due=store.exec('SELECT min(due) first_due FROM work')[0]?.first_due;
  if(!due)return;
  // A slot can mature between dispatcher ticks. Start the slot first.
  const next=Math.max(now+2500,Math.min(due,now+HOUR));
  const current=await store.storage.getAlarm();
  if(replaceWatchdog||current===null||current>next||current<now)await store.storage.setAlarm(next);
}
