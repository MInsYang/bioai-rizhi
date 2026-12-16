// Reviewed company-column metadata only. htmlparser2 is shared by Node and the
// Worker so fixture replay uses the production parser, including HTML repairs.
import {parseDocument} from 'htmlparser2';

export const SECTION_QUERY_VERSION = 'section-index-2026-12-v1';
const MAX_HTML = 1_500_000, MAX_NODES = 60000;
const NON_CONTENT = new Set(['script','style','noscript','template','nav','footer','aside','form','button','dialog','svg']);
const ASSET = /\.(?:pdf|css|js|png|jpe?g|webp|svg|gif|zip|xlsx?|docx?|pptx?|mp4|mp3|woff2?)(?:\/?$|[?#])/i;
const NAV = /(?:^|[-_])(?:nav(?:igation|bar)?|menu|breadcrumb|footer)(?:$|[-_])/i;
const GENERIC = /^(?:read\s+(?:more|article)|learn\s+more|see\s+more|(?:view|see)\s+(?:all|more)(?:\s+news)?|download.*|publications?(?:\s*&\s*(?:posters|presentations))?|news(?:room)?|blog|press(?: releases?)?|investors?(?: relations)?|next|previous|back|featured (?:news|resource)|了解更多|查看更多|阅读更多|更多|详情|立即查看|新闻中心|公司新闻|投资者关系|科研成果|学术成果|联系我们|关于我们|技术平台|解决方案)[\s>»→↗.!。]*$/i;
const INVALID_PATH = /privacy|terms|cookie|contact|careers|unsubscribe|sign.?up|log.?in|\/category\/|\/tag\/|\/page\/\d|\/search|\/author\/|\/media\/(?:audiofile|assets|images|downloads)\//i;
function invalid(message) { return Object.assign(new Error(message), {permanent:true}); }
const classes = n => String(n.attribs?.class || '').split(/\s+/);
const element = n => !!n && typeof n.name === 'string';
function walk(root, include = false) {
  const result = [], pending = include ? [[root,0]] : (root.children || []).map(n=>[n,0]).reverse();
  while (pending.length) {
    const [n,depth] = pending.pop();
    if (depth > 128 || result.length >= MAX_NODES) throw invalid('Official section DOM exceeds its bounded contract');
    result.push(n);
    for (let i=(n.children?.length || 0)-1;i>=0;i--) pending.push([n.children[i],depth+1]);
  }
  return result;
}
function visible(n) {
  for (let p=n;p;p=p.parent) {
    if (!element(p)) continue;
    if (NON_CONTENT.has(p.name)) return false;
    if (p.name==='header') {
      let a=p.parent; while(a && a.name!=='article' && !(a.name==='section' && /^https?:\/\/schema\.org\/(NewsArticle|BlogPosting)\/?$/i.test(a.attribs?.itemtype || ''))) a=a.parent;
      if (!a) return false; // A WordPress article header is part of its card.
    }
    const cs=classes(p);
    if (!['html','body'].includes(p.name) && !cs.some(c=>['js-nav-container','menu-left-content'].includes(c)) && cs.some(c=>NAV.test(c))) return false;
    if (cs.includes('w-condition-invisible') || Object.hasOwn(p.attribs || {},'hidden') || p.attribs?.['aria-hidden']==='true' || /display\s*:\s*none|visibility\s*:\s*hidden/i.test(p.attribs?.style || '')) return false;
  }
  return true;
}
function nodeText(root) {
  const out=[], pending=[root];
  while(pending.length) {
    const n=pending.pop();
    if(n.type==='text') out.push(n.data);
    else if(!element(n) || (!NON_CONTENT.has(n.name) && visible(n))) for(let i=(n.children?.length||0)-1;i>=0;i--) pending.push(n.children[i]);
  }
  return out.join(' ').replace(/[\s\u200b\u200d]+/g,' ').trim();
}
function matches(n, selector) {
  if(!element(n)) return false;
  const tag=selector.match(/^[a-z][a-z0-9-]*/)?.[0];
  if(tag && n.name!==tag) return false;
  const id=selector.match(/#([A-Za-z_][\w-]*)/)?.[1];
  return (!id || n.attribs?.id===id) && [...selector.matchAll(/\.([A-Za-z_][\w-]*)/g)].every(m=>classes(n).includes(m[1]));
}
function simpleSelector(s) { return typeof s==='string' && s.length<=220 && /^(?:[a-z][a-z0-9-]*)?(?:#[A-Za-z_][\w-]*)?(?:\.[A-Za-z_][\w-]*)*$/.test(s) && !!s; }
const sameDomain=(host,official)=>host===official || host.endsWith('.'+official);
function safeURL(value,base,config) {
  let u; try {u=new URL(value,base);} catch {return null;}
  const root=new URL(config.company_identity.official_website).hostname.replace(/^www\./,'');
  if(u.protocol!=='https:' || u.username || u.password || (u.port && u.port!=='443') || !config.allowed_hosts.includes(u.hostname) || !sameDomain(u.hostname,root)) return null;
  if(/%2f|%5c|%00|\\/i.test(u.pathname) || u.pathname.split('/').some(p=>/^\.{1,2}$/.test(p))) return null;
  for(const k of [...u.searchParams.keys()]) if(/^utm_|^(fbclid|gclid)$/i.test(k)) u.searchParams.delete(k);
  u.hash=''; return u;
}
function patternMatches(u,p) {
  const segments=u.pathname.split('/').filter(Boolean);
  if(segments.length!==p.path_segments.length) return false;
  if(!segments.every((s,i)=>{
    const t=p.path_segments[i];
    if(t.literal!==undefined) return s===t.literal;
    if(t.kind==='number') return /^\d+$/.test(s);
    if(t.kind==='date') return /^20\d{2}-\d{2}-\d{2}$/.test(s);
    if(t.kind==='number_file') return /^\d+$/.test(s.slice(0,-t.suffix.length)) && s.endsWith(t.suffix);
    return t.kind==='slug' && s.length<=1000 && (!t.suffix || s.endsWith(t.suffix));
  })) return false;
  const keys=[...u.searchParams.keys()].sort();
  if(JSON.stringify(keys)!==JSON.stringify(p.query_keys || [])) return false;
  return keys.every(k=>Object.hasOwn(p.fixed_query||{},k) ? u.searchParams.get(k)===p.fixed_query[k] : /^\d+$/.test(u.searchParams.get(k)));
}
// A reviewed outbound link may be displayed. It never joins the request host list.
const WIRE = new Map([
  ['bynews.bjmu.edu.cn', /^\/zhxw\/20\d{2}\/[a-f0-9]{32}\.htm$/],
  ['www.prnewswire.com', /^\/(?:apac\/zh\/)?news-releases\/[\w.-]+\.html\/?$/i],
  ['www.businesswire.com', /^\/news\/home\/\d{8,30}\/([\w-]+\/)*[\w.-]*$/],
  ['www.globenewswire.com', /^\/news-release\/\d{4}\/\d{2}\/\d{2}\/\d+\/\d+\/[\w-]+\/[\w.-]+\.html\/?$/i],
]);
function wireLink(value,base,config) {
  if (!config.article_hosts?.length) return null;
  let u; try { u=new URL(value,base); } catch { return null; }
  if (u.protocol!=='https:' || u.port || u.username || u.password || !config.article_hosts.includes(u.hostname)
      || !WIRE.get(u.hostname)?.test(u.pathname)) return null;
  u.hash='';
  for (const key of [...u.searchParams.keys()]) if (/^utm_|^(fbclid|gclid)$/i.test(key)) u.searchParams.delete(key);
  return u.search ? null : u;
}
function articleURL(value,base,source) {
  const u=safeURL(value,base,source.config) || wireLink(value,base,source.config);
  if(u && /\/(?:news|blog|press|press-releases|publications|investors|media-mentions|resources)(?:\.html?)?\/?$/i.test(u.pathname) && ![...u.searchParams.keys()].some(k=>/^(?:id|aid|nid|newsid|item)$/i.test(k)))return null;
  let decodedPath;try{decodedPath=decodeURIComponent(u?.pathname || '');}catch{return null;}
  if(!u || ASSET.test(decodedPath) || ASSET.test(u.href) || INVALID_PATH.test(u.pathname) || u.href===source.url || u.href===source.config.index_resolved_url || u.pathname==='/') return null;
  return source.config.section_contract.article_patterns.some(p=>patternMatches(u,p)) ? u.href : null;
}
async function digest(value) {return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value)))].map(x=>x.toString(16).padStart(2,'0')).join('');}
export async function validateSectionSource(source) {
  const c=source.config || {}, sc=c.section_contract;
  if(c.article_hosts!==undefined && (!Array.isArray(c.article_hosts) || c.article_hosts.length>WIRE.size || c.article_hosts.some(h=>!WIRE.has(h))))throw invalid('Unreviewed press wire');
  if(c.reviewed_form_id!==undefined && (c.company_identity?.canonical_slug!=='genemind-biosciences' || c.reviewed_form_id!=='form1'))throw invalid('Unreviewed form');
  if(c.reviewed_noscript_metadata!==undefined && (c.company_identity?.canonical_slug!=='personalbio' || c.reviewed_noscript_metadata!==true))throw invalid('Unreviewed fallback');
  if(c.date_format!==undefined && !['MDY','DMY','MDY_SPLIT'].includes(c.date_format) || c.date_labels!==undefined && (!Array.isArray(c.date_labels) || c.date_labels.length>8 || c.date_labels.some(s=>typeof s!=='string' || s.length>40)))throw invalid('Official section date contract is invalid');
  if(source.adapter!=='official_html' || c.collection_mode!=='index_metadata' || c.official_index_verified!==true || c.official_html_verified!==true || c.query_version!==SECTION_QUERY_VERSION || !/^section-[a-z0-9-]+-[a-f0-9]{10}$/.test(source.registry_key || '') || !c.company_identity?.canonical_slug || !c.company_identity?.official_website || source.registry_key!==`section-${c.company_identity.canonical_slug}-${(await digest(source.url)).slice(0,10)}`) throw invalid('Official section lacks its reviewed source identity');
  if(!Array.isArray(c.allowed_hosts) || !c.allowed_hosts.length || c.allowed_hosts.length>8 || c.allowed_hosts.some(h=>typeof h!=='string' || !/^[a-z0-9]+(?:[.-][a-z0-9]+)+$/.test(h)) || !safeURL(source.url,source.url,c) || !safeURL(c.index_resolved_url,source.url,c)) throw invalid('Official section host contract is invalid');
  if(!Number.isInteger(c.index_max_articles) || c.index_max_articles<1 || c.index_max_articles>8 || !Number.isFinite(c.request_interval_seconds) || c.request_interval_seconds<2 || c.request_interval_seconds>120 || (c.request_interval_seconds>30 && (c.index_resolved_url!==source.url || c.company_identity.canonical_slug!=='genecast-biotechnology'))) throw invalid('Official section lacks its bounded poll policy');
  if(c.robots?.allowed_source!==true || ![200,404,410].includes(c.robots.http_status) || c.collection_mode_review?.decision!=='approved_index_metadata' || c.collection_mode_review.index_url!==source.url || c.index_observation?.url!==source.url || c.index_observation.http_status!==200 || !/^[a-f0-9]{64}$/.test(c.index_observation.body_sha256 || '') || c.collection_mode_review.validated_index_sha256!==c.index_observation.body_sha256) throw invalid('Official section lacks its successful live index and robots evidence');
  if(!sc || sc.version!==1 || !Array.isArray(sc.rules) || !sc.rules.length || sc.rules.length>32 || sc.rules.some(r=>!simpleSelector(r.card_selector) || !simpleSelector(r.anchor_selector) || (r.title_selector!==null && !simpleSelector(r.title_selector))) || !Array.isArray(sc.article_patterns) || !sc.article_patterns.length || sc.article_patterns.length>100) throw invalid('Official section extraction contract is invalid');
  for(const p of sc.article_patterns) {
    if(!Array.isArray(p.path_segments) || !p.path_segments.length || p.path_segments.length>20 || p.path_segments.some(t=>t.literal!==undefined ? typeof t.literal!=='string' || t.literal.length>1000 || /[/\\?#]/.test(t.literal) : !['number','date','slug','number_file'].includes(t.kind) || (t.suffix!==undefined && !['.html','.htm','.aspx'].includes(t.suffix)))) throw invalid('Official section article path contract is invalid');
    if(p.query_keys!==undefined && (!Array.isArray(p.query_keys) || p.query_keys.length>10 || p.query_keys.some(k=>!/^[A-Za-z][\w-]*$/.test(k)) || JSON.stringify([...new Set(p.query_keys)].sort())!==JSON.stringify(p.query_keys))) throw invalid('Official section query contract is invalid');
  }
  return c;
}
function validTitle(s) {
  return typeof s==='string' && !explicitDate(s) && s.length>=(/[\u3400-\u9fff]/.test(s)?8:12) && s.length<=450 && !GENERIC.test(s) && !/^https?:\/\//i.test(s) && /[\p{L}]/u.test(s);
}
const MONTHS=['january','february','march','april','may','june','july','august','september','october','november','december'];
function calendar(y,m,d,raw) {
  y=Number(y);m=Number(m);d=Number(d);
  if(y<1990 || y>2100 || m<1 || m>12 || d<1 || d>31) return null;
  const dt=new Date(Date.UTC(y,m-1,d));
  return dt.getUTCFullYear()===y && dt.getUTCMonth()===m-1 && dt.getUTCDate()===d ? {published_at:dt.toISOString(),publication_date_raw:raw,publication_date_precision:'date'} : null;
}
function explicitDate(raw,format) {
  const s=String(raw||'').trim();let m;
  if((m=s.match(/^((?:19|20)\d{2})[-/.年\s]+(\d{1,2})[-/.月\s]+(\d{1,2})(?:\s*日)?(?:T[\d:.+Z-]+)?$/))) return calendar(m[1],m[2],m[3],s);
  if((m=s.match(/^([A-Za-z]+)\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s*((?:19|20)\d{2})$/))) {const month=MONTHS.findIndex(x=>x===m[1].toLowerCase() || x.slice(0,3)===m[1].toLowerCase());if(month>=0)return calendar(m[3],month+1,m[2],s);}
  if((m=s.match(/^(\d{1,2})\s+([A-Za-z]+)\.?[,]?\s+((?:19|20)\d{2})$/))) {const month=MONTHS.findIndex(x=>x===m[2].toLowerCase() || x.slice(0,3)===m[2].toLowerCase());if(month>=0)return calendar(m[3],month+1,m[1],s);}
  if((m=s.match(/^(\d{1,2})\s+((?:19|20)\d{2})-(\d{1,2})$/)))return calendar(m[2],m[3],m[1],s);
  if(format==='MDY_SPLIT' && (m=s.match(/^(\d{1,2})\.(\d{1,2})\s+((?:19|20)\d{2})$/)))return calendar(m[3],m[1],m[2],s);
  if(format==='MDY' && (m=s.match(/^(\d{1,2})\/(\d{1,2})\/((?:19|20)\d{2})$/)))return calendar(m[3],m[1],m[2],s);
  if(format==='DMY' && (m=s.match(/^(\d{1,2})[/.](\d{1,2})[/.]((?:19|20)\d{2})$/)))return calendar(m[3],m[2],m[1],s);
  return null;
}
function cardDate(card,titleNode,source) {
  const nodes=walk(card,true).filter(n=>element(n) && visible(n));
  const isTitle=n=>{for(let p=n;p;p=p.parent){if(p===titleNode)return true;if(p===card)break;}return false;};
  const primary=nodes.filter(n=>n.name==='time' && (!/updated|modified/i.test(n.attribs?.class || '') || /published/i.test(n.attribs?.class || '')) && !isTitle(n));
  const strict=[];
  for(const n of primary) {const date=explicitDate(n.attribs?.datetime || nodeText(n),source.config.date_format);if(date)strict.push(date);}
  if(strict.length && new Set(strict.map(d=>d.published_at)).size===1)return strict[0];
  if(strict.length)return null;
  const dates=[];
  for(const n of nodes) {
    if(isTitle(n) || (/updated|modified/i.test(n.attribs?.class || '') && !/published/i.test(n.attribs?.class || '')))continue;
    const txt=nodeText(n);
    if(txt.length>70 || txt.length<8)continue;
    // Only isolated date fields qualify. Never parse event dates from a title,
    // summary, URL, copyright footer or the fetch clock.
    let cleaned=txt.replace(/^(?:发布日期|发布时间|日期)\s*[：:]\s*/,'');
    for(const label of (source.config.date_labels || []))if(cleaned.toLowerCase().startsWith(label.toLowerCase()+' '))cleaned=cleaned.slice(label.length).trim();
    cleaned=cleaned.replace(/\s*·\s*(?:\d+\s*min\.?\s*(?:read)?)?\s*$/i,'');
    const labeled=/^(?:published|posted)\b/i.test(cleaned) && /meta|date|time/i.test(n.attribs?.class || '') ? cleaned.replace(/^(?:published|posted)(?:\s+by\s+.+?)?\s+on\s+/i,'') : cleaned;
    const date=explicitDate(labeled.replace(/^(?:published|posted|date|press|blog)\s*[:|,]?\s*/i,'').replace(/\s*[·|]\s*$/,''),source.config.date_format);
    if(date)dates.push(date);
  }
  return dates.length && new Set(dates.map(d=>d.published_at)).size===1 ? dates[0] : null;
}
export function extractSectionArticles(body,source) {
  if(typeof body!=='string' || !body || new TextEncoder().encode(body).byteLength>MAX_HTML)throw invalid('Official section exceeds its bounded HTML contract');
  const document=parseDocument(body,{decodeEntities:true,lowerCaseTags:true,lowerCaseAttributeNames:true});
  const nodes=walk(document).filter(element), found=[],seen=new Set();let candidateCards=0;
  // Treat only these reviewed static wrappers as containers. Never submit a
  // form, execute scripts, follow a refresh, or expose controls as article text.
  for (const n of nodes) {
    if (n.name==='form' && source.config.reviewed_form_id==='form1' && n.attribs?.id==='form1' &&
        walk(n).some(child=>child.attribs?.id==='xg_content')) n.name='div';
    if (n.name==='noscript' && source.config.reviewed_noscript_metadata===true &&
        walk(n).some(child=>matches(child,'div.article-list'))) n.name='div';
  }
  for(const card of nodes) {
    if(!visible(card))continue;
    for(const rule of source.config.section_contract.rules) {
      if(!matches(card,rule.card_selector))continue;
      const inside=walk(card,true).filter(n=>element(n) && visible(n));
      const anchors=inside.filter(n=>n.name==='a' && matches(n,rule.anchor_selector) && n.attribs?.href);
      const links=[...new Set(anchors.map(a=>articleURL(a.attribs.href,source.config.index_resolved_url,source)).filter(Boolean))];
      if(links.length!==1 || seen.has(links[0]) || nodeText(card).length>2200)continue;
      candidateCards++;
      const titleNode=rule.title_selector ? inside.find(n=>matches(n,rule.title_selector) && validTitle(nodeText(n))) : anchors.find(a=>validTitle(nodeText(a)));
      if(!titleNode)continue;
      const rawTitle=nodeText(titleNode);
      const prefixDate=source.config.strip_title_date_prefix ? explicitDate(rawTitle.match(/^(20\d{2}-\d{2}-\d{2})\s+/)?.[1]) : null;
      const title=(prefixDate ? rawTitle.replace(/^20\d{2}-\d{2}-\d{2}\s+/,'') : rawTitle).replace(/^(?:了解更多|查看更多|Read (?:more|article))\s+/i,'').replace(/\s*[↗→]+$/,'').trim();
      if(!validTitle(title))continue;
      // A card rule may select its heading anchor. Broaden the date context only
      // while every article destination remains the same and the card is small.
      let context=card, date=prefixDate || cardDate(context,titleNode,source);
      for(let i=0;!date && i<3;i++) {
        const parent=context.parent;
        if(!element(parent) || ['body','html','main','section'].includes(parent.name) || !visible(parent) || nodeText(parent).length>2200)break;
        const parentNodes=walk(parent,true).filter(n=>element(n) && visible(n));
        const parentAnchors=parentNodes.filter(n=>n.name==='a' && n.attribs?.href);
        // A neighboring external card is still another card, even though its
        // URL cannot pass our official article allowlist.
        const otherTitledLink=parentAnchors.some(n=>{if(!validTitle(nodeText(n)))return false;let u;try{u=new URL(n.attribs.href,source.config.index_resolved_url);u.hash='';}catch{return false;}return u.href!==links[0] && !/\/(?:category|tag|author)\//.test(u.pathname);});
        if(otherTitledLink)break;
        const destinations=[...new Set(parentAnchors.map(n=>articleURL(n.attribs.href,source.config.index_resolved_url,source)).filter(Boolean))];
        if(destinations.length!==1 || destinations[0]!==links[0])break;
        context=parent;date=cardDate(context,titleNode,source);
      }
      found.push({canonical_url:links[0],external_id:links[0],title,content_text:'',published_at:date?.published_at ?? null,publication_date_raw:date?.publication_date_raw ?? null,publication_date_precision:date?.publication_date_precision ?? null,publication_date_missing:!date});
      seen.add(links[0]);break;
    }
    if(found.length>=source.config.index_max_articles)break;
  }
  return {articles:found,card_count:candidateCards};
}
export async function sectionIndex(source,state,env,{request,record}) {
  const config=await validateSectionSource(source);
  // Old detail-page checkpoints never cause a detail fetch in metadata mode.
  const response=await request(source.url,config.allowed_hosts,env,{}, {allow_redirects:config.index_resolved_url!==source.url});
  // J&J serves this exact reviewed landing page both directly and with a
  // trailing slash depending on the edge. No query, host or path relaxation.
  const sameLanding=source.registry_key==='section-johnson-johnson-innovative-medicine-5776b3d9c6' &&
    source.url==='https://www.jnj.com/innovativemedicine' && config.index_resolved_url===source.url+'/' && response.url===source.url;
  if(response.status!==200 || (response.url!==config.index_resolved_url && !sameLanding))throw invalid('Official section changed its reviewed index response or redirect');
  const {articles,card_count}=extractSectionArticles(response.body,source);
  if(!articles.length)throw invalid('Official section has no reviewed titled article cards; review required');
  const index_fetched_at=new Date(env.NOW?.() ?? Date.now()).toISOString(),index_content_hash=await digest(response.body),records=[];
  for(const a of articles) {
    const {publication_date_raw,publication_date_precision,publication_date_missing,...fields}=a;
    const item=await record(source,fields,{format:'official_index',content_level:'index_metadata',fulltext_status:'not_fetched',collection_mode:'index_metadata',classification_scope:'title_only',index_url:source.url,index_resolved_url:response.url,index_fetched_at,index_content_hash,publication_date_raw,publication_date_precision,publication_date_missing,source_company_id:source.company_id || null},state,response);
    if(item)records.push(item);
  }
  const clean={...state};for(const key of ['article_urls','article_index','article_offset','detail_url','next_article_url'])delete clean[key];
  return {done:true,state:{...clean,query_version:SECTION_QUERY_VERSION,phase:'official_index_complete',collection_mode:'index_metadata',card_count,retrieved_total:(state.retrieved_total||0)+articles.length,matched_total:(state.matched_total||0)+records.length,bytes_total:(state.bytes_total||0)+(response.bytes ?? new TextEncoder().encode(response.body).byteLength),next_url:null},records,response};
}
