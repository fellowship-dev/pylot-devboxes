import {expect,it} from 'vitest';
import {TurnQueue} from './turns.js';
import type {AgentHarness} from '@pylot-devboxes/core';
it('awaits failed-turn auth persistence before terminal status and next turn',async()=>{
 let release!:()=>void;let uploads=0;let starts=0;
 const barrier=new Promise<void>(r=>release=r);
 const harness:AgentHarness={id:'codex',environment:()=>({}),files:()=>({}),sessionDirs:()=>[],async *runTurn(){starts++;yield {type:'done',exitCode:1};}};
 const q=new TurnQueue({harness,env:()=>({}),beforeFinish:async()=>{uploads++;await barrier;}});
 const a=q.enqueue({prompt:'a',cwd:'/'});q.enqueue({prompt:'b',cwd:'/'});
 await new Promise(r=>setTimeout(r,0));expect(a.status).toBe('running');expect(starts).toBe(1);expect(uploads).toBe(1);
 release();await q.idle();expect(starts).toBe(2);expect(uploads).toBe(2);expect(a.status).toBe('failed');
});
it('fails a successful model turn when protected auth upload fails',async()=>{
 const harness:AgentHarness={id:'codex',environment:()=>({}),files:()=>({}),sessionDirs:()=>[],async *runTurn(){yield {type:'done',exitCode:0};}};
 const q=new TurnQueue({harness,env:()=>({}),beforeFinish:async()=>{throw new Error('secret must not appear');}});const t=q.enqueue({prompt:'a',cwd:'/'});await q.idle();expect(t.status).toBe('failed');expect(t.error).toMatch(/recoverability unavailable/);expect(t.error).not.toMatch(/secret/);
});
it('waits for native process termination before persisting an aborted turn',async()=>{
 let exited!:()=>void;let started!:()=>void;let persisted=false;
 const exit=new Promise<void>(r=>exited=r);const running=new Promise<void>(r=>started=r);
 const harness:AgentHarness={id:'codex',environment:()=>({}),files:()=>({}),sessionDirs:()=>[],async *runTurn(req){
  started();try {await new Promise<void>(r=>req.signal!.addEventListener('abort',()=>r(),{once:true}));yield {type:'error',message:'aborted'};} finally {await exit;}
 }};
 const q=new TurnQueue({harness,env:()=>({}),beforeFinish:async()=>{persisted=true;}});const t=q.enqueue({prompt:'a',cwd:'/'});await running;q.abort(t.id);await new Promise(r=>setTimeout(r,0));expect(persisted).toBe(false);expect(t.status).toBe('running');exited();await q.idle();expect(persisted).toBe(true);expect(t.status).toBe('aborted');
});
