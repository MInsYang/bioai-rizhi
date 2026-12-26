import {archiveReader} from './rescue-archive.js';
import {routeRecovery,scheduleRecovery} from './rescue.js';
export {BioaiLibrary} from './rescue.js';
import { REVIEW_CRON, runReview, readReviews } from './reviews.js';
import { database } from './db.js';
import { apiRead, handleApi } from './api.js';
import { dispatch, consume } from './ingestion.js';
import { renewChannels, youtubeCallback } from './youtube.js';
import { handleMcp } from './mcp.js';
import { publication } from './publication.js';
import { candidateApi } from './candidates.js';
import { handleTelemetry, handleAdminAnalytics, recordMcpExecution } from './analytics.js';
import { LANGUAGES, requestLanguage, ownedText, localizedPublicError } from './locales.js';

const json = (data, status=200, headers={}) => Response.json(data,{status,headers:{'Cache-Control':'no-store',...headers}});
async function admin(request, env) {
  const expected=env.ADMIN_TOKEN || '', supplied=request.headers.get('authorization')?.replace(/^Bearer /,'') || '';
  if(expected.length<32)return false;
  const digest=async value=>new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)));
  const [a,b]=await Promise.all([digest(expected),digest(supplied)]);let diff=0;
  for(let i=0;i<a.length;i++)diff|=a[i]^b[i];return diff===0;
}

function secure(response) {
  const result=new Response(response.body,response);
  result.headers.set('X-Content-Type-Options','nosniff');
  result.headers.set('Referrer-Policy','strict-origin-when-cross-origin');
  result.headers.set('X-Frame-Options','DENY');
  if(result.headers.get('content-type')?.includes('text/html'))result.headers.set('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
  return result;
}

export function createWorker(dbFactory=database) {
  return {
    async fetch(request,env,ctx) {
      try {
        const url=new URL(request.url), path=url.pathname;
        if(path.startsWith('/internal/') && !(await admin(request,env)) && !(await archiveReader(request)))return json({detail:'Admin token required'},401);
        if((path.startsWith('/api/admin/reviews') || path.startsWith('/api/admin/candidates') || path.startsWith('/api/admin/analytics')) && !(await admin(request,env)))return json({detail:'Admin token required'},401);
        if(path.startsWith('/api/') && env.API_RATE_LIMITER){
          const check=await env.API_RATE_LIMITER.limit({key:request.headers.get('cf-connecting-ip') || 'unknown'});
          if(!check.success)return new Response(LANGUAGES.includes(url.searchParams.get('lang')) ? ownedText('请求过于频繁，请稍后重试。',requestLanguage(request)) : 'Too many requests',{status:429,headers:{'Retry-After':'60'}});
        }
        if(path==='/indexnow-key.txt') {
          if(!/^[a-zA-Z0-9-]{8,128}$/.test(env.INDEXNOW_KEY || ''))return json({detail:'Not found'},404);
          if(!['GET','HEAD'].includes(request.method))return json({detail:'Use GET or HEAD'},405,{Allow:'GET, HEAD'});
          return secure(new Response(request.method==='HEAD' ? null : env.INDEXNOW_KEY,
            {headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}}));
        }
        // Static assets do not need a database connection.
        if(!path.startsWith('/api/') && !path.startsWith('/internal/') && path!='/mcp' && path!='/health' && !['/','/feed.xml','/robots.txt','/llms.txt','/sitemap.xml','/connect','/guides','/briefings'].includes(path) && !/^\/(topics|companies|records|events|digest|guides|sitemaps)\//.test(path))return secure(await env.ASSETS.fetch(request));
        if(path==='/api/config')return json({version:'3.3.0',github_url:env.GITHUB_URL || null,cadence_hours:1,daily_digest_time:'08:00',timezone:'Asia/Shanghai',mcp_url:(env.SITE_ORIGIN || url.origin)+'/mcp'});
        if(env.RECOVERY && (env.PUBLIC_BACKEND==='cloudflare-sqlite'||path.startsWith('/internal/recovery/'))){
          if(path.startsWith('/api/admin/')&&!(await admin(request,env)))return json({detail:'Admin token required'},401);
          return secure(await routeRecovery(request,env));
        }
        if(path.startsWith('/api/youtube/'))return secure(await youtubeCallback(request,env,dbFactory(env)));
        if(path==='/api/telemetry')return secure(await handleTelemetry(request,env,()=>dbFactory(env)));
        const sql=dbFactory(env), read=(p,params={})=>apiRead(p,params,sql);
        if(path==='/api/admin/reviews'){
          if(request.method!=='GET')return json({detail:'GET required'},405,{Allow:'GET'});
          return secure(json(await readReviews(sql)));
        }
        if(path==='/internal/review' && request.method==='POST'){
          if(new Date().getUTCHours()>=16)return json({detail:'Wait for the 08:00 digest window'},409);
          return secure(json(await runReview(sql,env,'manual')));
        }
        if(path.startsWith('/api/admin/candidates')) {
          return secure(await candidateApi(request,sql));
        }
        if(path.startsWith('/api/admin/analytics'))return secure(await handleAdminAnalytics(request,sql));
        if(path==='/mcp')return secure(await handleMcp(request,env,ctx,read,
          execution=>recordMcpExecution(request,env,ctx,sql,execution)));
        if(path==='/health'){
          const rows=await sql.query('SELECT 1 AS ok');
          return json({database:rows[0].ok,version:'3.3.0',runtime:'cloudflare',cadence_hours:1});
        }
        if(path==='/internal/youtube' && request.method==='POST')return json(await renewChannels(sql,env));
        if(path==='/internal/dispatch' && request.method==='POST')return json(await dispatch(sql,env.INGEST_QUEUE,Date.now(),'manual'));
        if(path==='/internal/digest' && request.method==='POST')return json((await sql.query('SELECT generate_daily_digest(now()) AS digest'))[0]);
        if(path.startsWith('/internal/'))return json({detail:'Not found'},404);
        const published=await publication(request,env,sql,read);if(published)return secure(published);
        const api=await handleApi(request,env,sql);if(api)return secure(api);
        return json({detail:LANGUAGES.includes(url.searchParams.get('lang')) ? localizedPublicError('Not found',requestLanguage(request)) : 'Not found'},404);
      }catch(error){
        // Do not expose database URLs, request bodies or upstream raw errors publicly.
        const status=Number(error.status || error.statusCode);
        const url=new URL(request.url), publicRequest=!url.pathname.startsWith('/internal/') && !url.pathname.startsWith('/api/admin/');
        const explicit=LANGUAGES.includes(url.searchParams.get('lang'));
        if(status>=400 && status<500)return json({detail:publicRequest && explicit ? localizedPublicError(error.detail || error.message,requestLanguage(request)) : error.detail || error.message},status);
        console.error(JSON.stringify({event:'request_failed',name:error.name || 'Error'}));
        return json({detail:publicRequest && explicit ? ownedText('数据服务暂不可用，请稍后重试。',requestLanguage(request)) : '数据服务暂不可用，请稍后重试。'},503);
      }
    },
    async scheduled(controller,env,ctx) {
      if(env.RECOVERY && env.PUBLIC_BACKEND==='cloudflare-sqlite'){
        ctx.waitUntil(scheduleRecovery(env,controller));
        return;
      }
      const sql=dbFactory(env);
      if(controller.cron===REVIEW_CRON) {
        ctx.waitUntil(runReview(sql,env,'cron',controller.scheduledTime));
        return;
      }
      if(controller.cron==='0 0 * * *') {
        ctx.waitUntil(sql.query('SELECT generate_daily_digest($1::timestamptz)',[new Date(controller.scheduledTime).toISOString()]));
        // Analytics maintenance is independent of the digest and acquisition jobs.
        ctx.waitUntil(sql.query('SELECT cleanup_usage_analytics($1::timestamptz)',[new Date(controller.scheduledTime).toISOString()])
          .catch(()=>console.error(JSON.stringify({event:'analytics_cleanup_failed'}))));
      }
      else if(controller.cron==='7 * * * *') {
        // An independent attempt at 10:07 and 11:07 Beijing covers a missed
        // trigger or a database outage. It never sends a queue message itself.
        if([2,3].includes(new Date(controller.scheduledTime).getUTCHours()))
          ctx.waitUntil(runReview(sql,env,'catchup',controller.scheduledTime));
        ctx.waitUntil(dispatch(sql,env.INGEST_QUEUE,controller.scheduledTime));
        if(env.WEBSUB_SIGNING_KEY)ctx.waitUntil(renewChannels(sql,env));
        ctx.waitUntil(sql.query('SELECT propose_industry_candidates()'));
        // Retry the immutable daily selection on hourly ticks if 08:00 invocation failed.
        ctx.waitUntil(sql.query('SELECT generate_daily_digest($1::timestamptz)',[new Date(controller.scheduledTime).toISOString()]));
      }
    },
    async queue(batch,env) { await consume(batch,env,dbFactory(env)); },
  };
}
export default createWorker();
