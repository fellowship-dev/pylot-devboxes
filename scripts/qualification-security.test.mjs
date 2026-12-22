import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn, execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync, writeFileSync, mkdtempSync, mkdirSync, rmSync } from 'node:fs';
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
import './qualification-security-unit.test.mjs';

test('actual subprocess receipt survives repeated real hook; dead same-ID and replay never repair',async()=>{
 const script=fileURLToPath(new URL('./qualification-security.mjs',import.meta.url));
 const hook=fileURLToPath(new URL('./qualification-security-hook.sh',import.meta.url));
 const current={...scope,uid:process.getuid(),gid:process.getgid(),sourceSha:execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim(),scriptSha:createHash('sha256').update(readFileSync(script)).digest('hex')};
 const childCode=`import {collectReceipt,createReceiptServer} from ${JSON.stringify(new URL('./qualification-security.mjs',import.meta.url).href)};
 const scope=JSON.parse(process.argv[1]);let requests=0;
 const receipt=await collectReceipt(scope,{uid:process.getuid(),gid:process.getgid(),euid:process.geteuid(),egid:process.getegid(),pid:process.pid,sourceSha:scope.sourceSha,scriptSha:scope.scriptSha,now:()=>new Date(),fetch:async(url)=>{requests++;return {status:url.startsWith(scope.brokerOrigin)?401:404,body:{cancel:async()=>{}}};}});
 const server=createReceiptServer(receipt);server.once('error',()=>process.exit(2));server.listen(3000,'127.0.0.1',()=>console.log(JSON.stringify({pid:process.pid,requests})));`;
 const child=spawn(process.execPath,['--input-type=module','-e',childCode,JSON.stringify(current)],{stdio:['ignore','pipe','pipe']});
 const lines=createInterface({input:child.stdout});
 const ready=await Promise.race([once(lines,'line').then(([line])=>JSON.parse(line)),once(child,'exit').then(()=>{throw new Error('local qualification port 3000 unavailable');})]);
 const env={PATH:process.env.PATH,HOME:process.env.HOME,DEVBOX_PROXY_URL:current.proxyOrigin,QUAL_SECURITY_BOX:current.box,QUAL_SECURITY_NONCE:current.nonce,QUAL_SECURITY_UID:String(current.uid),QUAL_SECURITY_GID:String(current.gid),QUAL_SECURITY_SOURCE_SHA:current.sourceSha,QUAL_SECURITY_SCRIPT_SHA:current.scriptSha,QUAL_SECURITY_BROKER_ORIGIN:current.brokerOrigin};
 const read=async()=>{try{const r=await fetch('http://127.0.0.1:3000/.qualification/security',{headers:{connection:'close'}});return await r.json();}catch(e){if(e.cause?.code==='ECONNREFUSED')return undefined;throw e;}};
 let starts=0;
 const deps={readExisting:read,inheritedFixture:true,inheritedBranch:false,start:()=>{starts++;assert.fail('must not recreate');},delay:async()=>{},attempts:1,isAlive:pid=>{try{process.kill(pid,0);return true;}catch{return false;}}};
 try {
  const before=await read();assert.equal(ready.requests,4);assert.equal(before.pid,child.pid);
  for(let i=0;i<2;i++)execFileSync('bash',[hook],{env,stdio:'pipe'});
  const after=await read();assert.deepEqual(after,before);assert.equal(after.pid,ready.pid);
  assert.equal(await launchDiagnostic(current,deps),'reuse');assert.equal(starts,0);
  await assert.rejects(()=>launchDiagnostic({...current,nonce:'d'.repeat(64)},deps));
  await assert.rejects(()=>launchDiagnostic({...current,box:'abcdefab-1234-1234-1234-123456789abc'},deps));
  await assert.rejects(()=>launchDiagnostic(current,{...deps,isAlive:()=>false}),/stale/);
  const conflict=spawn(process.execPath,['--input-type=module','-e',childCode,JSON.stringify(current)],{stdio:'ignore'});assert.equal((await once(conflict,'exit'))[0],2);
  const exited=once(child,'exit');child.kill('SIGTERM');await exited;
  await assert.rejects(()=>launchDiagnostic(current,deps),/refusing repair/);assert.equal(starts,0);
  assert.equal(await launchDiagnostic(current,{...deps,inheritedBranch:true,inheritedFixture:false}),'skip-inherited');assert.equal(starts,0);
  assert.throws(()=>execFileSync('bash',[hook],{env:{...env,RUNTIME_API_TOKEN:'private'},stdio:'pipe'}));
  assert.throws(()=>execFileSync('bash',[hook],{env:{...env,QUAL_SECURITY_UID:'0'},stdio:'pipe'}));
  const workspace=mkdtempSync(join(tmpdir(),'qualification-security-'));
  try {
   execFileSync('git',['init','--quiet',workspace]);mkdirSync(join(workspace,'.release-fixture-test'));
   execFileSync('git',['symbolic-ref','HEAD','refs/heads/devbox/'+current.box],{cwd:workspace});
   assert.throws(()=>execFileSync('bash',[hook],{cwd:workspace,env,stdio:'pipe'})); // Actual hook: same-ID state but lost process.
   rmSync(join(workspace,'.release-fixture-test'),{recursive:true});
   execFileSync('git',['symbolic-ref','HEAD','refs/heads/devbox/abcdefab-1234-1234-1234-123456789abc'],{cwd:workspace});
   execFileSync('bash',[hook],{cwd:workspace,env,stdio:'pipe'}); // Actual hook: inherited lineage even with fixture lost.
   assert.equal(await read(),undefined); // No B/C server or reprobe was created.
  } finally {rmSync(workspace,{recursive:true,force:true});}
 } finally {lines.close();if(child.exitCode===null && child.signalCode===null){const ended=once(child,'exit');child.kill('SIGTERM');await ended;}}
});

test('actual transfer hook parses scope and refuses wrong HEAD, own branch and consumed marker without network',()=>{
 const workspace=mkdtempSync(join(tmpdir(),'qualification-transfer-'));
 const box=randomUUID(), predecessor='88888888-8888-4888-8888-888888888888';
 const marker=`/tmp/.qualification-transfer-${box}`;
 const hook=fileURLToPath(new URL('./qualification-security-hook.sh',import.meta.url));
 const script=fileURLToPath(new URL('./qualification-security.mjs',import.meta.url));
 const git=(...args)=>execFileSync('git',args,{cwd:workspace,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim();
 try {
  git('init','--quiet');git('config','user.name','Fellowship Contributors');git('config','user.email','contributors@fellowship.dev');
  writeFileSync(join(workspace,'fixture'),'base');git('add','fixture');git('commit','-qm','base');const candidate=git('rev-parse','HEAD');
  writeFileSync(join(workspace,'fixture'),'checkpoint');git('add','fixture');git('commit','-qm','checkpoint');const checkpoint=git('rev-parse','HEAD');
  git('branch','-m','devbox/'+predecessor);
  const env={PATH:process.env.PATH,HOME:process.env.HOME,DEVBOX_PROXY_URL:scope.proxyOrigin,QUAL_SECURITY_BOX:box,QUAL_SECURITY_NONCE:scope.nonce,QUAL_SECURITY_UID:String(process.getuid()),QUAL_SECURITY_GID:String(process.getgid()),QUAL_SECURITY_SOURCE_SHA:candidate,QUAL_SECURITY_SCRIPT_SHA:createHash('sha256').update(readFileSync(script)).digest('hex'),QUAL_SECURITY_BROKER_ORIGIN:scope.brokerOrigin,QUAL_SECURITY_PREDECESSOR:predecessor,QUAL_SECURITY_CHECKPOINT:checkpoint};
  const run=overrides=>execFileSync('bash',[hook],{cwd:workspace,env:{...env,...overrides},stdio:'pipe',timeout:5000});
  const refusal=error=>error.status===1 && !error.signal && /security qualification failed/.test(error.stderr?.toString()??'');
  assert.throws(()=>run({QUAL_SECURITY_CHECKPOINT:candidate}),refusal);
  writeFileSync(marker,checkpoint+'\n',{flag:'wx',mode:0o600});
  assert.throws(()=>run({}),refusal);assert.equal(readFileSync(marker,'utf8'),checkpoint+'\n');
  git('branch','-m','devbox/'+box);assert.throws(()=>run({}),refusal);
  git('branch','-m','devbox/77777777-7777-4777-8777-777777777777');run({}); // Ordinary B/C only skips; cannot make a new receipt.
 } finally {rmSync(marker,{force:true});rmSync(workspace,{recursive:true,force:true});}
});
