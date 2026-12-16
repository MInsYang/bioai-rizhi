// Company-owned public list data only. Never executes publisher JavaScript or
// requests an article/PDF/WeChat destination. Endpoints and bundle paths are
// fixed here rather than supplied by an untrusted response or registry row.
import {parseDocument} from 'htmlparser2';

export const COMPANY_JSON_VERSION='company-json-2026-12-v1';
const LIMIT=1_500_000, MAX_ITEMS=5000, MAX_NODES=60000;
const DEFINITIONS={
  dizal:{url:'https://www.dizalpharma.com/dizal/api/web/news?page=0&size=8&search=&lan=zh',host:'www.dizalpharma.com',kind:'dizal'},
  mobidrop:{url:'https://www.mobidrop.com/api/site/news?lang=zh&page=1&size=8',host:'www.mobidrop.com',kind:'mobidrop'},
  'a-alpha-bio':{url:'https://www.aalphabio.com/page-data/media/page-data.json',host:'www.aalphabio.com',kind:'aalpha'},
  'daiichi-sankyo':{url:'https://www.daiichisankyo.com/data/ann/869.json',host:'www.daiichisankyo.com',kind:'daiichi'},
  moleculemind:{url:'https://moleculemind.com/',host:'moleculemind.com',kind:'static'},
  'zelixir-biotech':{url:'https://www.zelixir.com/',host:'www.zelixir.com',kind:'static'},
  cellarity:{url:'https://cellarity.com/wp-json/wp/v2/news_item?per_page=8&_fields=id,date,date_gmt,link,title',host:'cellarity.com',kind:'wp',articlePath:'news_item'},
  'enveda-biosciences':{url:'https://enveda.com/wp-json/wp/v2/news?per_page=8&_fields=id,date,date_gmt,link,title',host:'enveda.com',kind:'wp',articlePath:'news'},
  'parse-biosciences':{url:'https://www.parsebiosciences.com/wp-json/wp/v2/news?per_page=8&_fields=id,date,date_gmt,link,title',host:'www.parsebiosciences.com',kind:'wp',articlePath:'news'},
  insitro:{url:'https://www.insitro.com/wp-json/wp/v2/posts?per_page=8&_fields=id,date,date_gmt,link,title',host:'www.insitro.com',kind:'wp',articlePath:'news'},
  'standard-biotools':{url:'https://standardbio.com/wp-json/wp/v2/press-release?per_page=8&_fields=id,date,date_gmt,link,title',host:'standardbio.com',kind:'wp',articlePath:'news'},
  biomap:{url:'https://www.biomap.com/',host:'www.biomap.com',assetHost:'statics.biomap-inc.com',kind:'biomap'},
  'dp-technology':{url:'https://www.dp.tech/publish',host:'www.dp.tech',kind:'backlinks'},
  'innovent-biologics':{url:'https://en.innoventbio.com//api/api/v1/reports?method=get.reports.list&order_field=published_at&page_size=8',host:'en.innoventbio.com',kind:'innovent'},
  'kelun-biotech':{url:'https://en.kelun-biotech.com/newsCenter.aspx?mid=18',host:'en.kelun-biotech.com',kind:'kelun'},
};
const invalid=message=>Object.assign(new Error(message),{permanent:true});
const clean=s=>String(s||'').replace(/[\s\u200b\u200d]+/g,' ').trim();
const element=n=>typeof n?.name==='string';
function nodes(root){const out=[],pending=[root];while(pending.length){const n=pending.pop();out.push(n);if(out.length>MAX_NODES)throw invalid('Public list DOM exceeds its bound');for(let i=(n.children?.length||0)-1;i>=0;i--)pending.push(n.children[i]);}return out;}
function text(n){if(n?.type==='text')return n.data;return clean((n.children||[]).filter(c=>!['script','style','noscript','template'].includes(c.name)).map(text).join(' '));}
function htmlText(s){if(typeof s!=='string'||s.length>5000)return '';return text(parseDocument(s,{decodeEntities:true}));}
function titleOK(s){return typeof s==='string'&&s.length>=(/[\u3400-\u9fff]/.test(s)?8:12)&&s.length<=450&&/[\p{L}]/u.test(s)&&!/^https?:\/\//i.test(s)&&!/^(?:news|press releases?|read more|learn more|公司新闻|新闻中心)[.!。\s]*$/i.test(s);}
function url(value,hosts){let u;try{u=new URL(value);}catch{return null;}if(u.protocol!=='https:'||u.username||u.password||(u.port&&u.port!=='443')||!hosts.includes(u.hostname)||/%2f|%5c|%00|\\/i.test(u.pathname))return null;let path;try{path=decodeURIComponent(u.pathname);}catch{return null;}if(path.split('/').some(p=>p==='.'||p==='..'))return null;u.hash='';for(const k of [...u.searchParams.keys()])if(/^utm_|^(?:gclid|fbclid)$/i.test(k))u.searchParams.delete(k);return u.href;}
function article(value,def){if(def.kind==='kelun'){const v=url(value,['www.prnewswire.com']);if(!v)return null;const p=new URL(v);if(!/^\/(?:apac\/)?news-releases\/[a-z0-9][a-z0-9-]{0,999}\.html$/.test(p.pathname))return null;if(p.searchParams.get('tc')==='eml_cleartime')p.searchParams.delete('tc');return p.search?null:p.href;}const hosts=['mobidrop','static','backlinks'].includes(def.kind)?['mp.weixin.qq.com',def.host]:[def.host];const u=url(value,hosts);if(!u)return null;const p=new URL(u);if(p.hostname==='mp.weixin.qq.com'){if(/^\/s\/[A-Za-z0-9_-]+$/.test(p.pathname)&&!p.search)return u;if(def.kind==='backlinks'&&p.pathname==='/s'&&/^[A-Za-z0-9+/=]{5,100}$/.test(p.searchParams.get('__biz')||'')&&/^\d+$/.test(p.searchParams.get('mid')||'')&&/^\d+$/.test(p.searchParams.get('idx')||'')&&/^[a-f0-9]{32}$/.test(p.searchParams.get('sn')||'')&&[...p.searchParams.keys()].every(k=>['__biz','mid','idx','sn','chksm','token','lang'].includes(k)))return u;return null;}if(def.kind==='dizal')return /^\/news\/detail$/.test(p.pathname)&&/^[a-f0-9]{32}$/.test(p.searchParams.get('id')||'')&&[...p.searchParams.keys()].every(k=>k==='id')?u:null;if(def.kind==='innovent')return p.pathname==='/InvestorsAndMedia/PressReleaseDetail'&&/^[1-9]\d{0,5}$/.test(p.searchParams.get('key')||'')&&[...p.searchParams.keys()].every(k=>k==='key')?u:null;if(def.kind==='aalpha')return /^\/media\/[a-z0-9][a-z0-9-]{0,399}\/$/.test(p.pathname)&&!p.search?u:null;if(def.kind==='daiichi')return /^\/(?:media\/index_\d+\.html|files\/news\/(?:pressrelease|ir)\/pdf\/[^?#]+\.pdf)$/.test(p.pathname)&&!p.search?u:null;if(def.kind==='wp')return new RegExp('^/'+def.articlePath+'/[a-z0-9][a-z0-9-]{0,499}/$').test(p.pathname)&&!p.search?u:null;if(def.kind==='biomap')return /^\/news\/\d{1,6}$/.test(p.pathname)&&!p.search?u:null;return null;}
const MONTHS=['january','february','march','april','may','june','july','august','september','october','november','december'];
function calendar(y,m,d,raw){y=Number(y);m=Number(m);d=Number(d);const dt=new Date(Date.UTC(y,m-1,d));if(y<1990||y>2100||dt.getUTCFullYear()!==y||dt.getUTCMonth()!==m-1||dt.getUTCDate()!==d)return null;return {published_at:dt.toISOString(),publication_date_raw:raw,publication_date_precision:'date'};}
function date(raw){if(typeof raw!=='string')return null;const s=raw.trim();let m;if((m=s.match(/^((?:19|20)\d{2})[-/.年](\d{1,2})[-/.月](\d{1,2})(?:日)?(?:[ T]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})?)?$/)))return calendar(m[1],m[2],m[3],s);if((m=s.match(/^([A-Za-z]+),?\s+(\d{1,2}),?\s+((?:19|20)\d{2})$/))){const mo=MONTHS.findIndex(v=>v===m[1].toLowerCase()||v.slice(0,3)===m[1].toLowerCase());if(mo>=0)return calendar(m[3],mo+1,m[2],s);}return null;}
function gmtDate(raw){if(typeof raw!=='string')return null;const m=raw.match(/^(20\d{2})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/);if(!m||!calendar(m[1],m[2],m[3],raw)||Number(m[4])>23||Number(m[5])>59||Number(m[6])>59)return null;return {published_at:new Date(raw+'Z').toISOString(),publication_date_raw:raw,publication_date_precision:'second'};}
async function digest(s){return [...new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s)))].map(x=>x.toString(16).padStart(2,'0')).join('');}
function json(body){try{return JSON.parse(body);}catch{throw invalid('Official public list returned invalid JSON');}}
function array(value){if(!Array.isArray(value)||value.length>MAX_ITEMS)throw invalid('Official public list array changed or exceeds its bound');return value;}

export function validateCompanyJSON(source){
  const c=source.config||{},slug=c.company_identity?.canonical_slug,def=DEFINITIONS[slug];
  if(!def||source.adapter!=='public_index'||source.registry_key!=='json-'+slug||source.url!==def.url||c.query_version!==COMPANY_JSON_VERSION||c.collection_mode!=='index_metadata'||c.official_index_verified!==true)throw invalid('Public list lacks a reviewed fixed source identity');
  if(JSON.stringify(c.allowed_hosts)!==JSON.stringify(def.assetHost?[def.host,def.assetHost]:[def.host])||!url(c.company_identity.official_website,[def.host])||!Number.isInteger(c.index_max_articles)||c.index_max_articles<1||c.index_max_articles>8||!Number.isFinite(c.request_interval_seconds)||c.request_interval_seconds<2||c.request_interval_seconds>30)throw invalid('Public list host or poll contract is invalid');
  if(c.robots?.allowed_source!==true||![200,404,410].includes(c.robots.http_status)||c.index_observation?.url!==source.url||c.index_observation.http_status!==200||!/^[a-f0-9]{64}$/.test(c.index_observation.body_sha256||'')||c.collection_mode_review?.decision!=='approved_index_metadata'||c.collection_mode_review.index_url!==source.url||c.collection_mode_review.validated_index_sha256!==c.index_observation.body_sha256)throw invalid('Public list lacks its live metadata and robots review');
  if(def.assetHost&&!c.robots_observations?.some(r=>r.url==='https://'+def.assetHost+'/robots.txt'&&r.allowed_source===true&&[200,404,410].includes(r.http_status)))throw invalid('Public list lacks its reviewed publisher CDN robots policy');
  return def;
}

function* parseItems(body,def){
  const data=json(body);
  if(def.kind==='innovent'){if(data.status!==200)throw invalid('Official public list reported an unsuccessful response');for(const r of array(data.data?.items)){if(!Number.isInteger(r?.id)||r.id<1||r.id>999999||r.deleted_at)continue;yield {title:htmlText(r.title),url:'https://en.innoventbio.com/InvestorsAndMedia/PressReleaseDetail?key='+r.id,date:r.published_at};}return;}
  if(def.kind==='dizal')for(const r of array(data.content)){if(!/^[a-f0-9]{32}$/.test(r?.id||''))continue;yield {title:htmlText(r.title),url:'https://www.dizalpharma.com/news/detail?id='+r.id,date:r.date};}
  else if(def.kind==='mobidrop'){if(data.code!==0)throw invalid('Official public list reported an unsuccessful response');for(const r of array(data.data?.list))yield {title:htmlText(r?.title),url:r?.linkUrl,date:r?.publishTime};}
  else if(def.kind==='aalpha')for(const r of array(data.result?.data?.allWpPost?.posts)){if(r?.linkage?.linkUrl||r?.linkage?.linkFile||!r?.tags?.nodes?.some(t=>['news','perspectives'].includes(t.slug))||!/^[a-z0-9][a-z0-9-]{0,399}$/.test(r?.slug||''))continue;yield {title:htmlText(r.title),url:'https://www.aalphabio.com/media/'+r.slug+'/',date:r.date};}
  else if(def.kind==='wp')for(const r of array(data))yield {title:htmlText(r?.title?.rendered),url:r?.link,date:r?.date_gmt,date_local:r?.date};
  else if(def.kind==='daiichi')for(const r of array(data.item)){if(typeof r?.contents!=='string'||r.contents.length>10000)continue;const ns=nodes(parseDocument(r.contents,{decodeEntities:true}));const ts=ns.filter(n=>element(n)&&n.name==='div'&&(n.attribs?.class||'').split(/\s+/).includes('newsTitle'));const anchors=ts.flatMap(n=>nodes(n).filter(a=>a.name==='a'&&a.attribs?.href));if(anchors.length!==1)continue;const ds=ns.filter(n=>n.name==='div'&&(n.attribs?.class||'').split(/\s+/).includes('newsDate'));yield {title:text(anchors[0]),url:new URL(anchors[0].attribs.href,'https://www.daiichisankyo.com/').href,date:ds.length===1?text(ds[0]):null};}
}
function* htmlBacklinks(body,def){
  const ns=nodes(parseDocument(body,{decodeEntities:true}));
  for(const a of ns.filter(n=>n.name==='a'&&article(n.attribs?.href,def))){
    let hidden=false;for(let p=a;p;p=p.parent)if(['script','style','noscript','template','nav','footer','header'].includes(p.name)||p.attribs?.hidden!==undefined||p.attribs?.['aria-hidden']==='true')hidden=true;
    if(hidden)continue;let dateRaw=null,context=a;
    for(let i=0;i<3;i++){context=context.parent;if(!context||['body','html','main'].includes(context.name)||text(context).length>1200)break;const inside=nodes(context);const targets=new Set(inside.filter(n=>n.name==='a'&&n.attribs?.href).map(n=>article(n.attribs.href,def)).filter(Boolean));if(targets.size!==1)break;const dates=[...new Set(inside.filter(element).map(text).filter(t=>/^20\d{2}-\d{2}-\d{2}$/.test(t)))];if(dates.length===1){dateRaw=dates[0];break;}}
    yield {title:text(a),url:a.attribs.href,date:dateRaw};
  }
}
function* kelunBacklinks(body){
  const ns=nodes(parseDocument(body,{decodeEntities:true})),has=(n,c)=>(n?.attribs?.class||'').split(/\s+/).includes(c);
  for(const card of ns.filter(n=>n.name==='div'&&has(n,'item')&&has(n,'href')&&n.parent?.name==='div'&&has(n.parent,'news-list'))){
    let hidden=false;for(let p=card;p;p=p.parent)if(['script','style','noscript','template','nav','footer','header'].includes(p.name)||p.attribs?.hidden!==undefined||p.attribs?.['aria-hidden']==='true'||/display\s*:\s*none|visibility\s*:\s*hidden/i.test(p.attribs?.style||''))hidden=true;
    if(hidden)continue;const children=card.children||[],titles=children.filter(n=>n.name==='h3'&&has(n,'title')),links=children.filter(n=>n.name==='input'&&has(n,'otherlinks')&&n.attribs?.type==='hidden'),dates=children.filter(n=>n.name==='p'&&has(n,'time'));
    if(titles.length!==1||links.length!==1||dates.length!==1||/\.\.\.|…/.test(text(titles[0])))continue;
    yield {title:text(titles[0]),url:links[0].attribs.value,date:text(dates[0])};
  }
}

// Parse only a small literal subset, with JSON.parse as the string decoder.
// Identifiers as values, calls, getters, template interpolation and functions
// cannot be represented. An unsupported object is skipped, never evaluated.
function quoted(s,start){let i=start+1,value='"';for(;i<s.length;i++){const c=s[i];if(c==='"')return {value:JSON.parse(value+'"'),end:i+1};if(c==='\n'||c==='\r')throw invalid('Newline in literal string');if(c!=='\\'){value+=c;continue;}const e=s[++i];if('"\\/bfnrt'.includes(e)){value+='\\'+e;continue;}if(e==='x'){const h=s.slice(i+1,i+3);if(!/^[a-f0-9]{2}$/i.test(h))throw invalid('Invalid hexadecimal string escape');value+='\\u00'+h;i+=2;continue;}if(e==='u'){const h=s.slice(i+1,i+5);if(!/^[a-f0-9]{4}$/i.test(h))throw invalid('Invalid Unicode string escape');value+='\\u'+h;i+=4;continue;}if(e==='v'){value+='\\u000b';continue;}if(e==="'"){value+="'";continue;}if(e==='0'&&!/\d/.test(s[i+1]||'')){value+='\\u0000';continue;}throw invalid('Unsupported literal string escape');}throw invalid('Unterminated literal string');}
function objectLiteral(s){let i=0;const out=Object.create(null),space=()=>{while(/\s/.test(s[i]||'')&&i<s.length)i++;};space();if(s[i++]!=='{')throw invalid('Not a literal object');while(i<s.length){space();if(s[i]==='}'){i++;space();if(i!==s.length)throw invalid('Trailing literal expression');return out;}let k;if(s[i]==='"'){const q=quoted(s,i);k=q.value;i=q.end;}else{const m=s.slice(i).match(/^[A-Za-z_$][\w$]*/);if(!m)throw invalid('Unsupported literal key');k=m[0];i+=k.length;}space();if(s[i++]!==':')throw invalid('Unsupported literal property');space();let v;if(s[i]==='"'){const q=quoted(s,i);v=q.value;i=q.end;}else{const m=s.slice(i).match(/^(?:-?(?:0|[1-9]\d*)(?:\.\d+)?|true|false|null)(?=\s*[,}])/);if(!m)throw invalid('Executable value is not permitted');v=JSON.parse(m[0]);i+=m[0].length;}if(['__proto__','constructor','prototype'].includes(k)||Object.hasOwn(out,k))throw invalid('Unsafe or duplicate literal property');out[k]=v;space();if(s[i]===','){i++;continue;}if(s[i]!=='}')throw invalid('Unsupported literal separator');}throw invalid('Unterminated literal object');}
function balanced(s,start,max=400000){let depth=0,quote=null,escape=false;for(let i=start;i<s.length&&i-start<max;i++){const c=s[i];if(quote){if(escape)escape=false;else if(c==='\\')escape=true;else if(c===quote)quote=null;continue;}if(['"',"'",'`'].includes(c)){quote=c;continue;}if(c==='['||c==='{')depth++;else if(c===']'||c==='}'){if(--depth===0)return s.slice(start,i+1);}}throw invalid('Unterminated bounded literal');}
export function extractStaticNews(body){
  if(typeof body!=='string'||new TextEncoder().encode(body).byteLength>LIMIT)throw invalid('Official static list exceeds its bound');
  const collections=[];
  for(const match of body.matchAll(/\[\{(?:id:\d+,date:|title:)/g)){
    const literal=balanced(body,match.index),rows=[];
    for(const m of literal.matchAll(/\{(?:id:\d+,date:|title:)/g))try{const r=objectLiteral(balanced(literal,m.index));if(typeof r.title==='string'&&typeof r.date==='string'&&typeof r.link==='string')rows.push({title:r.title,date:r.date,url:r.link});}catch{/* Unsupported objects are not executable inputs. */}
    if(rows.length>=2&&rows.length<=200)collections.push(rows);
  }
  if(collections.length!==1)throw invalid('Official static news array is missing or ambiguous');
  return collections[0];
}
export function extractBioMapNews(main,data){
  const dictionaries=[];
  for(const m of main.matchAll(/\b[A-Za-z_$][\w$]*=\{bannerTitle:"/g))try{const start=main.indexOf('{',m.index),d=objectLiteral(balanced(main,start));if(typeof d.newsDatatitle1==='string'&&/[\u3400-\u9fff]/.test(d.newsDatatitle1))dictionaries.push(d);}catch{/* Only literal message dictionaries qualify. */}
  if(dictionaries.length!==1||!main.includes('path:"/news/:id"'))throw invalid('Official BioMap translation or article route changed');
  const labels=dictionaries[0],rows=[],seen=new Set();
  const pattern=/\{id:(\d{1,6}),title:\{get label\(\)\{return [A-Za-z_$][\w$]*\("news\.(newsDatatitle\d+)"\)\}\},date:\{get label\(\)\{return [A-Za-z_$][\w$]*\("news\.(newsDatadate\d+)"\)\}\}/g;
  for(const m of data.matchAll(pattern)){if(seen.has(m[1])||m[2].replace('newsDatatitle','')!==m[3].replace('newsDatadate','')||typeof labels[m[2]]!=='string'||typeof labels[m[3]]!=='string')throw invalid('Official BioMap news mapping is ambiguous');seen.add(m[1]);rows.push({title:labels[m[2]],date:labels[m[3]],url:'https://www.biomap.com/news/'+m[1]});}
  if(rows.length<2||rows.length>200)throw invalid('Official BioMap news mapping changed');
  return rows;
}
function unique(values,label){const v=[...new Set(values)];if(v.length!==1)throw invalid('Official '+label+' reference changed');return v[0];}
function moduleEntry(body,def){const ns=nodes(parseDocument(body,{decodeEntities:true}));return unique(ns.filter(n=>n.name==='script'&&n.attribs?.type==='module'&&n.attribs.src).map(n=>url(new URL(n.attribs.src,def.url).href,[def.host])).filter(u=>u&&/^\/assets\/index[-.][A-Za-z0-9_-]+\.js$/.test(new URL(u).pathname)),'entry bundle');}
function importFile(body,pattern,base,def,label){const refs=[];for(const m of body.matchAll(pattern)){const u=url(new URL(m[1],base).href,[def.host]);if(u&&/^\/assets\/[A-Za-z0-9._-]+\.js$/.test(new URL(u).pathname))refs.push(u);}return unique(refs,label);}

export async function companyJSON(source,state,env,{request,record}){
  const def=validateCompanyJSON(source),c=source.config,transports=[];
  async function get(u){if(transports.length)await (env.SLEEP?env.SLEEP(c.request_interval_seconds*1000):new Promise(resolve=>setTimeout(resolve,c.request_interval_seconds*1000)));const response=await request(u,def.assetHost?[def.host,def.assetHost]:[def.host],env,{}, {allow_redirects:false});if(response.status!==200||response.url!==u||typeof response.body!=='string'||new TextEncoder().encode(response.body).byteLength>LIMIT)throw invalid('Official fixed public list response changed');transports.push({url:u,body_sha256:await digest(response.body),bytes:response.bytes??new TextEncoder().encode(response.body).byteLength});return response;}
  let response=await get(source.url),items;
  if(def.kind==='static'){
    const entry=moduleEntry(response.body,def);response=await get(entry);
    if(def.host==='www.zelixir.com'){
      const page=importFile(response.body,/import\(\s*"(\.\/NewsPage\.[A-Za-z0-9_-]+\.js)"\s*\)/g,entry,def,'news page bundle');response=await get(page);
      if(!/\.title\b/.test(response.body)||!/\.date\b/.test(response.body)||!/\.link\b/.test(response.body))throw invalid('Official news renderer fields changed');
      const data=importFile(response.body,/from\s*"(\.\/utils\.[A-Za-z0-9_-]+\.js)"/g,page,def,'news data bundle');response=await get(data);
    }
    items=extractStaticNews(response.body);
  }else if(def.kind==='biomap'){
    const entry=unique(nodes(parseDocument(response.body)).filter(n=>n.name==='script'&&n.attribs?.type==='module'&&n.attribs.src).map(n=>url(new URL(n.attribs.src,def.url).href,[def.assetHost])).filter(u=>u&&/^\/biomap-portal-web\/assets\/index-[A-Za-z0-9_-]+\.js$/.test(new URL(u).pathname)),'BioMap entry bundle');
    response=await get(entry);const main=response.body;
    function bioImport(body,pattern,base,label){return unique([...body.matchAll(pattern)].map(m=>url(new URL(m[1],base).href,[def.assetHost])).filter(u=>u&&/^\/biomap-portal-web\/assets\/(?:list|data)-[A-Za-z0-9_-]+\.js$/.test(new URL(u).pathname)),label);}
    const list=bioImport(main,/import\("(\.\/list-[A-Za-z0-9_-]+\.js)"\)/g,entry,'BioMap list bundle');response=await get(list);
    const data=bioImport(response.body,/from"(\.\/data-[A-Za-z0-9_-]+\.js)"/g,list,'BioMap data bundle');response=await get(data);items=extractBioMapNews(main,response.body);
  }else if(def.kind==='backlinks')items=htmlBacklinks(response.body,def);
  else if(def.kind==='kelun')items=kelunBacklinks(response.body);
  else items=parseItems(response.body,def);
  const articles=[],seen=new Set();for(const i of items){const title=clean(i.title),canonical_url=article(i.url,def);if(!canonical_url||seen.has(canonical_url)||!titleOK(title))continue;seen.add(canonical_url);articles.push({canonical_url,title,raw_date:i.date,local_date:i.date_local});if(articles.length===c.index_max_articles)break;}
  if(!articles.length)throw invalid('Official public list contains no reviewed titled entries');
  const index_fetched_at=new Date(env.NOW?.()??Date.now()).toISOString(),records=[];
  for(const a of articles){const d=def.kind==='wp'?gmtDate(a.raw_date):date(a.raw_date);const fields={canonical_url:a.canonical_url,external_id:a.canonical_url,title:a.title,content_text:'',published_at:d?.published_at??null};const item=await record(source,fields,{format:'official_index',content_level:'index_metadata',fulltext_status:'not_fetched',collection_mode:'index_metadata',classification_scope:'title_only',index_url:source.url,index_resolved_url:source.url,index_data_url:response.url,index_fetched_at,index_content_hash:transports.at(-1).body_sha256,index_transport_observations:transports,publication_date_raw:d?.publication_date_raw??null,publication_date_precision:d?.publication_date_precision??null,publication_date_missing:!d,...(def.kind==='wp'?{publication_date_local_raw:a.local_date??null,publication_date_timezone:'UTC from WordPress date_gmt'}:{}),source_company_id:source.company_id||null,...(new URL(a.canonical_url).hostname!==def.host?{article_destination:'publisher_backlinked_external_link'}:{}),...(def.kind==='daiichi'&&/\.pdf$/.test(a.canonical_url)?{article_destination:'official_pdf_link_metadata'}:{})},state,response);if(item)records.push(item);}
  const cleanState={...state};for(const k of ['article_urls','article_index','article_offset','detail_url','next_article_url'])delete cleanState[k];
  return {done:true,state:{...cleanState,query_version:COMPANY_JSON_VERSION,phase:'official_index_complete',collection_mode:'index_metadata',retrieved_total:(state.retrieved_total||0)+articles.length,matched_total:(state.matched_total||0)+records.length,bytes_total:(state.bytes_total||0)+transports.reduce((n,r)=>n+r.bytes,0),next_url:null},records,response};
}
