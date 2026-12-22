import { expect, it, vi } from 'vitest';
import type { AgentHarness, HarnessCredentials, TurnRequest } from '@pylot-devboxes/core';
import { DevboxRuntime } from './runtime.js';
import { handleHook } from './hooks.js';
import { silentLogger } from './system.js';
import { FakeExec, FakeFs, FakeHarness, FakeProxy, MemoryStore, fakeBroker, healthyGit, payload } from './test-support/fakes.js';

const path='/home/dev/.codex/auth.json';
const expiry=Math.floor(Date.now()/1000)+3600;
const native=(label='before', exp=expiry, account='synthetic-account')=>JSON.stringify({auth_mode:'chatgpt',tokens:{access_token:`synthetic.${Buffer.from(JSON.stringify({exp})).toString('base64url')}.${label}`,refresh_token:`synthetic-refresh-${label}`,id_token:'synthetic-id',account_id:account}});
const gate=()=>{let release!:()=>void;const promise=new Promise<void>(r=>release=r);return {promise,release};};
async function setup(write: (req: {cwd:string;signal?:AbortSignal}, fs:FakeFs)=>Promise<void>) {
 const fs=new FakeFs(), store=new MemoryStore(), model=new FakeHarness();
 let children=0;
 const harness:AgentHarness={id:'codex',environment:()=>({HOME:'/home/dev'}),files:()=>({}),sessionDirs:()=>[],runTurn:model.runTurn.bind(model),renewAuth:async req=>{children++;await write(req,fs);}};
 const runtime=new DevboxRuntime({exec:new FakeExec(healthyGit).exec,fs,harnessFactory:()=>harness,brokerFactory:()=>({...fakeBroker(),harnessCredentials:async():Promise<HarnessCredentials>=>({codexAuthJson:native(),codexAuthStreamId:'synthetic-stream'})}),proxyFactory:()=>new FakeProxy(),storeFactory:()=>store,config:{home:'/home/dev'},idlePersistMs:0});
 runtime.start(payload({harness:'codex',harnessAccess:'direct'}));await runtime.whenBooted();expect(runtime.ready).toBe(true);
 const saved=()=>JSON.parse(Buffer.from(store.objects.get(`${payload().devboxId}/auth`)!).toString());
 return {runtime,fs,store,model,saved,children:()=>children};
}
const terminal=async(runtime:DevboxRuntime,id:string)=>{await vi.waitFor(()=>expect(['done','failed','aborted']).toContain(runtime.turn(id)?.status));return runtime.turn(id)!;};

it('atomically fences all work from admission through native close and durable upload; preserves conversation',async()=>{
 const child=gate(),upload=gate();let childEntered=false,uploadEntered=false;
 const t=await setup(async(_req,fs)=>{childEntered=true;expect(t.saved().recoverable).toBe(false);await child.promise;await fs.writeFile(path,native('after',expiry+60));});
 const initial=t.runtime.prompt({prompt:'establish session'});await terminal(t.runtime,initial.turnId);const session=t.runtime.turn(initial.turnId)!.sessionId;
 const put=t.store.put.bind(t.store);t.store.put=async(k,v)=>{if(k==='auth'&&JSON.parse(Buffer.from(v).toString()).recoverable){uploadEntered=true;await upload.promise;}await put(k,v);};
 const ack=t.runtime.renewAuth();expect(t.runtime.status().busy).toBe(true);
 expect(()=>t.runtime.renewAuth()).toThrow(/quiescence/);expect(()=>t.runtime.prompt({prompt:'race'})).toThrow(/progress/);
 await vi.waitFor(()=>expect(childEntered).toBe(true));expect(await t.runtime.checkpoint('manual')).toBeUndefined();
 for(const name of ['suspend','terminate','resume'] as const)expect((await handleHook(name,undefined,t.runtime,{logger:silentLogger})).status).toBe(409);
 child.release();await vi.waitFor(()=>expect(uploadEntered).toBe(true));expect(t.runtime.turn(ack.turnId)?.status).toBe('running');expect(t.runtime.turn(ack.turnId)?.nativeAuthRenewal).toBeUndefined();expect(t.runtime.status().busy).toBe(true);
 upload.release();const turn=await terminal(t.runtime,ack.turnId);expect(turn).toMatchObject({status:'done',kind:'auth-renew',sessionId:session,nativeAuthRenewal:{accessTokenChanged:true,refreshTokenChanged:true,expiryAdvanced:true}});expect(turn.events).toEqual([]);expect(t.saved().recoverable).toBe(true);expect(t.saved().auth).toBe(native('after',expiry+60));
 const next=t.runtime.prompt({prompt:'continue session'});await terminal(t.runtime,next.turnId);expect(t.model.requests.at(-1)?.sessionId).toBe(session);expect(t.children()).toBe(1);
});

it('aborts only after native child close and persists rotated bytes without publishing grant proof',async()=>{
 const close=gate();let entered=false;
 const t=await setup(async(req,fs)=>{await fs.writeFile(path,native('after',expiry+60));entered=true;await new Promise<void>(r=>{if(req.signal?.aborted)r();else req.signal?.addEventListener('abort',()=>r(),{once:true});});await close.promise;throw new Error('private protocol data');});
 const a=t.runtime.renewAuth();await vi.waitFor(()=>expect(entered).toBe(true));t.runtime.abort(a.turnId);await new Promise(r=>setTimeout(r,0));expect(t.runtime.turn(a.turnId)?.status).toBe('running');expect(t.saved().recoverable).toBe(false);close.release();const turn=await terminal(t.runtime,a.turnId);expect(turn.status).toBe('aborted');expect(turn.nativeAuthRenewal).toBeUndefined();expect(t.saved().auth).toBe(native('after',expiry+60));expect(t.saved().recoverable).toBe(true);
});

it('preserves valid rotated state on RPC failure and suppresses raw error content',async()=>{
 const t=await setup(async(_req,fs)=>{await fs.writeFile(path,native('after',expiry+60));throw new Error('native auth renewal unproved: RAW_PRIVATE_PROTOCOL');});
 const a=t.runtime.renewAuth();const turn=await terminal(t.runtime,a.turnId);expect(turn.status).toBe('failed');expect(JSON.stringify(turn)).not.toContain('RAW_PRIVATE');expect(turn.nativeAuthRenewal).toBeUndefined();expect(t.saved().recoverable).toBe(true);expect(t.saved().auth).toBe(native('after',expiry+60));
});

it('rejects RPC success without an actual new access grant',async()=>{
 const t=await setup(async()=>{});const a=t.runtime.renewAuth();const turn=await terminal(t.runtime,a.turnId);expect(turn.status).toBe('failed');expect(turn.error).toMatch(/unproved/);expect(turn.nativeAuthRenewal).toBeUndefined();expect(t.saved().recoverable).toBe(true);
});

it('accepts real access change with retained refresh bytes and expiry horizon; reports only observed changes',async()=>{
 const t=await setup(async(_req,fs)=>{const a=JSON.parse(native('after'));a.tokens.refresh_token=JSON.parse(native()).tokens.refresh_token;await fs.writeFile(path,JSON.stringify(a));});const a=t.runtime.renewAuth();expect((await terminal(t.runtime,a.turnId)).nativeAuthRenewal).toMatchObject({accessTokenChanged:true,refreshTokenChanged:false,expiryAdvanced:false});
});

it('blocks subsequent writers and leaves predecessor unrecoverable after a rotated-state storage failure',async()=>{
 const t=await setup(async(_req,fs)=>{await fs.writeFile(path,native('after',expiry+60));t.store.failPut=true;});const a=t.runtime.renewAuth();expect((await terminal(t.runtime,a.turnId)).error).toMatch(/recoverability unavailable/);expect(t.saved().recoverable).toBe(false);const next=t.runtime.prompt({prompt:'must not run'});expect((await terminal(t.runtime,next.turnId)).status).toBe('failed');expect(t.model.requests).toHaveLength(0);expect(t.children()).toBe(1);
});

it('rejects account replacement and cannot upload it as recoverable',async()=>{
 const t=await setup(async(_req,fs)=>{await fs.writeFile(path,native('after',expiry+60,'different-synthetic-account'));});const a=t.runtime.renewAuth();expect((await terminal(t.runtime,a.turnId)).error).toMatch(/recoverability unavailable/);expect(t.saved().recoverable).toBe(false);expect(t.saved().auth).toBe(native());
});

it('fences renewal and prompts across an already running checkpoint await',async()=>{
 const t=await setup(async()=>{}), barrier=gate();let entered=false;
 const put=t.store.put.bind(t.store);t.store.put=async(k,v)=>{entered=true;await barrier.promise;await put(k,v);};
 const checkpoint=t.runtime.checkpoint('manual');await vi.waitFor(()=>expect(entered).toBe(true));expect(()=>t.runtime.renewAuth()).toThrow(/quiescence/);expect(()=>t.runtime.prompt({prompt:'race'})).toThrow(/progress/);expect(t.children()).toBe(0);barrier.release();await checkpoint;
});

it('does not publish renewal success when aborted during the durable upload await',async()=>{
 const t=await setup(async(_req,fs)=>{await fs.writeFile(path,native('after',expiry+60));});
 const upload=gate();let entered=false;const put=t.store.put.bind(t.store);
 t.store.put=async(k,v)=>{if(k==='auth'&&JSON.parse(Buffer.from(v).toString()).recoverable){entered=true;await upload.promise;}await put(k,v);};
 const a=t.runtime.renewAuth();await vi.waitFor(()=>expect(entered).toBe(true));t.runtime.abort(a.turnId);expect(t.runtime.turn(a.turnId)?.status).toBe('running');upload.release();const turn=await terminal(t.runtime,a.turnId);expect(turn.status).toBe('aborted');expect(turn.nativeAuthRenewal).toBeUndefined();expect(turn.result).toBeUndefined();expect(t.saved().auth).toBe(native('after',expiry+60));expect(t.saved().recoverable).toBe(true);
});
