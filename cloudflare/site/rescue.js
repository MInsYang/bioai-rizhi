import {RescueStore} from './rescue-store.js';
import {dispatchRecovery,runPages,scheduleNext} from './rescue-scheduler.js';
import {rescueRead} from './rescue-api.js';
import {rescueAnalytics} from './rescue-analytics.js';
import {saveReview,readReview} from './rescue-review.js';
import {rescueYoutube} from './rescue-youtube.js';
import {renewChannels,youtubeCallback} from './youtube.js';
import {ApiError} from './api.js';
import {publication} from './publication.js';
import {handleAdminAnalytics,handleTelemetry,recordMcpExecution} from './analytics.js';
import {handleMcp} from './mcp.js';
import {measure,REVIEW_CRON} from './reviews.js';

const reply=(body,status=200)=>Response.json(body,{status,headers:{'Cache-Control':'no-store'}});
const iso=n=>new Date(n).toISOString();
const engine='cloudflare-sqlite';
const stub=env=>env.RECOVERY.get(env.RECOVERY.idFromName('bioai-public-v1'));
export const routeRecovery=(request,env)=>stub(env).fetch(request);
export async function scheduleRecovery(env,controller){
  const r=await stub(env).fetch('https://scheduler.invalid/__tick',{method:'POST',
    body:JSON.stringify({cron:controller.cron,at:controller.scheduledTime})});
  if(!r.ok)throw Error('Recovery scheduler unavailable');
  return r.json();
}

// No public route accepts a database name, SQL statement, cron expression or
// external fetch URL. The front Worker authenticates all internal/admin routes.
export class BioaiLibrary {
  constructor(ctx,env){
    this.ctx=ctx;this.env=env;
    this.store=new RescueStore(ctx.storage);
    this.yt=rescueYoutube(this.store,(s,rows)=>this.store.transaction(()=>this.store.insert(s,rows)));
  }
  async alarm(){
    if(!this.store.status())return;
    // A later retry is durable even when an external host times out.
    await this.ctx.storage.setAlarm(Date.now()+120000);
    this.store.digest();
    dispatchRecovery(this.store);
    await runPages(this.store,this.env);
    await scheduleNext(this.store,Date.now(),true);
  }
  async recoveryPoint(){
    const s=this.store,now=Date.now(),day=iso(now).slice(0,10);
    if(s.get('state','point')?.day===day)return;
    // Keep the bookmark private. No HTTP endpoint can invoke a restore.
    const bookmark=await s.storage.getCurrentBookmark();
    if(!bookmark)throw Error('No recovery point');
    s.transaction(()=>{
      s.put('bookmark',day,{bookmark,created:iso(now)});
      s.put('state','point',{day,created:iso(now)});
      s.exec("DELETE FROM objects WHERE kind='bookmark' AND id<?",iso(now-29*86400000).slice(0,10));
    });
  }
  async check(mode,at){
    await this.recoveryPoint().catch(()=>console.error('recovery_point_unavailable'));
    return saveReview(this.store,mode,at,await measure(this.env,at));
  }
  async tick(cron,at){
    const s=this.store;
    if(cron===REVIEW_CRON)return this.check('cron',at);
    if(!['7 * * * *','0 0 * * *'].includes(cron))throw Error('Unknown tick');
    s.digest(at);
    if(cron==='0 0 * * *'){
      (this.metrics??=rescueAnalytics(this.ctx.storage)).cleanup(at);
      await this.recoveryPoint();
      return {day:iso(at).slice(0,10)};
    }
    const tick=dispatchRecovery(s,at);
    await scheduleNext(s);
    await this.recoveryPoint().catch(()=>console.error('recovery_point_unavailable'));
    if(this.env.WEBSUB_SIGNING_KEY)this.ctx.waitUntil(renewChannels(this.yt,this.env));
    if([2,3].includes(new Date(at).getUTCHours())&&!s.get('review',iso(at).slice(0,10)))await this.check('catchup',at);
    return tick;
  }
  async bootstrap(request,path){
    const s=this.store;
    if(path==='/internal/recovery/archive'&&request.method==='GET'){
      const value=new URL(request.url).searchParams.get('offset');
      if(!/^(0|[1-9]\d{0,7})$/.test(value||''))return reply({},400);
      return reply(s.archive(Number(value)));
    }
    if(path==='/internal/recovery/status'&&request.method==='GET'){
      const stats=s.exec(`SELECT count(*) n,count(finished) completed,sum(finished IS NOT NULL AND failure IS NULL) succeeded,count(failure) problems,sum(lease IS NOT NULL) leased,
        sum(due<=?) ready,min(due) next,max(finished) latest FROM work`,Date.now())[0];
      const failures=s.exec('SELECT id,failure FROM work WHERE failure IS NOT NULL LIMIT 500').map(r=>({key:s.get('poll',r.id)?.registry_key,code:r.failure}));
      const recent=s.exec("SELECT data FROM objects WHERE kind='tick' ORDER BY id DESC LIMIT 4").map(r=>JSON.parse(r.data));
      const activated=Date.parse(s.status()?.activated_at);
      const added=s.list('record').filter(r=>Date.parse(r.fetched_at)>=activated);
      const intake={total:added.length,metadata:added.filter(x=>x.content_level==='index_metadata').length,
        focused:added.filter(x=>x._focused).length,eligible:added.filter(x=>x._focused&&x._digest).length,
        latest:added.filter(x=>x._focused).slice(-6).map(({id,title,registry_key,published_at})=>({id,title,registry_key,published_at}))};
      return reply({recovery_point_at:s.get('state','point')?.created??null,intake,active:s.status(),batches:s.exec('SELECT count(*) n FROM batches')[0].n,stats,failures,recent,alarm:await s.storage.getAlarm()});
    }
    if(request.method!=='POST'||!['/internal/recovery/batch','/internal/recovery/activate'].includes(path))return reply({detail:'Not found'},404);
    if(s.status())return reply({detail:'Sealed'},409);
    if(Number(request.headers.get('content-length')||0)>1500000)return reply({detail:'Batch too large'},413);
    const input=await request.json();
    if(path.endsWith('/batch')){
      const bytes=new TextEncoder().encode(JSON.stringify(input.items));
      if(bytes.length>1400000)return reply({detail:'Too large'},413);
      const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',bytes));
      if(Array.from(hash,x=>x.toString(16).padStart(2,'0')).join('')!==input.tag)return reply({detail:'Checksum mismatch'},422);
      return reply(s.stage(input));
    }
    const state=s.activate(input);
    dispatchRecovery(s,Date.now()+100);
    await scheduleNext(s);
    return reply(state);
  }
  async fetch(request){
    const u=new URL(request.url),path=u.pathname,s=this.store,env=this.env;
    try{
      if(path.startsWith('/internal/recovery/'))return await this.bootstrap(request,path);
      const active=s.status();
      if(!active)return reply({detail:'Recovery in progress'},503);
      if(path==='/__tick'&&u.hostname==='scheduler.invalid'&&request.method==='POST'){
        const {cron,at}=await request.json();return reply(await this.tick(cron,at));
      }
      if(path==='/health'){
        const overview=s.get('overview','all'),now=Date.now();
        const last=Date.parse(overview.last_success_at),alarm=await s.storage.getAlarm();
        const fresh=Number.isFinite(last)&&last<=now+60000&&now-last<3*3600000&&alarm!==null&&alarm>=now-300000;
        const point=s.get('state','point');
        return reply({database:1,runtime:'cloudflare',engine,version:'3.3.1',cadence_hours:1,
          postgresql:'suspended',snapshot_at:active.snapshot_at,activated_at:active.activated_at,
          poll_sources:active.counts.poll,subscription_sources:active.counts.channel,
          latest_poll_finished:overview.last_success_at,latest_success_at:overview.last_success_at,
          recovery_point_at:point?.created??null,latest_dispatch_at:overview.scheduler_last_dispatch_at,
          digest_date:s.get('digest',iso(Date.now()).slice(0,10))?.digest_date??null,alarm,fresh},fresh?200:503);
      }
      if(path==='/internal/review'&&request.method==='POST'){
        if(new Date().getUTCHours()>=16)return reply({detail:'Wait for the 08:00 digest window'},409);
        return reply(await this.check('manual',Date.now()));
      }
      if(path==='/internal/dispatch'&&request.method==='POST'){
        await scheduleNext(s);return reply({engine,alarm:await s.storage.getAlarm()});
      }
      if(path==='/internal/digest'&&request.method==='POST')return reply({digest:s.digest()});
      if(path.startsWith('/internal/'))return reply({detail:'Not found'},404);
      if(path==='/api/admin/reviews')return request.method==='GET'?reply(readReview(s)):reply({detail:'GET required'},405);
      if(path.startsWith('/api/youtube/'))return await youtubeCallback(request,env,this.yt);
      const metrics=()=>this.metrics??=rescueAnalytics(this.ctx.storage);
      if(path==='/api/telemetry')return await handleTelemetry(request,env,metrics);
      if(path==='/api/admin/analytics')return await handleAdminAnalytics(request,metrics());
      if(path.startsWith('/api/admin/'))return reply({detail:'主库暂停期间仅开放自动复查和访问统计，审核写入暂时停用。'},503);
      const read=(p,params={})=>rescueRead(p,params,s);
      if(path==='/mcp')return await handleMcp(request,env,this.ctx,read,
        execution=>recordMcpExecution(request,env,this.ctx,metrics(),execution));
      const rendered=await publication(request,env,{rescue:s},read);
      if(rendered)return rendered;
      if(request.method!=='GET')return reply({detail:'GET required'},405);
      const body=await read(path,u.searchParams);
      return body===null?reply({detail:'Not found'},404):reply(body);
    }catch(e){
      if(e instanceof ApiError)return reply({detail:e.detail},e.status);
      const code=/^(?:Incomplete recovery|Invalid or duplicate row|Sequence conflict|Invalid batch)$/.test(e.message)?e.message:'Service temporarily unavailable';
      console.error(JSON.stringify({event:'recovery_error',name:e.name,code}));
      return reply({detail:code},503);
    }
  }
}
