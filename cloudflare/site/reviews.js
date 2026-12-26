import {getDigest} from './publication.js';
import {snapshotSQL,publicationArgs} from './review-snapshot.js';

export const REVIEW_CRON='35 1 * * *'; // 09:35 Beijing, independent of the ingestion queue.
const HOUR=3600000, DAY=24*HOUR;
const date=ms=>new Date(ms).toISOString().slice(0,10);
const validCount=n=>Number.isSafeInteger(n)&&n>=0;
const tracked=['ctgov-biontech','sec-biontech','sec-novartis','novartis-global-hexml',
  'section-tenk-genomics-e39cff0c9b','software-elix','section-biontech-ba69199e13',
  'section-novartis-87643f876e','section-novartis-d0124964c6'];
const required=tracked.slice(0,6);
const latestExpected=now=>date(now-95*60000);
const fallback={account:null,queue:null};
const query=`SELECT queueId, actionType, SUM(numBillableOperations) AS num
FROM events.queuesMessages WHERE timestamp >= $start AND timestamp < $end
GROUP BY queueId, actionType LIMIT 1000`;

// Analytics SQL supplies the account scope. Never aggregate a possibly truncated
// response, infer zero from missing telemetry, or use backlog as a daily count.
export async function usage(env,start,end) {
  const result=await env.ANALYTICS_SQL.query({query,params:{start:new Date(start).toISOString(),end:new Date(end).toISOString()}});
  const rows=result?.data;
  if(!Array.isArray(rows)||!rows.length||rows.length>=1000||result.rows!==rows.length)return fallback;
  let account=0,queue=null;
  for(const row of rows){
    if(!row?.queueId||!validCount(row.num))return fallback;
    account+=row.num;
    if(row.queueId===env.INGEST_QUEUE_ID)queue=(queue??0)+row.num;
  }
  return {account,queue};
}

async function backlog(env,now) {
  const metrics=await env.INGEST_QUEUE.metrics();
  const count=metrics.backlogCount,stamp=metrics.oldestMessageTimestamp;
  if(!validCount(count))return {};
  const oldest=stamp instanceof Date?stamp.valueOf():stamp;
  return {backlog:count,oldest_seconds:!count?0:validCount(oldest)&&oldest>0?Math.max(0,Math.floor((now-oldest)/1000)):null};
}

export async function measure(env,now){
  const cutoff=Date.parse(date(now));
  const [prior,today,current]=await Promise.all([
    usage(env,cutoff-DAY,cutoff).catch(()=>fallback),usage(env,cutoff,now).catch(()=>fallback),
    backlog(env,now).catch(()=>({}))]);
  return {limit:10000,account_yesterday:prior.account,queue_yesterday:prior.queue,
    account_today:today.account,queue_today:today.queue,backlog:null,oldest_seconds:null,...current};
}

export function assess({queue:q,dispatch:d,digest:g,sources:s,content},now) {
  const errors=[],warnings=[];
  if(!d.last_cron || now-Date.parse(d.last_cron)>3*HOUR)errors.push('最近 3 小时未见成功的自动派发。');
  if(d.quota_hit)warnings.push('07:07 派发触及免费额度。'+(d.jobs>0&&d.completed===d.jobs?'该时段的任务后来已全部完成。':'请核对待处理任务。'));
  else if(d.status!=='succeeded')warnings.push('07:07 派发未成功，请核对任务完成情况。');
  if(d.failed_24h>(d.status==='failed'?1:0))warnings.push('近 24 小时还有其他派发失败记录。');
  if(d.dead||d.pending||d.expired)errors.push('07 时段仍有未完成或失败任务，或存在超时租约。');
  if(!g.generated_at)errors.push('未找到当天 08:00 日报。');
  else if(g.selected===0){
    if(g.eligible)warnings.push('当前有符合条件的记录，日报生成时未选入。请核对入库时间和来源状态。');
    else if(g.unique>0&&g.unique===g.index_only)warnings.push('本期只有标题与链接，没有可选入日报的正文或论文摘要。');
    else if(!g.with_text)warnings.push('本期没有新增可用的正文或摘要，请核对采集和去重。');
    else warnings.push('本期有正文或摘要，但没有通过全部主题和期刊筛选的记录。');
  } else if(!g.public)warnings.push('日报已选入记录，但当前没有可公开的原文。');
  for(const [key,name] of [['industry','行业原文'],['academic','重点期刊论文']]){
    const desk=content?.[key];
    if(desk && (!desk.last_fetched || now-Date.parse(desk.last_fetched)>=3*DAY))
      warnings.push(`${name}近 72 小时无新增公开记录，请核对来源更新和筛选情况。`);
  }
  if(!s.total)errors.push('未找到已启用的云端来源。');
  if(s.alerts)warnings.push('有来源抓取失败、更新超期或订阅到期，请查看来源状态。');
  if(s.missing)warnings.push('重点监测的采集渠道中有未启用或缺失的来源。');
  if([q.account_yesterday,q.queue_yesterday,q.account_today,q.queue_today,q.backlog].some(v=>!validCount(v)))
    warnings.push('部分 Cloudflare 读数暂不可用，未将缺失值计为零。');
  if(q.account_yesterday>=q.limit)warnings.push('前一 UTC 日的账号操作数已达到免费额度。');
  if(q.account_today>=q.limit*.9)warnings.push('当前 UTC 日已用掉至少九成免费额度。');
  if(q.oldest_seconds>1800||(q.backlog>0&&q.oldest_seconds==null))warnings.push('队列有等待时间过长或无法确定等待时长的消息。');
  return {status:errors.length?'error':warnings.length?'warning':'ok',issues:[...errors,...warnings]};
}

export async function runReview(sql,env,mode,now=Date.now()) {
  const day=date(now+8*HOUR),checked_at=new Date(now).toISOString();
  if(day!==date(now))throw new Error('Review requires the current Beijing digest window to be closed');
  if(mode==='catchup'){
    const [existing]=await sql.query('SELECT report FROM daily_cloud_reviews WHERE review_day=$1::date',[day]);
    if(existing)return existing.report;
  }
  const [[snapshot],digest,queue]=await Promise.all([
    sql.query(snapshotSQL,[day,checked_at,tracked,required,...publicationArgs]),
    getDigest(sql,day),measure(env,now)]);
  if(!validCount(snapshot?.dispatch?.jobs)||!validCount(snapshot?.digest?.raw)||!validCount(snapshot?.sources?.total))
    throw new Error('Review snapshot unavailable');
  if(queue.queue_yesterday==null||queue.queue_today==null)Object.assign(queue,snapshot.estimate);
  const body={day,checked_at,mode,queue,dispatch:snapshot.dispatch,sources:snapshot.sources,content:snapshot.content,
    digest:{...snapshot.digest,generated_at:digest?.generated_at??null,selected:digest?.original_selection_count??null,
      public:digest?.total_records??null}};
  const report={...body,...assess(body,now)};
  // A manual probe or catch-up cannot overwrite a scheduled snapshot. Only
  // complete aggregates are persisted, never tokens, article bodies or errors.
  const [saved]=await sql.query(`INSERT INTO daily_cloud_reviews(review_day,checked_at,mode,status,report)
    VALUES($1::date,$2::timestamptz,$3,$4,$5::jsonb)
    ON CONFLICT(review_day) DO UPDATE SET checked_at=excluded.checked_at,mode=excluded.mode,
      status=excluded.status,report=excluded.report
    WHERE daily_cloud_reviews.mode<>'cron' AND
      (excluded.mode='cron' OR (excluded.mode='manual' AND daily_cloud_reviews.mode='manual'))
    RETURNING report`,[day,checked_at,mode,report.status,JSON.stringify(report)]);
  if(!saved)return (await sql.query('SELECT report FROM daily_cloud_reviews WHERE review_day=$1::date',[day]))[0]?.report;
  if(report.status!=='ok')console.warn(JSON.stringify({event:'daily_review',day,status:report.status,issues:report.issues.length}));
  return saved.report;
}

export async function readReviews(sql,now=Date.now()) {
  const rows=await sql.query('SELECT report FROM daily_cloud_reviews ORDER BY review_day DESC LIMIT 14');
  return {expected_day:latestExpected(now),items:rows.map(r=>r.report)};
}
