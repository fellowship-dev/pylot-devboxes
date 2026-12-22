import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { collectReceipt, validateReceipt, createReceiptServer, decideStart, validateScope, assertNoCapabilities, launchDiagnostic } from './qualification-security.mjs';

const scope = {box:'12345678-1234-1234-1234-123456789abc',nonce:'a'.repeat(64),uid:1000,gid:1000,sourceSha:'b'.repeat(40),scriptSha:'c'.repeat(64),brokerOrigin:'https://broker.example',proxyOrigin:'http://127.0.0.1:23456'};
async function good(overrides={}) {
  const requests=[];let cancelled=0;
  const receipt=await collectReceipt(scope,{uid:1000,gid:1000,euid:1000,egid:1000,pid:42,sourceSha:scope.sourceSha,scriptSha:scope.scriptSha,now:()=>new Date('2026-10-13T00:00:00.000Z'),fetch:async(url,options)=>{requests.push({url,options});return {status:url.startsWith(scope.brokerOrigin)?401:404,body:{cancel:async()=>{cancelled++;}},text:()=>assert.fail('must not read body')};},...overrides});
  return {receipt,requests,cancelled};
}
test('real principal scope, four exact unauthenticated routes, manual redirects and body cancellation',async()=>{
 const {receipt,requests,cancelled}=await good();validateReceipt(receipt,scope);assert.equal(requests.length,4);assert.equal(cancelled,4);
 assert.deepEqual(requests.map(r=>r.url),[scope.brokerOrigin+'/v1/credentials/harness',scope.proxyOrigin+'/broker/v1/credentials/harness',scope.proxyOrigin+'/git-credential',scope.proxyOrigin+'/s/UNCLAIMED_RELEASE_SECRET']);
 for(const {options} of requests){assert.equal(options.redirect,'manual');assert.deepEqual(options.headers,{'content-type':'application/json'});assert.equal(options.body,'{}');assert.ok(options.signal instanceof AbortSignal);}
});
test('wrong principal, provenance, acceptance, redirects, absent statuses and network failures fail',async()=>{
 for(const overrides of [{uid:0},{uid:1001},{gid:0},{euid:0},{egid:0},{sourceSha:'d'.repeat(40)},{scriptSha:'d'.repeat(64)}]) await assert.rejects(()=>good(overrides));
 for(const status of [200,302,undefined]) await assert.rejects(()=>good({fetch:async()=>({status,body:{cancel:async()=>{}}})}));
 await assert.rejects(()=>good({fetch:async()=>{throw new Error('timeout');}}));
 let calls=0;await assert.rejects(()=>good({sourceSha:'d'.repeat(40),fetch:async()=>{calls++;assert.fail('network before provenance');}}));assert.equal(calls,0);
});
test('outside validator rejects every binding mismatch, missing proof, extra fields and duplicate routes',async()=>{
 const {receipt}=await good();
 for(const key of ['box','nonce','uid','gid','sourceSha','scriptSha','brokerOrigin','proxyOrigin']){const copy=structuredClone(receipt);copy[key]=typeof copy[key]==='number'?0:'wrong';assert.throws(()=>validateReceipt(copy,scope));}
 for(const mutate of [r=>delete r.routes.git,r=>r.routes.git.status=200,r=>r.routes.git.url=r.routes.harness.url,r=>r.secret='forbidden',r=>r.pid=0,r=>r.startedAt='bad',r=>r.environment='exact-harness']){const copy=structuredClone(receipt);mutate(copy);assert.throws(()=>validateReceipt(copy,scope));}
});
test('invalid URL/scope cannot direct requests elsewhere or carry credentials',()=>{
 for(const update of [{uid:0},{nonce:'x'},{brokerOrigin:'https://u:p@broker.example'},{brokerOrigin:'http://broker.example'},{brokerOrigin:'https://broker.example/path'},{proxyOrigin:'http://evil.example:23456'},{proxyOrigin:'http://127.0.0.1:23456/?x=1'},{box:'short'}]) assert.throws(()=>validateScope({...scope,...update}));
});
test('receipt endpoint is immutable and has no execution/mutation/arbitrary route',async()=>{
 const {receipt}=await good();const server=createReceiptServer(receipt);server.listen(0,'127.0.0.1');await once(server,'listening');
 const base='http://127.0.0.1:'+server.address().port;
 try{receipt.routes.git.status=200;
  const first=await fetch(base+'/.qualification/security');assert.equal(first.status,200);assert.equal((await first.json()).routes.git.status,404);
  for(const [path,method] of [['/.qualification/security','POST'],['/exec','GET'],['/.qualification/security?command=id','GET'],['/','GET']]){const r=await fetch(base+path,{method});assert.equal(r.status,404);await r.body?.cancel();}
  const second=await fetch(base+'/.qualification/security');assert.equal((await second.json()).routes.git.status,404);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
test('same-ID resume reuses exact receipt; inherited fixture with missing server never repairs B/C',async()=>{
 const {receipt}=await good();assert.equal(decideStart(scope,{existingReceipt:receipt,inheritedFixture:true}),'reuse');
 assert.throws(()=>decideStart(scope,{inheritedFixture:true}));assert.equal(decideStart(scope,{inheritedFixture:true,inheritedBranch:true}),'skip-inherited');assert.equal(decideStart(scope,{inheritedFixture:false,inheritedBranch:true}),'skip-inherited');assert.equal(decideStart(scope,{inheritedFixture:false}),'start');
 assert.throws(()=>decideStart({...scope,box:'abcdefab-1234-1234-1234-123456789abc'},{existingReceipt:receipt,inheritedFixture:true}));
 assert.throws(()=>decideStart(scope,{existingReceipt:{},inheritedFixture:false}));
});
test('capability environment is refused without disclosure; receipt timing is bound',async()=>{
 for(const name of ['AWS_ACCESS_KEY_ID','AWS_SECRET_ACCESS_KEY','ECS_CONTAINER_METADATA_URI','RUNTIME_API_TOKEN','PYLOT_RUNTIME_CONTROL_TOKEN','GH_TOKEN','DEVBOX_SESSION_TOKEN','CLAUDE_CODE_OAUTH_TOKEN','OPENAI_API_KEY']) assert.throws(()=>assertNoCapabilities({[name]:'private'}),/capability/);
 assertNoCapabilities({DEVBOX_PROXY_URL:scope.proxyOrigin,HOME:'/home/devbox',PATH:'/usr/bin'});
 const {receipt}=await good();const at=Date.parse(receipt.startedAt);
 validateReceipt(receipt,scope,{notBefore:at,notAfter:at});
 assert.throws(()=>validateReceipt(receipt,scope,{notBefore:at+1}),/stale/);
 assert.throws(()=>validateReceipt(receipt,scope,{notAfter:at-1}),/future/);
});


test('frozen transfer launches only exact predecessor branch and checkpoint; ordinary successors skip',async()=>{
 const transfer={...scope,predecessor:'abcdefab-1234-1234-1234-123456789abc',checkpoint:'d'.repeat(40)};
 validateScope(transfer);
 assert.equal(decideStart(transfer,{inheritedBranch:true,branch:'devbox/'+transfer.predecessor,head:transfer.checkpoint,inheritedFixture:true}),'transfer');
 assert.throws(()=>decideStart(transfer,{inheritedBranch:true,branch:'devbox/'+transfer.predecessor,head:scope.sourceSha}),/checkpoint/);
 assert.throws(()=>decideStart(transfer,{inheritedBranch:true,branch:'devbox/'+transfer.predecessor,head:transfer.checkpoint,transferConsumed:true}),/refusing repair/);
 assert.equal(decideStart(transfer,{inheritedBranch:true,branch:'devbox/other',head:transfer.checkpoint}),'skip-inherited');
 assert.throws(()=>decideStart(transfer,{inheritedBranch:false,branch:'main',head:transfer.checkpoint}),/predecessor branch/);
 assert.throws(()=>validateScope({...scope,predecessor:transfer.predecessor}));
 assert.throws(()=>validateScope({...transfer,predecessor:scope.box}));
 const deps={uid:1000,gid:1000,euid:1000,egid:1000,pid:42,sourceSha:transfer.checkpoint,scriptSha:scope.scriptSha,now:()=>new Date(),fetch:async(url)=>({status:url.startsWith(scope.brokerOrigin)?401:404})};
 const receipt=await collectReceipt(transfer,deps);validateReceipt(receipt,transfer);
 await assert.rejects(()=>collectReceipt(transfer,{...deps,sourceSha:scope.sourceSha}),/provenance/);
 assert.throws(()=>validateReceipt({...receipt,checkpoint:scope.sourceSha},transfer),/scope mismatch/);
 let reads=0,starts=0,consumed=0;
 assert.equal(await launchDiagnostic(transfer,{readExisting:async()=>++reads===1?undefined:receipt,branch:'devbox/'+transfer.predecessor,head:transfer.checkpoint,inheritedBranch:true,inheritedFixture:true,markTransferConsumed:()=>{consumed++;},start:()=>{assert.equal(consumed,1);starts++;},delay:async()=>{},isAlive:()=>true}),'started');
 assert.equal(starts,1);
 await assert.rejects(()=>launchDiagnostic(transfer,{readExisting:async()=>undefined,inheritedBranch:false,branch:'devbox/'+scope.box,head:transfer.checkpoint,start:()=>{starts++;}}),/predecessor branch/);
 assert.equal(starts,1);
});
