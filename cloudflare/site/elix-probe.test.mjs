import test from 'node:test';
import assert from 'node:assert/strict';
import {webcrypto} from 'node:crypto';
import spec from '../../docs/bootstrap/bioai_public_releases_v1.json' with {type:'json'};
import recovery from '../../docs/bootstrap/bioai_source_recovery_20261225_v1.json' with {type:'json'};
import {elixTags,softwareReleases} from './software-releases.js';
import {consume} from './ingestion.js';
if(!globalThis.crypto)globalThis.crypto=webcrypto;
const root='https://github.com/elix-tech/kmol/releases';
const probe=recovery.release_probe.url;
const tags=Array.from({length:10},(_,i)=>'v2.'+(10-i));
const known=tags.slice(0,8).map(t=>({canonical_url:root+'/tag/'+t}));
const source=()=>{const s=structuredClone(spec.sources.find(s=>s.registry_key==='software-elix'));s.id='30000000-0000-4000-8000-000000000001';s.config.release_probe=probe;return s;};
const entry=(tag,i=0)=>`<entry><id>tag:github.com,2008:Repository/${recovery.release_probe.repository_id}/${tag}</id><title>Untrusted release title ${i}</title><updated>2026-12-25T01:02:03Z</updated><link rel="alternate" type="text/html" href="${root}/tag/${tag}"/><content type="html">&lt;script&gt;doBadThing()&lt;/script&gt;</content></entry>`;
const feed=(values=tags)=>`<?xml version="1.0" encoding="UTF-8"?><feed xmlns="http://www.w3.org/2005/Atom"><id>tag:github.com,2008:${root}</id><link rel="self" type="application/atom+xml" href="${probe}"/><link rel="alternate" type="text/html" href="${root}"/>${values.map(entry).join('')}</feed>`;
const release={id:110,draft:false,prerelease:false,tag_name:tags[0],published_at:'2023-08-28T10:03:04Z',url:'https://api.github.com/repos/elix-tech/kmol/releases/110',html_url:known[0].canonical_url,body:'Do not publish release notes'};
const response=(url,body,status=200)=>({url,status,body,bytes:Buffer.byteLength(body),headers:new Headers()});
async function run(options={}) {
  const s=options.source||source(),requests=[],writes=[],lookups=[];
  const result=await softwareReleases(s,{offset:7},{NOW:()=>Date.UTC(2026,11,25)}, {
    knownReleases:options.withoutLookup?undefined:async id=>{lookups.push(id);if(options.lookupError)throw options.lookupError;return options.known??known;},
    request:async(url,hosts,env,headers,requestOptions)=>{
      requests.push({url,hosts,headers,options:requestOptions});
      if(url===probe){
        if(options.probeError)throw options.probeError;
        return response(options.probeURL||url,options.xml??feed(),options.probeStatus??200);
      }
      assert.equal(url,s.url,'Only the original approved REST URL may be used for fallback');
      return response(url,JSON.stringify([release]));
    },
    record:async(src,fields,payload)=>{writes.push({fields,payload});return {fields,payload};},
  });
  return {result,requests,writes,lookups};
}

test('Elix Atom yields only the first eight exact repository release URLs',()=>{
  assert.deepEqual(elixTags(feed()),known.map(r=>r.canonical_url));
  assert.deepEqual(elixTags(feed().replaceAll('2026-12-25T01:02:03Z','not-a-publication-date')),known.map(r=>r.canonical_url));
});

test('Atom identity, bounded XML, duplicate and cross-repository links are rejected',()=>{
  const valid=feed();
  const invalid=[
    '', '<feed>', '<!DOCTYPE feed>'+valid, '<!ENTITY x "unsafe">'+valid,
    ' '.repeat(500001)+valid,
    valid.replace('tag:github.com,2008:'+root,'tag:github.com,2008:https://github.com/other/repo/releases'),
    valid.replace('href="'+probe+'"','href="'+probe+'?other=1"'),
    valid.replace('href="'+root+'"','href="https://other.example/releases"'),
    feed([]),feed(Array(41).fill('v2.0')),
    valid.replace('Repository/'+recovery.release_probe.repository_id+'/','Repository/123456/'),
    valid.replace('href="'+known[0].canonical_url+'"','href="https://github.com/other/repo/releases/tag/'+tags[0]+'"'),
    valid.replace('href="'+known[0].canonical_url+'"','href="'+known[0].canonical_url+'?redirect=1"'),
    valid.replace('href="'+known[0].canonical_url+'"','href="http://github.com/elix-tech/kmol/releases/tag/'+tags[0]+'"'),
    valid.replace('href="'+known[0].canonical_url+'"','href="https://github.com:443/elix-tech/kmol/releases/tag/'+tags[0]+'"'),
    feed(['../private']),feed(['v2.0', 'v2.0']),
    feed([...tags.slice(0,9),tags[0]]),
    valid.replace('</entry>','<link rel="alternate" href="'+known[0].canonical_url+'"/></entry>'),
  ];
  for(const [i,xml]of invalid.entries())assert.throws(()=>elixTags(xml),{permanent:true},'invalid fixture '+i);
});

test('unchanged confirmed releases skip REST and all raw record writes',async()=>{
  const r=await run();
  assert.deepEqual(r.requests.map(r=>r.url),[probe]);
  assert.deepEqual(r.requests[0].hosts,['github.com']);
  assert.equal(r.requests[0].headers.Accept,'application/atom+xml');
  assert.equal(r.requests[0].headers.Authorization,undefined);
  assert.equal(r.requests[0].options.allow_redirects,false);
  assert.deepEqual(r.lookups,[source().id]);
  assert.equal(r.result.done,true);assert.deepEqual(r.result.records,[]);assert.deepEqual(r.writes,[]);
  assert.equal(r.result.state.release_probe,'atom_unchanged');
  assert.equal(r.result.state.retrieved_total,8);assert.equal(r.result.state.matched_total,0);
  assert.equal(r.result.state.offset,7);
});

test('new, missing or reordered tags require REST and keep its publication date and stable ID',async()=>{
  const scenarios=[{xml:feed(['v3.0',...tags.slice(0,9)])},{known:[]},{known:known.slice(0,7)},
    {known:[...known].reverse()},{xml:feed([...tags].reverse())}];
  for(const args of scenarios){
    const r=await run(args);
    assert.deepEqual(r.requests.map(x=>x.url),[probe,source().url]);
    assert.equal(r.requests[1].options.allow_redirects,false);
    assert.equal(r.result.state.release_probe,undefined);
    assert.equal(r.writes.length,1);
    const {fields,payload}=r.writes[0];
    assert.equal(fields.published_at,release.published_at);
    assert.equal(fields.external_id,'elix-tech/kmol:110');
    assert.equal(fields.title,'elix-tech/kmol · GitHub Release '+tags[0]);
    assert.equal(fields.content_text,'');
    assert.equal(payload.publication_date_raw,release.published_at);
    assert.equal(payload.content_level,'index_metadata');
    assert.equal(payload.fulltext_status,'not_fetched');
    assert.equal(payload.index_url,source().url);
    assert.ok(!JSON.stringify(r.writes).includes('2026-12-25T01:02:03Z'));
    assert.ok(!JSON.stringify(r.writes).includes('Untrusted release title'));
    assert.ok(!JSON.stringify(r.writes).includes('doBadThing'));
  }
});

test('unavailable, redirected, non-200 and malformed probes fall back only to approved REST',async()=>{
  for(const args of [{probeError:Error('timeout')},{probeURL:probe+'?redirect=1'},
    {probeStatus:403},{probeStatus:304},{xml:'<html>service down</html>'},
    {xml:feed().replace('Repository/'+recovery.release_probe.repository_id+'/','Repository/1/')}]){
    const r=await run(args);
    assert.deepEqual(r.requests.map(x=>x.url),[probe,source().url]);
    assert.equal(r.writes[0].fields.published_at,release.published_at);
    assert.equal(r.result.state.release_probe,undefined);
  }
});

test('probe is opt-in and a failed existing-record lookup never fabricates an unchanged result',async()=>{
  const unconfigured=source();delete unconfigured.config.release_probe;
  const otherURL=source();otherURL.config.release_probe=probe+'?other=1';
  for(const args of [{source:unconfigured},{source:otherURL},{withoutLookup:true}]){
    const r=await run(args);assert.deepEqual(r.requests.map(x=>x.url),[source().url]);assert.equal(r.writes.length,1);
  }
  await assert.rejects(run({lookupError:Error('database temporarily down')}),/database temporarily down/);
});

const JOB='10000000-0000-4000-8000-000000000001',TOKEN='20000000-0000-4000-8000-000000000001';
async function consumeFixture(restFails=false) {
  const s=source(),queries=[],requests=[];
  const message={body:{job_id:JOB},acked:0,retries:[],ack(){this.acked++;},retry(opts){this.retries.push(opts);}};
  const sql={async query(text,params=[]){
    queries.push({text,params});
    if(text.includes('ingestion_claim'))return [{result:{status:'claimed',job:{id:JOB,attempts:1,lease_token:TOKEN,checkpoint:{}},source:s}}];
    if(text.startsWith('SELECT canonical_url'))return restFails?[]:known;
    if(text.includes('ingestion_finish'))return [{result:{status:'succeeded',job_id:JOB,inserted:0}}];
    if(text.includes('ingestion_fail'))return [{result:{status:'retry',retry_after:180}}];
    throw Error('Unexpected query '+text.slice(0,70));
  }};
  const env={NOW:()=>Date.UTC(2026,11,25),FETCH:async(url,opts)=>{
    requests.push({url,opts});
    const atom=url===probe;
    const res=new Response(atom?feed():JSON.stringify({message:'API rate limit exceeded'}),{status:atom?200:403,headers:atom?{'Content-Type':'application/atom+xml'}:{'Content-Type':'application/json'}});
    Object.defineProperty(res,'url',{value:url});return res;
  }};
  await consume({messages:[message]},env,sql);
  return {queries,requests,message};
}

test('consumer completes the unchanged probe without inserting or replacing source records',async()=>{
  const r=await consumeFixture();
  assert.deepEqual(r.requests.map(x=>x.url),[probe]);assert.equal(r.message.acked,1);assert.deepEqual(r.message.retries,[]);
  const lookup=r.queries.find(q=>q.text.startsWith('SELECT canonical_url'));
  assert.deepEqual(lookup.params,[source().id]);
  assert.match(lookup.text,/FROM public_records/);assert.match(lookup.text,/published_at IS NOT NULL/);
  assert.match(lookup.text,/repository_tag/);assert.match(lookup.text,/elix-tech\/kmol/);
  const finish=r.queries.find(q=>q.text.includes('ingestion_finish'));
  assert.deepEqual(JSON.parse(finish.params[2]),[]);
  const metric=JSON.parse(finish.params[4]);
  assert.equal(metric.release_probe,'atom_unchanged');assert.equal(metric.index_url,probe);
  assert.equal(metric.matched_total,0);assert.equal(metric.content_level,'index_metadata');
  assert.ok(!r.queries.some(q=>q.text.includes('ingestion_fail')));
});

test('REST failure after a changed probe goes through failure retry and never publishes Atom dates',async()=>{
  const r=await consumeFixture(true);
  assert.deepEqual(r.requests.map(x=>x.url),[probe,source().url]);
  assert.equal(r.message.acked,0);assert.equal(r.message.retries[0].delaySeconds,180);
  assert.ok(!r.queries.some(q=>q.text.includes('ingestion_finish')));
  const failure=JSON.parse(r.queries.find(q=>q.text.includes('ingestion_fail')).params[2]);
  assert.equal(failure.http_status,403);assert.match(failure.message,/HTTP 403/);
});
