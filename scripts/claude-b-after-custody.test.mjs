import test from 'node:test';
import assert from 'node:assert/strict';
import {digest,claudeBAfterCommand,verifyClaudeBAfterCustodySource} from './live-release-check.mjs';
const id=n=>`${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`,h=n=>String(n).repeat(40),at=n=>new Date(Date.UTC(2026,0,1,0,0,n)).toISOString();
function fixture(){
 const a=id(1),box=id(2),session=id(3),sha=h(1),tree=h(2),parent=h(3),nonce='abcd'.repeat(8),memory='memory';
 const manifest={candidate:h(4),cli:'/frozen/pylot',cliSha256:'cli',build:'recipe@3.0',scenario:'expiry-restore-300',procedureMode:'deterministic-hook',nonce,memory,effectiveConfig:{executionRoleArn:'arn:aws:iam::123456789012:role/exec',region:'us-east-1',namespace:'trial',bucket:'bucket',recipesDir:'/old'},artifacts:Object.fromEntries(['package','stack','dockerfile','recipe'].map(n=>[n,{sha256:n}])),security:{script:{sha256:'script'},hook:{sha256:'hook'}}};
 const current=structuredClone(manifest);current.scenario='native-resume-900';current.effectiveConfig.recipesDir='/new';
 const provider={devboxId:box,providerId:'provider-b',createdAt:at(310),expiresAt:at(610),harness:'claude',harnessAccess:'direct',recipe:'recipe',restoreFrom:a,state:'ready'};
 const entries=[{action:'up',box:a,predecessor:{checkpoint:{sha:h(5)}}},{action:'security-proof',box:a},...['initial','continue'].map(phase=>({phase,box:a,session,checkpoint:{ok:true,sessionArchived:true}})),{control:'nonzero-tool',box:a,session},{action:'resume-ack',box:a,next:box,at:at(311)},{action:'resume',box:a,next:box,beforeCap:false,before:{info:{state:'terminated',expiresAt:at(300),providerId:'provider-a'}},after:{info:provider}}];
 entries.push({phase:'B',box,session,turnId:id(9),at:at(360),git:{sha,tree},checkpoint:{ok:true,sessionArchived:true}});
 const command=claudeBAfterCommand({box,nonce,sha,tree}),prompt='Execute exactly this single shell tool command once. Stop on any error. Do not edit repository files, commit, push, repair, inspect credentials, or run other tools. '+command;
 const expected={sha,tree,status:''},result={box,nonce,stage:'B-after',pid:315,servicePath:'/tmp/u45-http-'+nonce+'/server.cjs',before:expected,after:expected};
 const quote=s=>"'"+s.replaceAll("'","'\"'\"'")+"'";
 const turn={id:id(4),prompt,sessionId:session,status:'done',finishedAt:at(400),events:[{type:'session',sessionId:session},{type:'tool_use',id:'tool',name:'Bash',input:{command:command.replace(';directory.mkdir(mode=0o700)','\ndirectory.mkdir(mode=0o700)')}},{type:'tool_result',id:'tool',name:'Bash',isError:false,output:'U45_SUPPLEMENT '+JSON.stringify(result)+'\n'},{type:'usage',inputTokens:1,outputTokens:1},{type:'done',exitCode:0,sessionId:session}]};
 const state={devboxId:box,harness:'claude',sessionId:session,savedAt:at(420),commits:{'pylot-devboxes':sha}};
 const protectedState={readAt:at(430),state,stateSha256:digest(JSON.stringify(state)),stateObject:{bucket:'bucket',key:`sessions/${box}/state.json`,ContentLength:Buffer.byteLength(JSON.stringify(state)),ETag:'etag',LastModified:at(420)},sessionArchiveObject:{bucket:'bucket',key:`sessions/${box}/session.tgz`,ContentLength:100,ETag:'etag',LastModified:at(420)}};
 const proof={version:1,kind:'failed-expiry300-claude-b-after-checkpoint',sourceQualified:false,harness:'claude',box,session,workspace:{sha,tree,parent,fixture:`.release-fixture-${nonce.slice(0,16)}-claude`},previousManifestSha256:'manifest',previousJournalSha256:'journal',target:{candidate:current.candidate,cliSha256:current.cliSha256,artifacts:Object.fromEntries(Object.entries(current.artifacts).map(([k,v])=>[k,v.sha256]))},failure:{path:'/driver/supplement.stdout'},failureExit:{path:'/driver/supplement.exit.json'},amendment:{sha256:'amendment'},aState:{sha256:'astate'}};
 const context={previous:manifest,current,manifestSha256:'manifest',journalSha256:'journal',entries,turn,binding:{box,stage:'B-after',session,nonce,command,prompt,checkpoint:{sha,tree},amendmentSha256:'amendment'},hold:{result:'HOLD',stage:'supplement-B-after',at:at(402),automaticRetry:false,automaticCleanup:false,boxes:[a,box],children:[{label:'supplement-B-after',exit:1,stem:'/driver/supplement'},{label:'forward',exit:null,pid:42}]},failure:{accepted:false,errorType:'RuntimeError',error:'native command differs'},failureExit:{exit:1,at:at(401)},beforeStatus:{provider,runtime:{sessionId:session,phase:'ready',busy:false,turns:0}},postAck:{native:{vm:{microvmId:provider.providerId,imageArn:'arn:aws:lambda:us-east-1:123456789012:microvm-image:trial-recipe',imageVersion:'3.0',maximumDurationInSeconds:300}},authProvenance:{exactApprovedBytes:true},accepted:true,box,manifestSha256:'manifest',nativeAuthAccepted:true,providerImageBindingAccepted:true,zeroNativeTurns:true,runtimeControlPresent:true},amendment:{version:1,box,parent:a,manifestSha256:'manifest',protectedState:{sha256:'astate'}},aState:{state:{devboxId:a,harness:'claude',sessionId:session,commits:{'pylot-devboxes':sha}}},parentCleanup:{box,exit:0,command:['devbox','down',box],originalJournalUnchanged:true},protectedState,nativeTerminal:{readAt:at(430),native:{microvmId:provider.providerId,state:'TERMINATED',terminatedAt:at(421),imageArn:'arn:aws:lambda:us-east-1:123456789012:microvm-image:trial-recipe',imageVersion:'3.0',maximumDurationInSeconds:300}},processClosure:{readAt:at(431),checks:[{absent:true,pids:[42]}]},git:{sha,tree,parents:parent,subject:'devbox checkpoint',unchangedOutsideFixture:true,files:{'answer.txt':digest(nonce)+'\n','inherited-tracked.txt':digest(nonce+':tracked')+'\n','inherited-untracked.txt':digest(nonce+':untracked')+'\n','continuation.txt':digest(memory)+'\n'}},live:{...provider,state:'terminated'},now:Date.parse(at(500))};
 context.phaseBTurn={...structuredClone(turn),id:id(9),finishedAt:at(355)};context.phaseBTurn.events[1].input.command='node --test --test-reporter=tap scripts/qualification-security-unit.test.mjs';context.phaseBTurn.events[2].output='1..8\n# tests 8\n# pass 8\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n';
 return {proof,context};
}
test('Claude B-after recovery preserves custody only',()=>{const {proof,context}=fixture();const r=verifyClaudeBAfterCustodySource(proof,context);assert.equal(r.sourceQualified,false);assert.equal(r.session,proof.session);assert.equal(r.workspace.sha,proof.workspace.sha);});

const mutations={
 'wrong future selector':(p,c)=>c.current.build='recipe@5.0',
 'wrong previous selector':(p,c)=>c.previous.build='recipe@5.0',
 'wrong postack ARN':(p,c)=>c.postAck.native.vm.imageArn+='-foreign',
 'wrong terminal ARN':(p,c)=>c.nativeTerminal.native.imageArn+='-foreign',
 'wrong terminal version':(p,c)=>c.nativeTerminal.native.imageVersion='5.0',
 'different image':(p,c)=>c.postAck.native.vm.imageVersion='5.0',
 'auth unapproved':(p,c)=>c.postAck.authProvenance.exactApprovedBytes=false,
 'different literal':(p,c)=>c.turn.events[1].input.command=c.turn.events[1].input.command.replace('3000','3001'),
 'extra shell effect':(p,c)=>c.turn.events[1].input.command+='; id',
 'wrong phaseB output':(p,c)=>c.phaseBTurn.events[2].output='# tests 8',
 'wrong cleanupbox':(p,c)=>c.parentCleanup.box=id(8),
 'failed cleanup':(p,c)=>c.parentCleanup.exit=1,
 'stale protected state':(p,c)=>c.protectedState.state.savedAt=at(100),
 'wrong harness':p=>p.harness='codex',
 'wrong target':(p,c)=>c.current.scenario='expiry-restore-300',
 'qualified claim':p=>p.sourceQualified=true,
 'extra C':(p,c)=>c.entries.push({phase:'C'}),
 'missing B':(p,c)=>c.entries.pop(),
 'wrong failed stage':(p,c)=>c.hold.stage='supplement-B-before',
 'wrong native B turn':(p,c)=>c.phaseBTurn.id=id(8),
 'changed payload':(p,c)=>c.turn.events[1].input.command+='; true',
 'wrong result Git':(p,c)=>c.turn.events[2].output=c.turn.events[2].output.replace(h(1),h(8)),
 'missing archive':(p,c)=>c.protectedState.sessionArchiveObject.ContentLength=0,
 'wrong latest checkpoint':(p,c)=>c.protectedState.state.commits['pylot-devboxes']=h(8),
 'still live':(p,c)=>c.nativeTerminal.native.state='RUNNING',
 'wrong incarnation':(p,c)=>c.live.providerId='other',
 'process unresolved':(p,c)=>c.processClosure.checks[0].absent=false,
 'changed tree':(p,c)=>c.git.tree=h(8),
 'outside source edit':(p,c)=>c.git.unchangedOutsideFixture=false,
};
for(const[name,mutate]of Object.entries(mutations))test('Claude B-after rejects '+name,()=>{const{proof,context}=fixture();mutate(proof,context);assert.throws(()=>verifyClaudeBAfterCustodySource(proof,context));});
