import test from 'node:test';
import assert from 'node:assert/strict';
import {SignJWT,generateKeyPair} from 'jose';
import {archiveReader} from './rescue-archive.js';
import {createWorker} from './index.js';

test('only the designated production workflow can read the export, never other internal paths',async()=>{
  const {publicKey,privateKey}=await generateKeyPair('RS256');
  const repo='MInsYang/bioai-rizhi',ref='refs/heads/codex/bioai-resource-site';
  const now=Math.floor(Date.now()/1000);
  const claims={repository_id:'1409908023',repository_owner_id:'8498338',repository:repo,ref,
    workflow_ref:repo+'/.github/workflows/operations.yml@'+ref,event_name:'schedule',
    iss:'https://token.actions.githubusercontent.com',aud:'bioai-recovery-export',iat:now,nbf:now-1,exp:now+300};
  const make=async(extra={},path='/internal/recovery/archive',method='GET')=>{
    const token=await new SignJWT({...claims,...extra}).setProtectedHeader({alg:'RS256'}).sign(privateKey);
    return archiveReader(new Request('https://example.com'+path,{method,headers:{Authorization:'Bearer '+token}}),publicKey);
  };
  assert.equal(await make(),true);
  assert.equal(await make({event_name:'workflow_dispatch'}),true);
  for(const changed of [{event_name:'pull_request'},{repository_id:'1'},{repository_owner_id:'1'},{aud:'other'},
      {ref:'refs/heads/fork'},{exp:now-3600},{workflow_ref:'wrong'},{job_workflow_ref:'wrong'}])assert.equal(await make(changed),false);
  assert.equal(await make({},'/internal/review'),false);
  assert.equal(await make({},undefined,'POST'),false);
  const worker=createWorker(()=>{throw Error('forbidden');});
  const r=await worker.fetch(new Request('https://example.com/internal/recovery/archive?offset=0'),{},{});
  assert.equal(r.status,401);
});
