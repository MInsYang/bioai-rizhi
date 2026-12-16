import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,webcrypto} from 'node:crypto';
import {sectionIndex,validateSectionSource,SECTION_QUERY_VERSION} from './section-index.js';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const hash=s=>createHash('sha256').update(s).digest('hex');
function source(overrides={}) {
  const url='https://www.example.com/news';
  const s={adapter:'official_html',registry_key:'section-example-'+hash(url).slice(0,10),url,company_id:'company-1',config:{collection_mode:'index_metadata',official_index_verified:true,official_html_verified:true,query_version:SECTION_QUERY_VERSION,index_max_articles:8,allowed_hosts:['www.example.com'],index_resolved_url:url,request_interval_seconds:2,company_identity:{canonical_slug:'example',official_website:'https://www.example.com/'},robots:{http_status:200,allowed_source:true},index_observation:{url,http_status:200,body_sha256:hash('reviewed live HTML')},collection_mode_review:{decision:'approved_index_metadata',index_url:url,validated_index_sha256:hash('reviewed live HTML')},section_contract:{version:1,rules:[{card_selector:'article.news-card',anchor_selector:'a',title_selector:'h3'}],article_patterns:[{path_segments:[{literal:'news'},{kind:'slug'}]}]}}};
  Object.assign(s.config,overrides);return s;
}
const card=(id,title='An official research announcement',date='<time datetime="2026-12-01">December 1, 2026</time>')=>`<article class="news-card"><a href="/news/${id}"><h3>${title}</h3></a>${date}</article>`;
async function run(body,s=source(),state={},recordFilter=()=>true,responseOverrides={}) {
  const calls=[],recordCalls=[];
  const result=await sectionIndex(s,state,{NOW:()=>Date.UTC(2030,0,1)}, {
    request:async(...args)=>{calls.push(args);return {status:200,url:s.config.index_resolved_url,body,bytes:Buffer.byteLength(body),...responseOverrides};},
    record:async(src,fields,payload,st,res)=>{recordCalls.push({src,fields,payload,st,res});return recordFilter(fields) ? {fields,payload} : null;}
  });return {result,calls,recordCalls};
}
test('fetches one index and returns standard blank-body metadata with explicit dates',async()=>{
  const {result,calls,recordCalls}=await run(card('one','An &amp; B announcement'));
  assert.equal(calls.length,1);assert.equal(calls[0][0],'https://www.example.com/news');assert.deepEqual(calls[0][4],{allow_redirects:false});
  assert.equal(result.done,true);assert.equal(result.records.length,1);
  assert.deepEqual(result.records[0].fields,{canonical_url:'https://www.example.com/news/one',external_id:'https://www.example.com/news/one',title:'An & B announcement',content_text:'',published_at:'2026-12-01T00:00:00.000Z'});
  const p=result.records[0].payload;assert.equal(p.fulltext_status,'not_fetched');assert.equal(p.content_level,'index_metadata');assert.equal(p.classification_scope,'title_only');assert.equal(p.publication_date_raw,'2026-12-01');assert.equal(p.publication_date_precision,'date');assert.equal(p.publication_date_missing,false);assert.equal(p.index_content_hash,hash(card('one','An &amp; B announcement')));assert.equal(recordCalls[0].src.company_id,'company-1');
});
test('drops navigation, hidden and script cards, preserving article headers',async()=>{
  const bad=['nav','header','footer','aside','template','script'].map(tag=>`<${tag}>${card(tag)}</${tag}>`).join('')+`<div class="nav-menu">${card('navclass')}</div><div hidden>${card('hidden')}</div><div aria-hidden="true">${card('aria')}</div><div style="display:none">${card('display')}</div><div class="w-condition-invisible">${card('webflow')}</div>`;
  const {result}=await run(bad+`<article class="news-card"><header><a href="/news/good"><h3>Official Chinese title 中国公司研究进展</h3></a></header></article>`);
  assert.deepEqual(result.records.map(r=>r.fields.canonical_url),['https://www.example.com/news/good']);
});
test('rejects PDFs, assets, offsite and dangerous links, empty or generic titles',async()=>{
  const links=['https://evil.example/news/offsite','http://www.example.com/news/http','javascript:alert(1)','https://www.example.com.evil.org/news/fake','https://user:pass@www.example.com/news/auth','/news/report.pdf','/news/report%2Epdf','/news/report.pdf/','/news/presentation.PDF?download=1','/news/%2fescape','/news/a?category=all','/news/file.mp3'];
  const bad=links.map((u,i)=>`<article class="news-card"><a href="${u}"><h3>Invalid example ${i} article</h3></a></article>`).join('')+card('empty','')+card('generic','Publications & presentations')+card('read','Read More');
  const {result}=await run(bad+card('valid'));assert.equal(result.records.length,1);assert.equal(result.records[0].fields.canonical_url,'https://www.example.com/news/valid');
});
test('never infers dates from URL, headline, copyright, summary or fetch clock',async()=>{
  const body=card('2026-12-16','A symposium on December 16, 2026','<p>Join our event December 17, 2026</p><span>2026</span>')+'<footer>December 20, 2026</footer>';
  const {result}=await run(body);const r=result.records[0];assert.equal(r.fields.published_at,null);assert.equal(r.payload.publication_date_raw,null);assert.equal(r.payload.publication_date_precision,null);assert.equal(r.payload.publication_date_missing,true);
});
test('isolated dates, strict calendar validity and conflicting dates',async()=>{
  const {result}=await run(card('valid','中文公司正式发布最新科研成果','<span class="date">2026 年 12 月 16 日</span>')+card('invalid','Another invalid date announcement','<time datetime="2026-02-30">2026-02-30</time>')+card('conflict','Two unlabelled calendar dates','<span class="date">2026-12-01</span><span class="date">2026-12-02</span>'));
  assert.equal(result.records[0].fields.published_at,'2026-12-16T00:00:00.000Z');assert.equal(result.records[1].fields.published_at,null);assert.equal(result.records[2].fields.published_at,null);
});
test('numeric ambiguous dates need a reviewed format and English month dates accept compact commas',async()=>{
  const body=card('numeric','Numeric calendar date announcement','<span class="date">11/12/2026</span>');
  assert.equal((await run(body)).result.records[0].fields.published_at,null);
  assert.equal((await run(body,source({date_format:'MDY'}))).result.records[0].fields.published_at,'2026-11-12T00:00:00.000Z');
  assert.equal((await run(body,source({date_format:'DMY'}))).result.records[0].fields.published_at,'2026-12-11T00:00:00.000Z');
  assert.equal((await run(card('compact','Compact calendar date announcement','<p class="date">Dec 16,2026</p>'))).result.records[0].fields.published_at,'2026-12-16T00:00:00.000Z');
});
test('does not borrow adjacent-card dates and handles repaired HTML and entities',async()=>{
  const body='<div>'+card('missing','First research result without date','')+card('dated','Second research result &amp; findings','<span>November 2, 2026</span>')+'</div>';
  const {result}=await run(body);assert.equal(result.records[0].fields.published_at,null);assert.equal(result.records[1].fields.published_at,'2026-11-02T00:00:00.000Z');assert.equal(result.records[1].fields.title,'Second research result & findings');
});
test('deduplicates, caps at eight, accumulates metrics and clears stale detail checkpoints',async()=>{
  const body=card('0')+card('0')+Array.from({length:12},(_,i)=>card(String(i+1))).join('');
  const {result,calls}=await run(body,source(),{article_urls:['https://evil.example/detail'],article_index:3,detail_url:'https://evil.example/detail',retrieved_total:10,matched_total:7,bytes_total:100},f=>!f.canonical_url.endsWith('/2'));
  assert.equal(calls.length,1);assert.equal(result.records.length,7);assert.equal(result.state.retrieved_total,18);assert.equal(result.state.matched_total,14);assert.equal(result.state.bytes_total,100+Buffer.byteLength(body));assert(!Object.hasOwn(result.state,'article_urls'));assert(!Object.hasOwn(result.state,'detail_url'));assert.equal(result.state.next_url,null);
});
test('reviewed same-domain redirect is explicit and a changed response URL fails',async()=>{
  const s=source({index_resolved_url:'https://www.example.com/news/'});
  assert.equal((await run(card('good'),s)).calls[0][4].allow_redirects,true);
  await assert.rejects(run(card('good'),s,{},()=>true,{url:'https://evil.example/news/'}),/reviewed index response/);
  await assert.rejects(run(card('good'),s,{},()=>true,{status:403}),/reviewed index response/);
});
test('source identity, evidence, limits and selectors are checked before requesting',async()=>{
  for(const mutate of [s=>s.registry_key='iambic-official-newsroom',s=>s.config.query_version='changed',s=>s.config.collection_mode='fulltext',s=>s.config.allowed_hosts=['evil.example'],s=>s.config.robots.allowed_source=false,s=>s.config.index_max_articles=9,s=>s.config.request_interval_seconds=0,s=>s.config.collection_mode_review.validated_index_sha256='0'.repeat(64),s=>s.config.section_contract.rules[0].title_selector='h3,body',s=>s.config.section_contract.article_patterns[0].path_segments=[{kind:'regex',value:'(a+)+'}]]) {
    const s=source();mutate(s);let requests=0;
    await assert.rejects(sectionIndex(s,{}, {},{request:async()=>{requests++;},record:async()=>{}}));assert.equal(requests,0);
  }
  assert.equal((await validateSectionSource(source())).index_max_articles,8);
});
test('changed markup, oversized HTML and absent declared title fail closed',async()=>{
  await assert.rejects(run('<article class="new-layout"><a href="/news/good"><h3>New and unreviewed layout</h3></a></article>'),/no reviewed titled/);
  await assert.rejects(run('x'.repeat(1_500_001)),/bounded HTML/);
  await assert.rejects(run('<article class="news-card"><a href="/news/good"><p>Summary cannot replace the absent title</p></a></article>'),/no reviewed titled/);
});
test('query-string article IDs preserve original parameters and reject navigation queries',async()=>{
  const s=source();s.config.section_contract.article_patterns=[{path_segments:[{literal:'index.php'}],query_keys:['c','id'],fixed_query:{c:'show'}}];
  const body=['?c=category&id=37','?c=show&id=abc','?c=show&id=1179&utm_source=test'].map((q,i)=>`<article class="news-card"><a href="/index.php${q}"><h3>公司已发布研究新闻条目 ${i}</h3></a></article>`).join('');
  const {result}=await run(body,s);assert.equal(result.records.length,1);assert.equal(result.records[0].fields.canonical_url,'https://www.example.com/index.php?c=show&id=1179');
});
test('date embedded in an explicitly reviewed title field is kept as date, not title',async()=>{
  const s=source({strip_title_date_prefix:true});
  const {result}=await run(card('chinese','2026-06-03 重磅喜讯：中国公司正式获批重点实验室',''),s);
  assert.equal(result.records[0].fields.title,'重磅喜讯：中国公司正式获批重点实验室');assert.equal(result.records[0].fields.published_at,'2026-06-03T00:00:00.000Z');
});

test('does not borrow publication dates from adjacent external recommendation cards',async()=>{
  const body='<div>'+card('missing','Official article without its own date','')+'<article class="news-card"><a href="https://external.example/story"><h3>External recommendation article title</h3></a><time datetime="2026-12-16">December 16, 2026</time></article></div>';
  const {result}=await run(body);assert.equal(result.records.length,1);assert.equal(result.records[0].fields.published_at,null);
});
test('press wire is a card destination only and never a request host',async()=>{
  const s=source({article_hosts:['www.prnewswire.com']});
  s.config.section_contract.article_patterns.push({path_segments:[{literal:'news-releases'},{kind:'slug'}]});
  const link='https://www.prnewswire.com/news-releases/company-release-1234.html';
  const block=url=>card('launch').replace('/news/launch',url);
  const {result,calls}=await run(block(link)+block(link.replace('.com/','.com.evil.invalid/')),s);
  assert.equal(calls.length,1);assert.deepEqual(calls[0][1],['www.example.com']);
  assert.deepEqual(result.records.map(x=>x.fields.canonical_url),[link]);
  await assert.rejects(run(block(link),source({article_hosts:['evil.invalid']})),/press wire/);
});
test('recognizes isolated ordinal dates and microdata headers, not site headers',async()=>{
  const s=source();s.config.section_contract.rules[0].card_selector='section.post';
  const post=type=>`<section class="post" itemtype="https://schema.org/${type}"><header><a href="/news/${type}"><h3>Valid press announcement</h3></a></header><span>Jun 29th, 2026</span></section>`;
  const {result}=await run(post('NewsArticle')+post('Organization'),s);
  assert.equal(result.records.length,1);
  assert.equal(result.records[0].fields.published_at,'2026-06-29T00:00:00.000Z');
  await assert.rejects(run(card('item'),source({reviewed_noscript_metadata:true})),/fallback/);
  await assert.rejects(run(card('item'),source({reviewed_form_id:'form1'})),/form/);
});
test('only the two reviewed J&J landing URLs are equivalent',async()=>{
  const url='https://www.jnj.com/innovativemedicine';
  const s=source({allowed_hosts:['www.jnj.com'],index_resolved_url:url+'/',company_identity:{
    canonical_slug:'johnson-johnson-innovative-medicine',official_website:url}});
  s.url=url;s.registry_key='section-johnson-johnson-innovative-medicine-'+hash(url).slice(0,10);
  s.config.collection_mode_review.index_url=url;s.config.index_observation.url=url;
  const r=await run(card('test'),s,{},()=>true,{url});assert.equal(r.result.records.length,1);
  await assert.rejects(run(card('test'),s,{},()=>true,{url:url+'?other=1'}),/changed/);
});
