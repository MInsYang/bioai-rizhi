import test from 'node:test';
import assert from 'node:assert/strict';
import {rescuePoll} from './rescue-poll.js';
import {QUERY_VERSION} from './topics.js';
import {selectJournal} from './journals.js';
import recovery from '../../docs/bootstrap/bioai_source_recovery_20261225_v1.json' with {type:'json'};

const NOW=Date.parse('2026-12-26T02:00:00Z');
const ID='30000000-0000-4000-8000-000000000001';
const source=(adapter='europepmc',overrides={})=>({id:ID,name:'UNIT TEST verified source',registry_key:({europepmc:'europe-pmc',pubmed:'pubmed-eutils',crossref:'crossref'})[adapter]||'unit-test-source',
  adapter,url:'https://official.example/feed',source_type:['europepmc','pubmed','crossref','biorxiv'].includes(adapter)?'academic_api':'rss',
  verified:true,enabled:true,company_slug:null,company_name:null,company_name_en:null,
  config:{cloud_runtime_enabled:true,query_version:QUERY_VERSION,bootstrap_days:1,window_days:7},...overrides});
const epmc=(id='123',fields={})=>({source:'MED',id,pmid:id,doi:'10.1000/rescue-unit-test',
  title:'Machine learning virtual cell prediction',abstractText:'A foundation model predicts single-cell perturbation responses.',
  journalInfo:{journal:{title:'Nature Biotechnology',issn:'1087-0156'}},pubTypeList:{pubType:['Journal Article']},
  firstPublicationDate:'2026-12-25',...fields});
const epmcPage=(items,total=items.length,next)=>JSON.stringify({hitCount:total,resultList:{result:items},...(next?{nextCursorMark:next}:{})});
const envFor=(body,status=200,headers={})=>({FETCH:async()=>new Response(body,{status,headers})});
const rssSource=()=>source('rss',{company_slug:'unit-company',company_name:'测试公司',company_name_en:'Unit company',config:{
  cloud_runtime_enabled:true,query_version:QUERY_VERSION,allowed_hosts:['official.example'],official_feed_verified:true,
  official_industry_source:true,ai_biopharma_identity_verified:true}});
const feed=(items)=>'<rss><channel>'+items+'</channel></rss>';
const item=(url='https://official.example/research?a=1',body='We develop AI models for predicting single-cell perturbation responses.',title='Machine learning virtual cell prediction')=>
  `<item><title>${title}</title><link>${url.replaceAll('&','&amp;')}</link><description>${body}</description><pubDate>Fri, 25 Dec 2026 08:00:00 GMT</pubDate></item>`;

test('one Europe PMC page becomes the existing public shape and completes the date cursor',async()=>{
  let calls=0;
  const result=await rescuePoll(source(),null,{FETCH:async url=>{calls++;assert.equal(new URL(url).hostname,'www.ebi.ac.uk');return new Response(epmcPage([epmc()]));}},NOW);
  assert.equal(calls,1);assert.equal(result.done,true);assert.equal(result.checkpoint,null);
  assert.equal(result.updates.cursor_date,'2026-12-26');assert.equal(result.records.length,1);
  const row=result.records[0];
  assert.equal(row._key,'doi:10.1000/rescue-unit-test');assert.match(row.id,/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(row.content_text,epmc().abstractText);assert.equal(row.excerpt,row.content_text);
  assert.equal(row.fetched_at,new Date(NOW).toISOString());assert.equal(row.source_name,'UNIT TEST verified source');
  assert.equal(row.academic.journal_selection.tier,'selected');assert.deepEqual([row._focused,row._listed,row._academic,row._digest],[true,true,true,true]);
  assert.equal('raw_payload' in row,false);assert.equal('original' in row,false);
});

test('page continuation is a bounded durable state, not a completed cursor or a queue send',async()=>{
  const s=source(),before=structuredClone(s);let calls=0;
  const result=await rescuePoll(s,{}, {FETCH:async()=>{calls++;return new Response(epmcPage([epmc()],2,'NEXT'));},
    INGEST_QUEUE:{send(){assert.fail('Rescue polling must not send a queue message');}}},NOW);
  assert.equal(calls,1);assert.equal(result.done,false);assert.equal(result.checkpoint.page_cursor,'NEXT');
  assert.equal('cursor_date' in result.updates,false);assert.deepEqual(s,before);
  const next=await rescuePoll({...s,config:{...s.config,...result.updates}},result.checkpoint,{FETCH:async url=>{
    assert.equal(new URL(url).searchParams.get('cursorMark'),'NEXT');return new Response(epmcPage([epmc('124',{doi:'10.1000/second'})],2));}},NOW);
  assert.equal(next.done,true);assert.equal(next.updates.cursor_date,'2026-12-26');assert.equal(next.stats.retrieved_total,2);
});

test('failed or repeated upstream pages cannot mutate the saved checkpoint',async()=>{
  const first=await rescuePoll(source(),null,envFor(epmcPage([epmc()],2,'NEXT')),NOW);
  const saved=structuredClone(first.checkpoint);
  await assert.rejects(rescuePoll(source(),saved,envFor(epmcPage([epmc()],2,'NEXT')),NOW),/repeated page/);
  assert.deepEqual(saved,first.checkpoint);
  await assert.rejects(rescuePoll(source(),saved,envFor(epmcPage([],2,'NEXT')),NOW),/empty page/);
  assert.deepEqual(saved,first.checkpoint);
});

test('query version changes discard stale paging state',async()=>{
  const result=await rescuePoll(source(),{query_version:'obsolete',target_date:'2001-01-01',from:'2000-01-01',to:'2000-01-02',page_cursor:'BAD'},
    {FETCH:async url=>{assert.equal(new URL(url).searchParams.get('cursorMark'),'*');assert.ok(!url.includes('2000-01'));return new Response(epmcPage([]));}},NOW);
  assert.equal(result.updates.cursor_date,'2026-12-26');
});

test('upstream title fallbacks and empty abstracts never enter the rescue body corpus',async()=>{
  for(const abstractText of ['',undefined,'Machine learning virtual cell prediction']) {
    const result=await rescuePoll(source(),null,envFor(epmcPage([epmc('123',{abstractText})])),NOW);
    assert.deepEqual(result.records,[]);assert.equal(result.stats.without_body,1);
  }
  const s=rssSource();
  for(const body of ['', 'Machine learning virtual cell prediction']) {
    const result=await rescuePoll(s,null,envFor(feed(item(undefined,body))),NOW);
    assert.deepEqual(result.records,[]);assert.equal(result.stats.without_body,1);
  }
});

test('default academic gates exclude unselected venues, preprints and incidental AI mentions',async()=>{
  const selected=epmc(),outside=epmc('124',{doi:'10.1000/outside',journalInfo:{journal:{title:'Unlisted journal',issn:'1087-0156'}}}),
    preprint=epmc('PPR125',{source:'PPR',pmid:null,doi:'10.1000/preprint',pubTypeList:{pubType:['Preprint']}}),
    incidental=epmc('126',{doi:'10.1000/incidental',title:'Making AI-supported science accountable',abstractText:'AlphaFold transformed protein structure prediction. Researchers must be able to contest automated research governance.'});
  const result=await rescuePoll(source(),null,envFor(epmcPage([selected,outside,preprint,incidental])),NOW);
  const picked=result.records.filter(r=>r._focused);
  assert.deepEqual(picked.map(r=>r.academic.doi),[selected.doi]);
  assert.equal(result.records.find(r=>r.academic.doi===outside.doi)._listed,false);
  const pre=result.records.find(r=>r.academic.doi===preprint.doi);assert.equal(pre._digest,false);assert.ok(pre._key.startsWith('url:'));
  assert.ok(!result.records.some(r=>r.academic.doi===incidental.doi && r._listed));
});

test('DOI identity and UUID coalesce scholarly copies; PMID is the next fallback',async()=>{
  const a=await rescuePoll(source(),null,envFor(epmcPage([epmc('123',{doi:'https://doi.org/10.1000/RESCUE-UNIT-TEST'})])),NOW);
  const b=await rescuePoll(source(),null,envFor(epmcPage([epmc('456',{doi:'10.1000/rescue-unit-test'})])),NOW+1000);
  assert.equal(a.records[0]._key,b.records[0]._key);assert.equal(a.records[0].id,b.records[0].id);
  const p=await rescuePoll(source(),null,envFor(epmcPage([epmc('789',{doi:null})])),NOW);
  assert.equal(p.records[0]._key,'pmid:789');
});

test('RSS keeps real text and canonicalizes tracking and query order for URL deduplication',async()=>{
  const s=rssSource();const first=await rescuePoll(s,null,envFor(feed(item('https://official.example/research?z=2&utm_source=test&a=1#fragment'))),NOW);
  const row=first.records[0];assert.equal(row._key,'url:https://official.example/research?a=1&z=2');
  assert.equal(row.company_name,'测试公司');assert.equal(row.company_name_en,'Unit company');assert.equal(row._academic,false);assert.equal(row._focused,true);
  const repeated=await rescuePoll(s,null,envFor(feed(item('https://official.example/research?z=2&a=1')+item('https://official.example/research?a=1&z=2'))),NOW);
  assert.equal(repeated.records.length,1);assert.equal(repeated.stats.duplicates,1);
});

test('RSS conditional validators persist in config and a 304 fabricates no content',async()=>{
  const s=rssSource();s.config.etag='"persisted"';s.config.last_modified='Fri, 25 Dec 2026 08:00:00 GMT';
  const result=await rescuePoll(s,null,{FETCH:async(_url,opts)=>{assert.equal(opts.headers['If-None-Match'],'"persisted"');
    assert.equal(opts.headers['If-Modified-Since'],s.config.last_modified);return new Response(null,{status:304});}},NOW);
  assert.deepEqual(result.records,[]);assert.equal(result.done,true);assert.equal(result.updates.etag,'"persisted"');
  assert.equal(result.updates.last_modified,s.config.last_modified);assert.equal('cursor_date' in result.updates,false);
});

test('PubMed search and EFetch stay separate turns and real abstracts preserve journal gating',async()=>{
  const s=source('pubmed');
  const search=await rescuePoll(s,null,{FETCH:async(_url,opts)=>{assert.equal(opts.method,'POST');return new Response(JSON.stringify({esearchresult:{count:'1',idlist:['123']}}));}},NOW);
  assert.equal(search.done,false);assert.equal(search.checkpoint.phase,'fetch');assert.equal(search.records.length,0);
  const xml='<PubmedArticleSet><PubmedArticle><MedlineCitation><PMID>123</PMID><Article><ArticleTitle>Machine learning virtual cell prediction</ArticleTitle><Abstract><AbstractText>A foundation model predicts single-cell perturbation responses.</AbstractText></Abstract><Journal><Title>Nature</Title><ISSN>0028-0836</ISSN></Journal><ArticleDate><Year>2026</Year><Month>Dec</Month><Day>25</Day></ArticleDate></Article></MedlineCitation><PubmedData><ArticleIdList><ArticleId IdType="doi">10.1000/pubmed-unit</ArticleId></ArticleIdList></PubmedData></PubmedArticle></PubmedArticleSet>';
  const fetched=await rescuePoll(s,search.checkpoint,envFor(xml),NOW);
  assert.equal(fetched.records[0]._key,'doi:10.1000/pubmed-unit');assert.equal(fetched.records[0]._digest,true);
  const empty=await rescuePoll(s,search.checkpoint,envFor(xml.replace(/<Abstract>[\s\S]*?<\/Abstract>/,'')),NOW);
  assert.deepEqual(empty.records,[]);assert.equal(empty.stats.without_body,1);
});

test('official HTML TOC and each article are separate turns with the original allowlist and body selector',async()=>{
  const s=source('official_html',{url:'https://official.example/news',source_type:'newsroom',config:{cloud_runtime_enabled:true,query_version:'industry-2026-10-v2',
    official_html_verified:true,allowed_hosts:['official.example'],article_path_prefixes:['/article/'],article_selector:'.release',index_max_articles:1,
    official_industry_source:true,ai_biopharma_identity_verified:true}});
  const toc=await rescuePoll(s,null,envFor('<a href="/article/one?utm_source=test">Official item</a>'),NOW);
  assert.equal(toc.done,false);assert.equal(toc.records.length,0);assert.equal(toc.checkpoint.article_urls.length,1);
  const html='<h1>Machine learning virtual cell prediction</h1><div class="release"><p>We develop artificial intelligence foundation models that predict single-cell perturbation responses and biological data.</p></div>';
  const article=await rescuePoll(s,toc.checkpoint,envFor(html),NOW);
  assert.equal(article.done,true);assert.equal(article.records[0].published_at,null);assert.equal(article.records[0]._focused,true);
  const bad={...toc.checkpoint,article_urls:['https://unverified.example/article/one']};
  await assert.rejects(rescuePoll(s,bad,{FETCH:async()=>assert.fail('Cross-host article must not be fetched')},NOW),/allowlist/);
});

test('approved title-only public indexes stay blank and cannot enter lists or digests',async()=>{
  const spec=recovery.sources.find(s=>s.registry_key==='novartis-global-hexml');
  const s=source('public_index',{...spec,id:ID,name:spec.name,source_type:'newsroom',verified:true,enabled:true,
    config:{...spec.config,cloud_runtime_enabled:true}});
  const body='<hexML><head><title>Novartis Pharma AG</title></head><body><press_releases><press_release id="100" joint_id="101" language="en" type="5"><headline>UNIT TEST official AI drug discovery announcement</headline><published date="2026-12-25T08:00:00"/><location href="https://rss.globenewswire.com/HexMLItem/Content/FullText/Attachments/All/Identifier/101/language/en/keywordtags/true//timezone/UTC"/></press_release></press_releases></body></hexML>';
  const result=await rescuePoll(s,null,envFor(body),NOW);
  assert.equal(result.records.length,1);const row=result.records[0];
  assert.equal(row.content_text,'');assert.equal(row.excerpt,'');assert.equal(row.content_level,'index_metadata');assert.equal(row.fulltext_status,'not_fetched');
  assert.deepEqual([row._focused,row._listed,row._digest],[false,false,false]);assert.equal(row.provenance.index_url,s.url);
  assert.equal(result.stats.collection_mode,'index_metadata');
});

test('disabled, unverified, unsupported and unconfigured sources fail before any fetch',async()=>{
  const invalid=[{verified:false},{enabled:false},{adapter:'discover'},{adapter:'youtube_websub'},{url:'http://official.example/feed'},
    {url:'https://user:password@official.example/feed'},{config:{cloud_runtime_enabled:false}},{config:{}}];
  for(const override of invalid)await assert.rejects(rescuePoll(source('rss',override),null,{FETCH:async()=>assert.fail('Invalid source fetched')},NOW),e=>e.permanent===true);
  await assert.rejects(rescuePoll(rssSource(),null,{FETCH:async()=>new Response('',{status:302,headers:{Location:'https://unverified.example/feed'}})},NOW),/allowlist/);
});

test('HTTP backoff and byte bounds are inherited without swallowing the original error',async()=>{
  await assert.rejects(rescuePoll(source(),null,envFor('busy',429,{'Retry-After':'240'}),NOW),e=>e.http_status===429 && e.retry_after===240);
  await assert.rejects(rescuePoll(source(),null,envFor('x',200,{'Content-Length':'1500001'}),NOW),/bounded page size/);
  await assert.rejects(rescuePoll(source(),null,envFor('x'.repeat(1_500_001)),NOW),/bounded page size/);
});

test('checkpoint and feed record-count bounds fail closed instead of silently advancing',async()=>{
  await assert.rejects(rescuePoll(source(),{query_version:QUERY_VERSION,target_date:'2026-12-26',padding:'x'.repeat(262144)},
    {FETCH:async()=>assert.fail('Oversized checkpoint fetched')},NOW),/checkpoint exceeds/);
  await assert.rejects(rescuePoll(rssSource(),null,envFor(feed(Array.from({length:41},(_,i)=>item('https://official.example/research/'+i)).join(''))),NOW),/40 items/);
});

test('Crossref keeps the selected venue, single-page offsets and unknown publication dates',async()=>{
  const s=source('crossref');s.config.journal_ids=['nature-biotechnology'];
  const work=(id,fields={})=>({DOI:'10.1000/crossref-'+id,title:['Machine learning virtual cell prediction'],
    type:'journal-article','container-title':['Nature Biotechnology'],ISSN:['1087-0156'],
    abstract:'<p>A foundation model predicts single-cell perturbation responses.</p>',
    'published-online':{'date-parts':[[2026,12]]},...fields});
  const body=items=>JSON.stringify({status:'ok','message-type':'work-list',message:{items,'total-results':2}});
  const first=await rescuePoll(s,null,{FETCH:async url=>{assert.equal(new URL(url).searchParams.get('rows'),'20');return new Response(body([work('one')]));}},NOW);
  assert.equal(first.done,false);assert.equal(first.checkpoint.offset,1);assert.equal(first.records[0].published_at,null);
  assert.equal(first.records[0]._focused,true);assert.equal('cursor_date' in first.updates,false);
  const second=await rescuePoll(s,first.checkpoint,envFor(body([work('two',{abstract:undefined})])),NOW);
  assert.equal(second.done,true);assert.equal(second.records.length,0);assert.equal(second.stats.without_body,1);
});

test('preprint versions preserve their actual versioned URL identity and remain outside the default desk',async()=>{
  const s=source('biorxiv');
  const page=version=>JSON.stringify({messages:[{status:'ok',total:1}],collection:[{doi:'10.1101/2026.12.25.123456',version,
    title:'Machine learning virtual cell prediction',abstract:'A foundation model predicts single-cell perturbation responses.',date:'2026-12-25'}]});
  const a=await rescuePoll(s,null,envFor(page('1')),NOW),b=await rescuePoll(s,null,envFor(page('2')),NOW);
  assert.notEqual(a.records[0]._key,b.records[0]._key);assert.ok(a.records[0]._key.endsWith('v1'));
  assert.equal(a.records[0].academic.status,'preprint');assert.equal(selectJournal(a.records[0].academic).tier,'preprint');
  assert.deepEqual([a.records[0]._focused,a.records[0]._listed,a.records[0]._digest],[false,false,false]);
});

test('trial registry snapshots update registry metadata and never fabricate news or study results',async()=>{
  const spec=recovery.sources.find(s=>s.registry_key==='ctgov-biontech');
  const s=source('public_index',{...spec,id:ID,verified:true,enabled:true,config:{...spec.config,cloud_runtime_enabled:true}});
  const calls=[],sleeps=[];
  const result=await rescuePoll(s,null,{SLEEP:async ms=>sleeps.push(ms),FETCH:async url=>{
    calls.push(url);
    if(url==='https://clinicaltrials.gov/api/v2/version')return new Response(JSON.stringify({dataTimestamp:'2026-12-25T08:00:00Z'}));
    assert.equal(url,s.url);
    return new Response(JSON.stringify({studies:[{protocolSection:{identificationModule:{nctId:'NCT12345678',briefTitle:'UNIT TEST registered study title'},
      sponsorCollaboratorsModule:{leadSponsor:{name:s.config.lead_sponsor}},statusModule:{lastUpdatePostDateStruct:{date:'2026-12-24'}}}}]}));
  }},NOW);
  assert.equal(calls.length,2);assert.deepEqual(sleeps,[3000]);assert.deepEqual(result.records,[]);
  assert.equal(result.updates.last_collection.registry.processed_on,'2026-12-25');
  assert.equal(result.updates.last_collection.registry.items.length,1);assert.equal(result.stats.collection_mode,'registry_snapshot');
});

test('a title longer than the shared title limit still cannot masquerade as RSS body text',async()=>{
  const title='Machine learning virtual cell prediction '+'x'.repeat(1200);
  const result=await rescuePoll(rssSource(),null,envFor(feed(item(undefined,'',title))),NOW);
  assert.equal(result.records.length,0);assert.equal(result.stats.without_body,1);
});
