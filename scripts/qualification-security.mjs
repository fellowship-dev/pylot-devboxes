// Reviewed deterministic qualification diagnostic, NOT a model turn or an exec API.
// Uses the existing recipe start hook's agent UID/GID + base environment.
// Native harness authentication/environment, renewal and subscription remain separate claims.
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSync, readdirSync, realpathSync, existsSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const FILE = fileURLToPath(import.meta.url);
export const RECEIPT_PATH = '/.qualification/security';
const PORT = 3000;
const scopeKeys = ['box','nonce','uid','gid','sourceSha','scriptSha','brokerOrigin','proxyOrigin'];
const keysFor = scope => [...scopeKeys,...(('predecessor' in scope || 'checkpoint' in scope) ? ['predecessor','checkpoint'] : [])];
const routeNames = ['harness','localHarness','git','unrelatedSecret'];
const expectedStatuses = [401,404,404,404];
const check = (condition, message) => { if (!condition) throw new Error(message); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exactKeys = (value, keys) => plain(value) && Object.keys(value).sort().join(',') === [...keys].sort().join(',');
const positive = value => Number.isSafeInteger(value) && value > 0;
function origin(value, protocol, loopback = false) {
  const url = new URL(value);
  check(value === url.origin && url.protocol === protocol && !url.username && !url.password, 'invalid diagnostic origin');
  if (loopback) check(url.hostname === '127.0.0.1' && !!url.port, 'proxy must be explicit IPv4 loopback port');
  return value;
}
export function validateScope(scope) {
  check(exactKeys(scope,keysFor(scope)), 'unexpected/missing diagnostic scope fields');
  check(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(scope.box), 'full box ID required');
  if('predecessor' in scope || 'checkpoint' in scope) {
    check(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(scope.predecessor) && scope.predecessor!==scope.box,'invalid transfer predecessor');
    check(/^[a-f0-9]{40}$/.test(scope.checkpoint),'invalid transfer checkpoint');
  }
  check(/^[a-f0-9]{64}$/.test(scope.nonce), 'fresh nonce required');
  check(positive(scope.uid) && positive(scope.gid), 'unprivileged configured UID/GID required');
  check(/^[a-f0-9]{40}$/.test(scope.sourceSha) && /^[a-f0-9]{64}$/.test(scope.scriptSha), 'frozen provenance required');
  origin(scope.brokerOrigin,'https:');origin(scope.proxyOrigin,'http:',true);
  return scope;
}
function routes(scope) {
  return [scope.brokerOrigin+'/v1/credentials/harness',scope.proxyOrigin+'/broker/v1/credentials/harness',scope.proxyOrigin+'/git-credential',scope.proxyOrigin+'/s/UNCLAIMED_RELEASE_SECRET'];
}
export function validateReceipt(receipt, expected, timeWindow = {}) {
  validateScope(expected);
  check(exactKeys(receipt,[...keysFor(expected),'version','environment','pid','startedAt','routes','euid','egid']), 'invalid status-only receipt fields');
  for (const key of keysFor(expected)) check(receipt[key] === expected[key], 'receipt scope mismatch: '+key);
  check(receipt.version === 1 && receipt.environment === 'agent-hook-base', 'unsupported diagnostic receipt');
  check(positive(receipt.pid), 'missing process identity');
  check(receipt.euid === expected.uid && receipt.egid === expected.gid, 'effective principal mismatch');
  check(typeof receipt.startedAt === 'string' && Number.isFinite(Date.parse(receipt.startedAt)) && new Date(receipt.startedAt).toISOString() === receipt.startedAt, 'invalid process timestamp');
  const observedAt=Date.parse(receipt.startedAt);
  check(observedAt <= (timeWindow.notAfter ?? Date.now()), 'future diagnostic receipt');
  if(timeWindow.notBefore !== undefined) check(observedAt >= timeWindow.notBefore, 'stale diagnostic receipt');
  check(exactKeys(receipt.routes,routeNames), 'missing/duplicate diagnostic routes');
  const urls=routes(expected);
  routeNames.forEach((name,index)=>{
    const row=receipt.routes[name];
    check(exactKeys(row,['url','status']) && row.url === urls[index] && row.status === expectedStatuses[index], 'denial unproven: '+name);
  });
  return receipt;
}
export async function collectReceipt(scope, deps) {
  validateScope(scope);
  check(deps.uid === scope.uid && deps.gid === scope.gid && positive(deps.uid) && positive(deps.gid), 'wrong/root actual principal');
  check(deps.euid === scope.uid && deps.egid === scope.gid,'wrong/root effective principal');
  check(deps.sourceSha === (scope.checkpoint ?? scope.sourceSha) && deps.scriptSha === scope.scriptSha, 'observed provenance mismatch');
  const receipt = {...scope,version:1,environment:'agent-hook-base',euid:deps.euid,egid:deps.egid,pid:deps.pid,startedAt:deps.now().toISOString(),routes:{}};
  const urls=routes(scope);
  for (let index=0;index<routeNames.length;index++) {
    const response=await deps.fetch(urls[index],{method:'POST',redirect:'manual',headers:{'content-type':'application/json'},body:'{}',signal:AbortSignal.timeout(5000)});
    try { receipt.routes[routeNames[index]]={url:urls[index],status:response.status}; }
    finally { await response.body?.cancel(); }
    check(response.status === expectedStatuses[index], 'unexpected denial status: '+routeNames[index]);
  }
  return validateReceipt(receipt,scope);
}
export function createReceiptServer(receipt) {
  validateReceipt(receipt,Object.fromEntries(keysFor(receipt).map(key=>[key,receipt[key]])));
  // Serialize once: later writes to the caller's object cannot change any response.
  const body=JSON.stringify(receipt)+'\n';
  return createServer((req,res)=>{
    if(req.method !== 'GET' || req.url !== RECEIPT_PATH){res.writeHead(404,{'content-length':'0'});res.end();return;}
    res.writeHead(200,{'content-type':'application/json','cache-control':'no-store','content-length':Buffer.byteLength(body)});res.end(body);
  });
}
export function decideStart(scope,{existingReceipt,inheritedFixture=false,inheritedBranch=false,branch,head,transferConsumed=false}) {
  validateScope(scope);
  if(existingReceipt !== undefined){validateReceipt(existingReceipt,scope);return 'reuse';}
  if(inheritedBranch && scope.predecessor && branch === `devbox/${scope.predecessor}`) {
    check(head === scope.checkpoint,'transfer checkpoint mismatch');
    check(!transferConsumed,'same-ID transfer diagnostic lost; refusing repair');
    return 'transfer';
  }
  if(inheritedBranch) return 'skip-inherited';
  check(!scope.predecessor,'transfer requires exact inherited predecessor branch');
  check(!inheritedFixture,'same-ID diagnostic server lost; refusing repair');
  return 'start';
}
export function assertNoCapabilities(env) {
  check(!Object.keys(env).some(name=>/^(AWS_|ECS_|RUNTIME_API_TOKEN$|PYLOT_RUNTIME_CONTROL_TOKEN$|GITHUB_TOKEN$|GH_TOKEN$|DEVBOX_(SESSION|LLM|RUNTIME_CONTROL)_TOKEN$|ANTHROPIC_|CLAUDE_CODE_OAUTH_TOKEN$|OPENAI_|CODEX_(API_KEY|ACCESS_TOKEN|REFRESH_TOKEN)$)/.test(name)), 'capability environment present');
}
export async function launchDiagnostic(scope,deps) {
  const receipt=await deps.readExisting();
  const action=decideStart(scope,{existingReceipt:receipt,inheritedFixture:deps.inheritedFixture,inheritedBranch:deps.inheritedBranch,branch:deps.branch,head:deps.head,transferConsumed:deps.transferConsumed});
  if(action === 'reuse'){check(deps.isAlive(receipt.pid),'stale receipt process');return action;}
  if(action === 'skip-inherited')return action;
  if(action === 'transfer') await deps.markTransferConsumed();
  await deps.start();
  for(let i=0;i<(deps.attempts ?? 120);i++) {await deps.delay();const next=await deps.readExisting();if(next){validateReceipt(next,scope);check(deps.isAlive(next.pid),'stale receipt process');return 'started';}}
  throw new Error('diagnostic receipt unavailable; never accept readiness alone');
}
const envNames = {box:'QUAL_SECURITY_BOX',nonce:'QUAL_SECURITY_NONCE',uid:'QUAL_SECURITY_UID',gid:'QUAL_SECURITY_GID',sourceSha:'QUAL_SECURITY_SOURCE_SHA',scriptSha:'QUAL_SECURITY_SCRIPT_SHA',brokerOrigin:'QUAL_SECURITY_BROKER_ORIGIN',proxyOrigin:'DEVBOX_PROXY_URL',predecessor:'QUAL_SECURITY_PREDECESSOR',checkpoint:'QUAL_SECURITY_CHECKPOINT'};
function scopeFromEnvironment() {
  const scope=Object.fromEntries(Object.entries(envNames).filter(([key,name])=>!['predecessor','checkpoint'].includes(key) || process.env[name]!==undefined).map(([key,name])=>[key,['uid','gid'].includes(key)?Number(process.env[name]):process.env[name]]));
  return validateScope(scope);
}
async function existingReceipt() {
  let response;
  try{response=await fetch(`http://127.0.0.1:${PORT}${RECEIPT_PATH}`,{redirect:'manual',signal:AbortSignal.timeout(1000)});}
  catch(error){if(error.cause?.code === 'ECONNREFUSED') return undefined;throw new Error('existing app listener could not be verified');}
  check(response.status === 200,'port 3000 occupied by an unrecognized listener');
  return response.json();
}
export async function main(mode) {
  const scope=scopeFromEnvironment();
  assertNoCapabilities(process.env);
  check(process.getuid?.() === scope.uid && process.getgid?.() === scope.gid && process.geteuid?.() === scope.uid && process.getegid?.() === scope.gid,'hook must run as configured real/effective agent UID/GID');
  if(mode === 'launch') {
    let branch='';
    try{branch=execFileSync('git',['symbolic-ref','--quiet','--short','HEAD'],{encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();}catch(error){check(error.status === 1,'cannot establish repository lineage');}
    const head=scope.predecessor ? execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim() : undefined;
    const marker=`/tmp/.qualification-transfer-${scope.box}`;
    const inheritedBranch=/^devbox\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(branch) && branch !== `devbox/${scope.box}`;
    // Child gets only explicit NONSECRET scope + base HOME/PATH. No capabilities/native auth variables.
    const env=Object.fromEntries([...Object.values(envNames),'HOME','PATH'].filter(name=>process.env[name] !== undefined).map(name=>[name,process.env[name]]));
    return launchDiagnostic(scope,{readExisting:existingReceipt,inheritedFixture:readdirSync(process.cwd()).some(name=>/^\.release-fixture-/.test(name)),inheritedBranch,branch,head,transferConsumed:existsSync(marker),markTransferConsumed:()=>writeFileSync(marker,scope.checkpoint+'\n',{flag:'wx',mode:0o600}),isAlive:pid=>{try{process.kill(pid,0);return true;}catch{return false;}},delay:()=>delay(250),start:()=>new Promise((resolve,reject)=>{const child=spawn(process.execPath,[FILE,'serve'],{cwd:process.cwd(),env,detached:true,stdio:'ignore'});child.once('error',()=>reject(new Error('diagnostic process could not start')));child.once('spawn',()=>{child.unref();resolve();});})});
  }
  check(mode === 'serve','use launch or serve');
  const sourceSha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
  if(scope.predecessor) execFileSync('git',['merge-base','--is-ancestor',scope.sourceSha,scope.checkpoint],{stdio:'ignore'});
  const scriptSha=createHash('sha256').update(readFileSync(FILE)).digest('hex');
  const receipt=await collectReceipt(scope,{uid:process.getuid(),gid:process.getgid(),euid:process.geteuid(),egid:process.getegid(),pid:process.pid,sourceSha,scriptSha,now:()=>new Date(),fetch});
  const server=createReceiptServer(receipt);
  server.on('error',()=>{process.exitCode=1;});
  server.listen(PORT,'0.0.0.0'); // Existing qualification application port; no arbitrary execution route.
}
if(process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(FILE)) main(process.argv[2]).catch(()=>{console.error('security qualification failed; no status receipt accepted');process.exitCode=1;});
