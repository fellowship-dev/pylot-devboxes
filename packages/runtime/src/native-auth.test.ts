import { expect, it } from 'vitest';
import { NativeAuth } from './native-auth.js';
const auth = (refresh = 'synthetic-refresh') => JSON.stringify({auth_mode:"chatgpt",tokens:{id_token:'synthetic-id',access_token:'synthetic-access',refresh_token:refresh,account_id:'account-a'},last_refresh:'2020-01-01T00:00:00Z'});
function setup() {
 const files = new Map<string,Uint8Array>(); const objects = new Map<string,Uint8Array>(); let seeds=0; let fail=false;
 const fs = {exists:async(p:string)=>files.has(p),readFile:async(p:string)=>{if(!files.has(p)) throw new Error('missing');return files.get(p)!;},writeFile:async(p:string,v:string|Uint8Array)=>{files.set(p,typeof v==='string'?Buffer.from(v):v);},rm:async()=>{}};
 const store = {put:async(k:string,v:Uint8Array)=>{if(fail)throw new Error('upload denied');objects.set(k,v);},get:async(k:string)=>objects.get(k)};
 const broker = {harnessCredentials:async(transfer?:unknown)=>{seeds++; return {...(transfer?{}:{codexAuthJson:auth()}),codexAuthStreamId:'stream-a'};}};
 const make = (restoreFrom?:string, devboxId?:string) => new NativeAuth({fs,store,broker,home:'/home',devboxId:devboxId??(restoreFrom?'b':'a'),restoreFrom});
 return {files,objects,store,make,seeds:()=>seeds,deny:()=>{fail=true;}};
}
it('seeds once then preserves rotated state across turns and successor restore',async()=>{
 const t=setup();const native=t.make();await native.prepare();t.files.set('/home/.codex/auth.json',Buffer.from(auth('rotated')));await native.persist();await native.prepare();await native.persist();expect(t.seeds()).toBe(1);expect((await native.credentials()).codexAuthJson).toBe(auth('rotated'));
 const successor=t.make('a');await successor.prepare();expect((await successor.credentials()).codexAuthJson).toBe(auth('rotated'));expect(t.seeds()).toBe(2);
 const third=t.make('b','c');await third.prepare();expect((await third.credentials()).codexAuthJson).toBe(auth('rotated'));expect(t.seeds()).toBe(3);
});
it('fails hard on missing restore and storage failure, never reseeds',async()=>{
 const t=setup();await expect(t.make('a').prepare()).rejects.toThrow(/reauthentication/);expect(t.seeds()).toBe(0);
 const n=t.make();await n.prepare();t.deny();await expect(n.persist()).rejects.toThrow(/upload denied/);await expect(n.prepare()).rejects.toThrow(/recoverability/);expect(t.seeds()).toBe(1);
});

it('serializes overlapping auth writes and preserves the newest rotation',async()=>{
 const t=setup();const native=t.make();await native.prepare();
 const writes:string[]=[];let release!:()=>void;let entered!:()=>void;
 const blocked=new Promise<void>(r=>release=r);const firstStarted=new Promise<void>(r=>entered=r);
 const put=t.store.put;t.store.put=async(k,v)=>{const a=JSON.parse(Buffer.from(v).toString());writes.push(a.auth);if(writes.length===1){entered();await blocked;}await put(k,v);};
 t.files.set('/home/.codex/auth.json',Buffer.from(auth('rotation-one')));const first=native.persist();await firstStarted;
 t.files.set('/home/.codex/auth.json',Buffer.from(auth('rotation-two')));const second=native.persist();
 await new Promise(r=>setTimeout(r,0));expect(writes).toEqual([auth('rotation-one')]);release();await Promise.all([first,second]);
 const saved=JSON.parse(Buffer.from(t.objects.get('auth')!).toString());expect(saved.auth).toBe(auth('rotation-two'));expect(saved.generation).toBe(3);
});

it('refuses stale protected state after an unpersisted native rotation',async()=>{
 const t=setup();const native=t.make();await native.prepare();await native.prepare();
 t.files.set('/home/.codex/auth.json',Buffer.from(auth('unpersisted-rotation')));t.deny();await expect(native.persist()).rejects.toThrow();
 await expect(t.make('a').prepare()).rejects.toThrow(/binding invalid/);expect(t.seeds()).toBe(1);
});

it('rejects cross-harness and cross-lineage auth before requesting transfer',async()=>{
 for(const changed of [{harness:'claude'},{devboxId:'different-lineage'},{digest:'wrong'}]){
  const t=setup();await t.make().prepare();const state=JSON.parse(Buffer.from(t.objects.get('auth')!).toString());t.objects.set('auth',Buffer.from(JSON.stringify({...state,...changed})));
  await expect(t.make('a').prepare()).rejects.toThrow(/binding invalid/);expect(t.seeds()).toBe(1);
 }
});
