import test from 'node:test';
import assert from 'node:assert/strict';
import {digest,restoredBBeforeCommand,custodyShellWords,verifyRestoredBCustodySource} from './live-release-check.mjs';
const id=n=>`${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`,h=n=>String(n).repeat(40),at=n=>new Date(Date.UTC(2026,0,1,0,0,n)).toISOString();
function fixture(){
 const a=id(1),box=id(2),session=id(3),sha=h(1),tree=h(2),parent=h(3),nonce='abcd'.repeat(8),memory='memory';
 const manifest={candidate:h(4),cli:'/frozen/pylot',cliSha256:'cli',scenario:'expiry-restore-300',procedureMode:'deterministic-hook',nonce,memory,effectiveConfig:{bucket:'bucket',recipesDir:'/old'},artifacts:Object.fromEntries(['package','stack','dockerfile','recipe'].map(n=>[n,{sha256:n}])),security:{script:{sha256:'script'},hook:{sha256:'hook'}}};
 const current=structuredClone(manifest);current.scenario='native-resume-900';current.effectiveConfig.recipesDir='/new';
 const provider={devboxId:box,providerId:'provider-b',createdAt:at(310),expiresAt:at(610),harness:'codex',harnessAccess:'direct',recipe:'recipe',restoreFrom:a,state:'ready'};
 const entries=[{action:'up',box:a,predecessor:{checkpoint:{sha:h(5)}}},{action:'security-proof',box:a},...['initial','continue'].map(phase=>({phase,box:a,session,checkpoint:{ok:true,sessionArchived:true}})),{control:'nonzero-tool',box:a,session},{action:'resume-ack',box:a,next:box,at:at(311)},{action:'resume',box:a,next:box,beforeCap:false,before:{info:{state:'terminated',expiresAt:at(300),providerId:'provider-a'}},after:{info:provider}}];
 const command=restoredBBeforeCommand({box,nonce,sha,tree}),prompt='Execute exactly this single shell tool command once. Stop on any error. Do not edit repository files, commit, push, repair, inspect credentials, or run other tools. '+command;
 const expected={sha,tree,status:''},result={box,nonce,stage:'B-before',port3000:'ECONNREFUSED',before:expected,after:expected};
 const quote=s=>"'"+s.replaceAll("'","'\"'\"'")+"'";
 const turn={id:id(4),prompt,sessionId:session,status:'done',finishedAt:at(400),events:[{type:'session',sessionId:session},{type:'tool_use',id:'tool',name:'shell',input:{command:'/bin/sh -c '+quote(command)}},{type:'tool_result',id:'tool',name:'shell',isError:false,output:'U45_SUPPLEMENT '+JSON.stringify(result)+'\n'},{type:'usage',inputTokens:1,outputTokens:1},{type:'done',exitCode:0,sessionId:session}]};
 const state={devboxId:box,harness:'codex',sessionId:session,savedAt:at(420),commits:{'pylot-devboxes':sha}};
 const protectedState={readAt:at(430),state,stateSha256:digest(JSON.stringify(state)),stateObject:{bucket:'bucket',key:`sessions/${box}/state.json`,ContentLength:Buffer.byteLength(JSON.stringify(state)),ETag:'etag',LastModified:at(420)},sessionArchiveObject:{bucket:'bucket',key:`sessions/${box}/session.tgz`,ContentLength:100,ETag:'etag',LastModified:at(420)}};
 const proof={version:1,kind:'failed-expiry300-restored-b-checkpoint',sourceQualified:false,harness:'codex',box,session,workspace:{sha,tree,parent,fixture:`.release-fixture-${nonce.slice(0,16)}-codex`},previousManifestSha256:'manifest',previousJournalSha256:'journal',target:{candidate:current.candidate,cliSha256:current.cliSha256,artifacts:Object.fromEntries(Object.entries(current.artifacts).map(([k,v])=>[k,v.sha256]))},failure:{path:'/driver/supplement.stdout'},failureExit:{path:'/driver/supplement.exit.json'},amendment:{sha256:'amendment'},aState:{sha256:'astate'}};
 const context={previous:manifest,current,manifestSha256:'manifest',journalSha256:'journal',entries,turn,binding:{box,stage:'B-before',session,nonce,command,prompt,checkpoint:{sha,tree},amendmentSha256:'amendment'},hold:{result:'HOLD',stage:'supplement-B-before',at:at(402),automaticRetry:false,automaticCleanup:false,boxes:[a,box],children:[{label:'supplement-B-before',exit:1,stem:'/driver/supplement'},{label:'forward',exit:null,pid:42}]},failure:{accepted:false,errorType:'RuntimeError',error:'native command differs'},failureExit:{exit:1,at:at(401)},beforeStatus:{provider,runtime:{sessionId:session,phase:'ready',busy:false,turns:0}},postAck:{accepted:true,box,manifestSha256:'manifest',nativeAuthAccepted:true,providerImageBindingAccepted:true,zeroNativeTurns:true,runtimeControlPresent:true},amendment:{version:1,box,parent:a,manifestSha256:'manifest',protectedState:{sha256:'astate'}},aState:{state:{devboxId:a,harness:'codex',sessionId:session,commits:{'pylot-devboxes':sha}}},terminalStatus:{providerName:'lambda-microvm',provider:{...provider,state:'terminated'}},protectedState,authProof:{box,casOwner:box,harness:'codex',generation:30,recoverable:true,sameDedicatedBinding:true,readAt:at(430),expiresAt:at(900)},processClosure:{readAt:at(431),checks:[{absent:true,pids:[42]}]},git:{sha,tree,parents:parent,subject:'devbox checkpoint',unchangedOutsideFixture:true,files:{'answer.txt':digest(nonce)+'\n','inherited-tracked.txt':digest(nonce+':tracked')+'\n','inherited-untracked.txt':digest(nonce+':untracked')+'\n','continuation.txt':digest(memory)+'\n'}},live:{...provider,state:'terminated'},now:Date.parse(at(500))};
 return {proof,context};
}
test('restored B recovery preserves custody only',()=>{const {proof,context}=fixture();const r=verifyRestoredBCustodySource(proof,context);assert.equal(r.sourceQualified,false);assert.equal(r.session,proof.session);assert.equal(r.workspace.sha,proof.workspace.sha);});
const mutations={
 'wrong source scenario':(p,c)=>c.previous.scenario='native-resume-900',
 'wrong target scenario':(p,c)=>c.current.scenario='expiry-restore-300',
 'qualified claim':p=>p.sourceQualified=true,
 'source manifest altered':p=>p.previousManifestSha256='other',
 'source CLI changed':(p,c)=>c.previous.cliSha256='other',
 'artifact changed':(p,c)=>c.current.artifacts.package.sha256='other',
 'extra phase':(p,c)=>c.entries.push({phase:'B'}),
 'same incarnation':(p,c)=>c.entries[6].after.info.providerId='provider-a',
 'A not expired':(p,c)=>c.entries[6].before.info.expiresAt=at(900),
 'missing resume ack':(p,c)=>c.entries[5].action='other',
 'wrong hold':(p,c)=>c.hold.stage='initial',
 'wrong failure':(p,c)=>c.failure.error='other',
 'extra tool':(p,c)=>c.turn.events.push(c.turn.events[1]),
 'different program':(p,c)=>c.binding.command+='; true',
 'extra outer command':(p,c)=>c.turn.events[1].input.command+='; true',
 'shell separator newline':(p,c)=>c.turn.events[1].input.command=c.turn.events[1].input.command.replace('/bin/sh -c','/bin/sh\n-c'),
 'stale postack':(p,c)=>c.postAck.zeroNativeTurns=false,
 'wrong inherited checkpoint':(p,c)=>c.aState.state.commits['pylot-devboxes']=h(8),
 'live writer':(p,c)=>c.live.state='ready',
 'wrong provider':(p,c)=>c.live.providerId='other',
 'auth rewind':(p,c)=>c.authProof.generation=29,
 'wrong auth owner':(p,c)=>c.authProof.casOwner=id(1),
 'missing archive':(p,c)=>c.protectedState.sessionArchiveObject.ContentLength=0,
 'wrong protected session':(p,c)=>c.protectedState.state.sessionId=id(8),
 'unclosed process':(p,c)=>c.processClosure.checks[0].pids=[],
 'unrelated source edit':(p,c)=>c.git.unchangedOutsideFixture=false,
 'missing continuation':(p,c)=>delete c.git.files['continuation.txt'],
};
for(const [name,mutate]of Object.entries(mutations))test('restored B rejects '+name,()=>{const {proof,context}=fixture();mutate(proof,context);assert.throws(()=>verifyRestoredBCustodySource(proof,context));});
test('shell parser rejects expansions, operators and unquoted newlines',()=>{for(const s of ['sh\n-c x','/bin/sh -c "$(id)"','/bin/sh -c "`id`"','/bin/sh -c x; true'])assert.throws(()=>custodyShellWords(s));});

test('shell parser rejects escaped unquoted newline rather than changing payload bytes',()=>{assert.throws(()=>custodyShellWords("/bin/sh -c 'a'\\\n'b'"));});
