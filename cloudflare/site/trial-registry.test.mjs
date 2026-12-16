import test from 'node:test';
import assert from 'node:assert/strict';
import spec from '../../docs/bootstrap/bioai_clinical_registry_v1.json' with {type:'json'};
import {trialTitles,trialRegistry} from './trial-registry.js';
import {consume} from './ingestion.js';

const s=spec.sources[0];
const study=(name,id='NCT00000123')=>({protocolSection:{
  identificationModule:{nctId:id,briefTitle:'Original study title'},
  statusModule:{lastUpdatePostDateStruct:{date:'2026-09-02'}},
  sponsorCollaboratorsModule:{leadSponsor:{name},collaborators:[{name:'Akeso'}]},
  contactsLocationsModule:{contact:'NOT_RETAINED'}
}});
const data={studies:[study('Akeso Clinic'),study('Akeso','../../bad'),study('Akeso'),study('Akeso')]};
test('registry uses an exact lead sponsor and a separate current snapshot with no event creation',async()=>{
  assert.equal(trialTitles(data,'Akeso').length,1);
  assert.throws(()=>trialTitles(data,'Other'),/No exact/);
  await assert.rejects(trialRegistry({...s,url:s.url+'x'},{},{},{}),/Unreviewed/);
  let saved,calls=0,paused=false;
  const sql={async query(text,params){
    if(text.includes('ingestion_claim'))return [{result:{status:'claimed',job:{id:1,lease_token:'test'},source:s}}];
    assert.ok(text.includes('ingestion_finish'));assert.deepEqual(JSON.parse(params[2]),[]);
    saved=JSON.parse(params[4]);return [{result:{status:'succeeded'}}];
  }};
  const env={SLEEP:async ms=>{assert.equal(ms,3000);paused=true;},FETCH:async(url,opts)=>{
    assert.equal(opts.redirect,'manual');calls++;
    if(calls===1){assert.equal(url,'https://clinicaltrials.gov/api/v2/version');return Response.json({dataTimestamp:'2026-09-03T10:00:05'});}
    assert.ok(paused);assert.equal(url,s.url);return Response.json(data);
  }};
  const msg={body:{job_id:'00000000-0000-4000-8000-000000000002'},ack(){},retry(){assert.fail();}};
  await consume({messages:[msg]},env,sql);
  assert.equal(calls,2);assert.equal(saved.registry.processed_on,'2026-09-03');
  assert.equal(saved.registry.items[0].url,'https://clinicaltrials.gov/study/NCT00000123');
  assert.equal(saved.matched_total,1);assert.ok(!JSON.stringify(saved).includes('NOT_RETAINED'));
});
