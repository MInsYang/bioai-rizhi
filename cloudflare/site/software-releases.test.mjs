import test from 'node:test';
import assert from 'node:assert/strict';
import spec from '../../docs/bootstrap/bioai_public_releases_v1.json' with {type:'json'};
import {softwareReleases,releaseRows} from './software-releases.js';
const source=spec.sources[0],repo=source.config.repository;
const r={draft:false,prerelease:false,id:1,published_at:'2025-01-01T00:00:00Z',tag_name:'v1',
  url:'https://api.github.com/repos/'+repo+'/releases/1',html_url:'https://github.com/'+repo+'/releases/tag/v1',body:'excluded'};
test('release records exclude release notes, drafts, unstable tags, invalid dates and unrelated repositories',()=>{
  const rows=releaseRows([r,r],repo);
  assert.equal(rows.length,1);assert.equal(rows[0].content_text,'');assert.equal(rows[0].published_at,r.published_at);
  for(const change of [{draft:true},{prerelease:true},{tag_name:'../bad'},{published_at:'2025-02-30T00:00:00Z'},
    {url:'https://api.github.com/repos/other/repo/releases/1'},{html_url:r.html_url+'?a=1'}])
    assert.throws(()=>releaseRows([{...r,...change}],repo));
});
test('reviewed releases only use fixed public list without credentials or redirects',async()=>{
  let calls=0;
  const hooks={request:async(url,hosts,env,headers,options)=>{
    calls++;assert.equal(url,source.url);assert.deepEqual(hosts,['api.github.com']);
    assert.equal(options.allow_redirects,false);assert.equal(headers.Authorization,undefined);
    return {url,status:200,body:JSON.stringify([r]),bytes:100};
  },record:async(s,f,p)=>({f,p})};
  const result=await softwareReleases(source,{},{},hooks);
  assert.equal(result.records[0].p.fulltext_status,'not_fetched');
  assert.equal(result.records[0].p.title_basis,'repository_tag');
  for(const change of [{url:source.url+'x'},{config:{...source.config,repository:'other/repo'}},{source_type:'newsroom'}])
    await assert.rejects(softwareReleases({...source,...change},{},{},hooks),/Unreviewed/);
  assert.equal(calls,1);
});

import {packageRows} from './software-releases.js';
test('package identity, public stable versions and the first non-yanked file date are required',()=>{
  const info={name:'modelgenerator',author:'GenBio AI',project_urls:{Source:'https://github.com/genbio-ai/ModelGenerator'}};
  const file={yanked:false,upload_time_iso_8601:'2025-11-01T12:11:53.779999Z'};
  const releases={'1.0.0.post2':[file,{...file,upload_time_iso_8601:'2025-10-01T12:11:53Z'}],
    '1.0.0rc1':[file],'2.0.0':[{...file,yanked:true}],'1.0.1':[{...file,upload_time_iso_8601:'2025-02-30T00:00:00Z'}]};
  const rows=packageRows({info,releases});
  assert.equal(rows.length,1);
  assert.equal(rows[0].published_at,'2025-10-01T12:11:53.000Z');
  assert.equal(rows[0].canonical_url,'https://pypi.org/project/modelgenerator/1.0.0.post2/');
  assert.throws(()=>packageRows({info:{...info,author:'Other'},releases}),/identity/);
  assert.throws(()=>packageRows({info,releases:{}}),/stable/);
});
