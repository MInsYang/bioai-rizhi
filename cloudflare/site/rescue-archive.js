import {createRemoteJWKSet, jwtVerify} from 'jose';

const issuer='https://token.actions.githubusercontent.com';
const githubKeys=createRemoteJWKSet(new URL(issuer+'/.well-known/jwks'),{timeoutDuration:6000});
const repo='MInsYang/bioai-rizhi';
const ref='refs/heads/codex/bioai-resource-site';
const workflow=repo+'/.github/workflows/operations.yml@'+ref;

// This identity gets only a GET of the publication archive. No admin or SQL
// capabilities, web sessions, usage statistics, checkpoints or restore keys.
export async function archiveReader(request,keys=githubKeys){
  if(request.method!=='GET'||new URL(request.url).pathname!=='/internal/recovery/archive')return false;
  const token=request.headers.get('Authorization')?.match(/^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/)?.[1];
  if(!token||token.length>12288)return false;
  try{
    const {payload:p}=await jwtVerify(token,keys,{algorithms:['RS256'],issuer,audience:'bioai-recovery-export',
      requiredClaims:['iat','exp','nbf'],clockTolerance:5,maxTokenAge:'6m'});
    return String(p.repository_id)==='1409908023'&&String(p.repository_owner_id)==='8498338'&&p.repository===repo&&
      p.workflow_ref===workflow&&p.ref===ref&&(!p.job_workflow_ref||p.job_workflow_ref===workflow)&&
      ['schedule','workflow_dispatch'].includes(p.event_name);
  }catch{return false;}
}
