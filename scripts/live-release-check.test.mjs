import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyTurn, verifyFixture, verifyDenial, digest } from './live-release-check.mjs';
const command = 'npm ci && npm test && npm run build && npm run pack:cli';
const fixture = () => ({ id: 'turn', status: 'done', sessionId: 'native-session', events: [
  {type: 'usage', inputTokens: 10, outputTokens: 15},
  {type: 'tool_use', id: 'tool', input: {command}},
  {type: 'tool_result', id: 'tool', isError: false, output: 'Test Files 25 passed (25)\nTests 538 passed (538)'},
  {type: 'done', exitCode: 0},
] });
test('clean native protocol proof passes; no text verdict used', () => assert.equal(verifyTurn(fixture(), {command}), 'native-session'));
test('agent green text without native model usage fails', () => {
  const t = fixture(); t.events = t.events.filter(e => e.type !== 'usage'); t.result = 'PASS all tests';
  assert.throws(() => verifyTurn(t, {command}), /model-call/);
});
test('missing session/tool/turn and nonzero native exit fail', () => {
  for (const mutate of [t => delete t.id, t => delete t.sessionId, t => t.events = t.events.filter(e => e.type !== 'tool_use'), t => t.events.at(-1).exitCode = 17]) {
    const t = fixture(); mutate(t); assert.throws(() => verifyTurn(t, {command}));
  }
});
test('real command failure cannot be hidden by agent final success', () => {
  const t = fixture(); t.events[2].isError = true; t.result = 'all good';
  assert.throws(() => verifyTurn(t, {command}), /failed tool/);
});
test('skipped repo checks and echoed command cannot qualify', () => {
  const t = fixture(); t.events[1].input.command = `echo '${command}'`;
  assert.throws(() => verifyTurn(t, {command}), /not executed/);
  t.events[1].input.command = command; t.events[2].output = 'PASS';
  assert.throws(() => verifyTurn(t, {command}), /test runner report/);
});
const initialCandidate = 'a'.repeat(40);
const preludeFixture = (actual = `git rev-parse HEAD && ${command}`, output = initialCandidate + '\nTest Files 46 passed (46)\nTests 622 passed (622)') => {
  const t = fixture(); t.events[1].input.command = actual; t.events[2].output = output; return t;
};
test('initial candidate permits only exact read-only prelude and existing shell wrappers', () => {
  verifyTurn(fixture(), {command, initialCandidate});
  for (const actual of [`git rev-parse HEAD && ${command}`, ...['bash','zsh','sh'].map(sh => `/bin/${sh} -lc 'git rev-parse HEAD && ${command}'`)]) {
    for (const newline of ['\n','\r\n']) verifyTurn(preludeFixture(actual, initialCandidate + newline + 'Test Files 46 passed (46)\nTests 622 passed (622)'), {command, initialCandidate});
  }
});
test('exact nonlogin sh wrapper preserves command and initial candidate proof', () => {
  for (const prelude of [false,true]) {
    const wanted=prelude?`git rev-parse HEAD && ${command}`:command;
    const t=prelude?preludeFixture(`/bin/sh -c '${wanted}'`):fixture();
    t.events[1].input.command=`/bin/sh -c '${wanted}'`;
    assert.equal(verifyTurn(t,{command,...(prelude?{initialCandidate}:{})}),'native-session');
  }
});
test('nonlogin sh wrapper rejects altered argv, commands and invalid native proof', () => {
  const wanted=`git rev-parse HEAD && ${command}`;
  for(const actual of [`/bin/sh -c '${wanted}; true'`,`/bin/sh -c '${wanted}' ignored`,`/bin/sh -c '${wanted}' && true`,`/bin/sh -ec '${wanted}'`,`/bin/sh -c "${wanted}"`,`sh -c '${wanted}'`,`/bin/sh -c 'echo ${wanted}'`]) {
    assert.throws(()=>verifyTurn(preludeFixture(actual),{command,initialCandidate}),/not executed/);
  }
  for(const mutate of [t=>t.events[2].isError=true,t=>t.events[2].id='foreign',t=>t.events.push({...t.events[1]}),t=>t.events[2].output='b'.repeat(40)+'\nTests 622 passed',t=>t.events[2].output=initialCandidate+'\nPASS']) {
    const t=preludeFixture(`/bin/sh -c '${wanted}'`);mutate(t);assert.throws(()=>verifyTurn(t,{command,initialCandidate}));
  }
});
test('prelude is unavailable to later turns or failed controls', () => {
  assert.throws(() => verifyTurn(preludeFixture(), {command}), /not executed/);
  const t = preludeFixture(); t.events[2].isError = true;
  assert.throws(() => verifyTurn(t, {command, initialCandidate, failedControl:true}), /not executed/);
});
test('initial candidate output must be full frozen SHA on first line', () => {
  for (const output of ['b'.repeat(40), '', 'prefix\n'+initialCandidate, ' '+initialCandidate, initialCandidate+' suffix', initialCandidate+'\rX']) {
    assert.throws(() => verifyTurn(preludeFixture(undefined, output+'\nTest Files 46 passed\nTests 622 passed'), {command, initialCandidate}), /candidate output/);
  }
  assert.throws(() => verifyTurn(preludeFixture(), {command, initialCandidate:'aaa'}), /invalid initial/);
});
test('initial prelude rejects echo, skips, reordered checks and extra shell operations', () => {
  for (const actual of [`echo 'git rev-parse HEAD && ${command}'`, `git rev-parse HEAD; ${command}`, `git rev-parse HEAD || ${command}`, `git rev-parse HEAD && npm test`, `git rev-parse HEAD && npm test && npm ci && npm run build && npm run pack:cli`, `git rev-parse HEAD && ${command} && true`, `true && git rev-parse HEAD && ${command}`]) {
    assert.throws(() => verifyTurn(preludeFixture(actual), {command, initialCandidate}), /not executed/);
  }
});
test('initial prelude retains native pairing, usage, completion and successful test proof', () => {
  for (const mutate of [t => t.events.splice(2,1), t => t.events[2].id='other', t => t.events.push({...t.events[2]}), t => t.events.push({...t.events[1]}), t => t.events[2].isError=true, t => t.events.splice(0,1), t => t.events.pop(), t => t.events[2].output=initialCandidate+'\nPASS']) {
    const t=preludeFixture(); mutate(t); assert.throws(() => verifyTurn(t, {command, initialCandidate}));
  }
});
test('same native session required', () => assert.throws(() => verifyTurn(fixture(), {command, session: 'different'}), /conversation/));
test('known wrong nonce and recalled conversation independently fail', () => {
  assert.throws(() => verifyFixture({'answer.txt': 'wrong\n'}, 'nonce'), /nonce/);
  const files = {'answer.txt': digest('nonce')+'\n', 'continuation.txt': digest('memory')+'\n'};
  verifyFixture(files, 'nonce', 'memory');
  assert.throws(() => verifyFixture(files, 'nonce', 'different'), /conversation/);
});
test('nonzero broken tool is required, clean tool cannot pass that control', () => {
  const t = fixture(); t.events[2].isError = true;
  verifyTurn(t, {command, failedControl: true});
  assert.throws(() => verifyTurn(fixture(), {command, failedControl: true}), /wrong exit/);
});
test('credential denial control rejects accepted, absent, wrong-principal statuses', () => {
  const t = fixture(); t.events[2].output = 'PYLOT_DENIAL '+JSON.stringify({uid:1000,harness:401,localHarness:404,git:404,unrelatedSecret:404});
  verifyDenial(t, command);
  for (const p of [{uid:1000,harness:200,localHarness:404,git:404,unrelatedSecret:404},{uid:0,harness:401,localHarness:404,git:404,unrelatedSecret:404},{uid:1000,harness:401,localHarness:404,git:404}]) {
    t.events[2].output = 'PYLOT_DENIAL '+JSON.stringify(p);
    assert.throws(() => verifyDenial(t, command));
  }
});

import { mkdtempSync, appendFileSync, mkdirSync, writeFileSync, rmSync, readFileSync, symlinkSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { gitRead } from './live-release-check.mjs';
test('real Git: B unchanged checkpoint must publish; old skip is caught before C', () => {
  const root = mkdtempSync(join(tmpdir(), 'release-git-control-'));
  const git = (...args) => execFileSync('git', args, {encoding:'utf8', stdio:['ignore','pipe','pipe']}).trim();
  try {
    const repo = join(root, 'remote'); mkdirSync(repo);
    git('-C', repo, 'init'); git('-C', repo, 'config', 'user.name', 'Fellowship Contributors'); git('-C', repo, 'config', 'user.email', 'contributors@fellowship.dev');
    writeFileSync(join(repo, 'README'), 'candidate\n'); git('-C', repo, 'add', 'README'); git('-C', repo, 'commit', '-m', 'candidate');
    const candidate = git('-C', repo, 'rev-parse', 'HEAD');
    mkdirSync(join(repo, 'fixture'));
    for (const [name, content] of Object.entries({'answer.txt':digest('nonce'), 'continuation.txt':digest('memory'), 'inherited-tracked.txt':digest('nonce:tracked'), 'inherited-untracked.txt':digest('nonce:untracked')})) writeFileSync(join(repo,'fixture',name), content+'\n');
    git('-C', repo, 'add', 'fixture'); git('-C', repo, 'commit', '-m', 'inherited checkpoint'); git('-C', repo, 'branch', 'devbox/A');
    const evidence = join(root, 'evidence'); mkdirSync(evidence);
    const a = gitRead(evidence, 'refs/heads/devbox/A', candidate, 'fixture', 'nonce', 'memory', repo);
    // Reproduces old skip: B's worktree equals restored base, so no B branch published.
    assert.throws(() => gitRead(evidence, 'refs/heads/devbox/B', candidate, 'fixture', 'nonce', 'memory', repo), /outside command failed/);
    git('-C', repo, 'branch', 'devbox/B');
    const b = gitRead(evidence, 'refs/heads/devbox/B', candidate, 'fixture', 'nonce', 'memory', repo);
    assert.equal(a.tree, b.tree);
    for(const name of ['inherited-tracked.txt','inherited-untracked.txt']) {
      git('-C',repo,'checkout','-b','corrupt-'+name,'devbox/A');
      writeFileSync(join(repo,'fixture',name),'corrupted pending work\n');
      git('-C',repo,'add','fixture');git('-C',repo,'commit','-m','corrupted fixture');
      assert.throws(()=>gitRead(evidence,'refs/heads/corrupt-'+name,candidate,'fixture','nonce','memory',repo),/inherited|fixture/);
    }
    // A successor that fresh-clones candidate cannot pass even if it claims green.
    git('-C', repo, 'branch', 'devbox/C', candidate);
    assert.throws(() => gitRead(evidence, 'refs/heads/devbox/C', candidate, 'fixture', 'nonce', 'memory', repo), /outside command failed/);
  } finally { rmSync(root, {recursive:true, force:true}); }
});

import { main, ownsBox } from './live-release-check.mjs';
test('ownership cannot be adopted by a turn or forged successor without owned predecessor', () => {
  assert.equal(ownsBox([{phase:'initial',box:'other'}], 'other'), false);
  assert.equal(ownsBox([{action:'resume',box:'other',next:'C'}], 'C'), false);
  const entries = [{action:'up',box:'A'},{action:'resume-ack',box:'A',next:'B'}];
  assert.equal(ownsBox(entries, 'B'), true);
});
test('unowned box rejects before any CLI prompt/status; missing harness cannot check green', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-controller-'));
  try {
    const recipe = join(root, 'recipe.yaml'); const cli = join(root, 'cli'); const pkg = join(root, 'package.tgz'); const stack = join(root, 'stack.tgz'); const df = join(root, 'Dockerfile');
    const candidate = 'a'.repeat(40);
    writeFileSync(recipe, 'repos:\n  - repo: fellowship-dev/pylot-devboxes\n    ref: '+candidate+'\nmaxLifetimeSeconds: 1800\n');
    for (const path of [pkg,stack,df]) writeFileSync(path, 'frozen\n');
    writeFileSync(cli, '#!/usr/bin/env node\nif(process.argv[3]==="config")console.log('+JSON.stringify(configOutput())+');else process.exitCode=99;', {mode:0o755});
    const dir = join(root, 'evidence');
    await main(['init','--dir',dir,'--candidate',candidate,'--cli',cli,'--package',pkg,'--stack',stack,'--recipe',recipe,'--dockerfile',df,'--owner','operator','--budget-usd','1','--lane','short']);
    // Only config works: any accidental prompt/status would fail.
    await assert.rejects(main(['turn','--dir',dir,'--harness','claude','--box','dogfood','--phase','initial']), /unowned box/);
    await assert.rejects(main(['control','--dir',dir,'--harness','claude','--box','dogfood','--kind','nonzero-tool']), /unowned box/);
    await assert.rejects(main(['check','--dir',dir]), /missing harness/);
    writeFileSync(join(dir,'claude.jsonl'), ['initial','continue','B'].map(phase=>JSON.stringify({phase,box:'owned'})).join('\n')+'\n');
    await assert.rejects(main(['check','--dir',dir]), /missing claude phase C/);
    writeFileSync(pkg, 'changed\n');
    await assert.rejects(main(['check','--dir',dir]), /frozen artifact changed/);
  } finally { rmSync(root, {recursive:true, force:true}); }
});

test('retired qualification lane rejects before CLI access and historical manifests cannot qualify', async () => {
  const root=mkdtempSync(join(tmpdir(),'release-short-only-'));
  try {
    const dir=join(root,'evidence');
    await assert.rejects(main(['init','--dir',dir,'--candidate','a'.repeat(40),'--budget-usd','1','--lane','eight-hour']),/qualification lane must be short/);
    mkdirSync(dir);
    writeFileSync(join(dir,'manifest.json'),JSON.stringify({candidate:'a'.repeat(40),lane:'eight-hour'}));
    await assert.rejects(main(['check','--dir',dir]),/unsupported qualification lane/);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('owned failed first-session checkpoint still permits termination, retaining deficit', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-cleanup-'));
  try {
    const dir = join(root,'evidence'); const cli = join(root,'cli'); const state = join(root,'state'); const candidate='b'.repeat(40); const box='11111111-1111-4111-8111-111111111111';
    writeFileSync(state,'ready');
    writeFileSync(cli, `#!/usr/bin/env node\nconst fs=require('node:fs');const state=${JSON.stringify(state)};const op=process.argv[3];if(op==='config')console.log(${JSON.stringify(configOutput())});else if(op==='status')console.log(JSON.stringify({providerName:'lambda-microvm',provider:{devboxId:${JSON.stringify(box)},providerId:'native-vm',createdAt:'2026-10-13T00:00:00Z',expiresAt:'2026-10-13T00:30:00Z',recipe:'selftest',harness:'claude',harnessAccess:'direct',state:fs.readFileSync(state,'utf8')}}));else if(op==='persist'){console.log(JSON.stringify({ok:false,sessionArchived:false}));process.exitCode=1;}else if(op==='down')fs.writeFileSync(state,'terminated');else process.exitCode=99;`, {mode:0o755});
    const recipe=join(root,'recipe');writeFileSync(recipe, 'repos:\n  - repo: fellowship-dev/pylot-devboxes\n    ref: '+candidate+'\nmaxLifetimeSeconds: 1800\n');
    const frozen=join(root,'frozen');writeFileSync(frozen,'artifact');
    await main(['init','--dir',dir,'--candidate',candidate,'--cli',cli,'--package',frozen,'--stack',frozen,'--recipe',recipe,'--dockerfile',frozen,'--owner','operator','--budget-usd','1','--lane','short']);
    writeFileSync(join(dir,'claude.jsonl'), JSON.stringify({action:'up',box})+'\n');
    await main(['lifecycle','--dir',dir,'--harness','claude','--box',box,'--operation','down']);
    const entries=readFileSync(join(dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert(entries.some(e=>e.action==='checkpoint-deficit'));
    assert(entries.some(e=>e.action==='down'&&e.after.info.state==='terminated'));
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('terminal observation real main polls once after successful down and never repeats mutations', async () => {
  const root = mkdtempSync(join(tmpdir(), 'release-cleanup-'));
  try {
    const dir = join(root,'evidence'); const cli = join(root,'cli'); const state = join(root,'state'); const candidate='b'.repeat(40); const box='11111111-1111-4111-8111-111111111111';
    writeFileSync(state,'ready');
    writeFileSync(cli, `#!/usr/bin/env node\nconst fs=require('node:fs');const state=${JSON.stringify(state)};const op=process.argv[3];fs.appendFileSync(state+'.calls',op+'\\n');if(op==='config')console.log(${JSON.stringify(configOutput())});else if(op==='status'){const v=fs.readFileSync(state,'utf8');if(v==='terminating')fs.writeFileSync(state,'terminated');console.log(JSON.stringify({providerName:'lambda-microvm',provider:{devboxId:${JSON.stringify(box)},providerId:'native-vm',createdAt:'2026-10-13T00:00:00Z',expiresAt:'2026-10-13T00:30:00Z',recipe:'selftest',harness:'claude',harnessAccess:'direct',state:v}}));}else if(op==='persist'){console.log(JSON.stringify({ok:true,sessionArchived:true}));}else if(op==='down')fs.writeFileSync(state,'terminating');else process.exitCode=99;`, {mode:0o755});
    const recipe=join(root,'recipe');writeFileSync(recipe, 'repos:\n  - repo: fellowship-dev/pylot-devboxes\n    ref: '+candidate+'\nmaxLifetimeSeconds: 1800\n');
    const frozen=join(root,'frozen');writeFileSync(frozen,'artifact');
    await main(['init','--dir',dir,'--candidate',candidate,'--cli',cli,'--package',frozen,'--stack',frozen,'--recipe',recipe,'--dockerfile',frozen,'--owner','operator','--budget-usd','1','--lane','short']);
    writeFileSync(join(dir,'claude.jsonl'), JSON.stringify({action:'up',box})+'\n');
    await main(['lifecycle','--dir',dir,'--harness','claude','--box',box,'--operation','down']);
    const entries=readFileSync(join(dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    const calls=readFileSync(state+'.calls','utf8').trim().split('\n');assert.equal(calls.filter(x=>x==='persist').length,1);assert.equal(calls.filter(x=>x==='down').length,1);assert.equal(calls.filter(x=>x==='status').length,3);assert.deepEqual(entries.find(e=>e.action==='down').terminalObservations.map(x=>x.state),['terminating','terminated']);
    assert(entries.some(e=>e.action==='down'&&e.after.info.state==='terminated'));
  } finally {rmSync(root,{recursive:true,force:true});}
});

// Fake CLI integration: no network/provider/auth calls.
const configKeys = ['provider','region','bucket','executionRoleArn','buildRoleArn','namespace','brokerOperatorUrl','brokerDevboxUrl','recipesDir','runtimeDir','maxConcurrent'];
const configOutput = overrides => '# file: /private/operator/config.yaml\nKEY  VALUE  SOURCE\n'+configKeys.map(k=>k+'  '+(overrides?.[k]??(k==='provider'?'lambda-microvm':'-'))+'  default').join('\n');
async function transferFixture(run) {
  const root = mkdtempSync(join(tmpdir(), 'release-transfer-'));
  const oldBox='11111111-1111-4111-8111-111111111111', newBox='22222222-2222-4222-8222-222222222222';
  const dir=join(root,'new'), previous=join(root,'old'), cli=join(root,'cli'), calls=join(root,'calls'), config=join(root,'config');
  writeFileSync(config,JSON.stringify({state:'terminated',restoreFrom:oldBox,ack:newBox}));
  writeFileSync(cli, `#!/usr/bin/env node
const fs=require('node:fs');const a=process.argv.slice(3);fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+'\\n');const c=JSON.parse(fs.readFileSync(${JSON.stringify(config)}));if(a[0]==='config')console.log('# file: '+(c.configPath||'/original/config')+'\\nKEY  VALUE  SOURCE\\n'+${JSON.stringify(configKeys)}.map(k=>k+'  '+((c.effective||{})[k]??(k==='provider'?'lambda-microvm':'-'))+'  '+(c.source||'default')).join('\\n'));else if(a[0]==='up'){console.log(c.ack);if(c.afterUpEffective)fs.writeFileSync(${JSON.stringify(config)},JSON.stringify({...c,effective:c.afterUpEffective}));process.exitCode=c.exit||0;}else if(a[0]==='resume'){console.log(c.resumeAck||c.ack);fs.writeFileSync(${JSON.stringify(config)},JSON.stringify({...c,state:(c.resumeAck||c.ack)===${JSON.stringify(oldBox)}?'ready':'terminated'}));process.exitCode=c.exit||0;}else if(a[0]==='status')console.log(JSON.stringify({providerName:'lambda-microvm',provider:{devboxId:a[1],providerId:'vm',recipe:'trial',harness:c.harness||'codex',harnessAccess:c.route||'direct',state:a[1]===${JSON.stringify(oldBox)}?c.state:'ready',createdAt:c.createdAt,expiresAt:c.expiresAt,restoreFrom:c.restoreFrom}}));else process.exitCode=99;`, {mode:0o755});
  const artifact=join(root,'frozen');writeFileSync(artifact,'frozen'); const candidate='c'.repeat(40);
  for(const [d,trial] of [[previous,'short1'],[dir,'short2']]) {
    const lane='short', ttl=1800;
    const recipe=join(root,trial+'.yaml');writeFileSync(recipe,`name: trial-${trial}\nrepos:\n  - repo: fellowship-dev/pylot-devboxes\n    ref: ${candidate}\ngithub: proxy\nharness:\n  default: codex\n  codexBackend: chatgpt\nmaxLifetimeSeconds: ${ttl}\n`);
    await main(['init','--dir',d,'--candidate',candidate,'--cli',cli,'--package',artifact,'--stack',artifact,'--recipe',recipe,'--dockerfile',artifact,'--owner','operator','--budget-usd','1','--lane',lane]);
  }
  const entries=[{action:'up',box:oldBox},{phase:'C',box:oldBox,session:'native-session',checkpoint:{ok:true,sessionArchived:true},git:{sha:candidate,tree:'tree'}},{action:'down',box:oldBox,after:{info:{state:'terminated'}}}];
  const savePrevious=()=>writeFileSync(join(previous,'codex.jsonl'),entries.map(JSON.stringify).join('\n')+'\n');savePrevious();
  const up=(extra=[])=>main(['setup','--dir',dir,'--operation','up','--harness','codex','--restore-from',oldBox,'--previous-dir',previous,...extra]);
  const getCalls=()=>{try{return readFileSync(calls,'utf8').trim().split('\n').map(JSON.parse);}catch{return [];}};
  const setConfig=v=>writeFileSync(config,JSON.stringify({state:'terminated',restoreFrom:oldBox,ack:newBox,...v}));
  try {await run({root,dir,previous,oldBox,newBox,entries,savePrevious,up,getCalls,setConfig});} finally {rmSync(root,{recursive:true,force:true});}
}
test('terminal transfer creates the next short trial with its new recipe and retains linked ownership',()=>transferFixture(async f=>{
  await f.up();
  const calls=f.getCalls(), up=calls.find(c=>c[0]==='up');
  assert(calls.findIndex(c=>c[0]==='status'&&c[1]===f.oldBox)<calls.indexOf(up));
  assert.equal(up[up.indexOf('--restore-from')+1],f.oldBox);
  assert(up[1].endsWith('short2.yaml'));
  const log=readFileSync(join(f.dir,'codex.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(log[0].predecessor.box,f.oldBox);
  assert.equal(log[0].predecessor.session,'native-session');
  assert.equal(ownsBox(log,f.oldBox),false);assert.equal(ownsBox(log,f.newBox),true);
  assert.notEqual(JSON.parse(readFileSync(join(f.dir,'manifest.json'))).nonce,JSON.parse(readFileSync(join(f.previous,'manifest.json'))).nonce);
}));
test('transfer refuses suspended, unowned, incomplete and deficit predecessor before create',async()=>{
  for(const kind of ['suspended','unowned','phase','deficit','harness','route']) await transferFixture(async f=>{
    if(kind==='suspended')f.setConfig({state:'suspended'});
    if(kind==='harness')f.setConfig({harness:'claude'});
    if(kind==='route')f.setConfig({route:'proxy'});
    if(kind==='unowned')f.entries.shift();
    if(kind==='phase')f.entries[1].phase='B';
    if(kind==='deficit')f.entries.push({action:'checkpoint-deficit',box:f.oldBox});
    f.savePrevious();await assert.rejects(f.up());assert(!f.getCalls().some(c=>c[0]==='up'));
  });
});
test('transfer refuses changed previous artifact and mismatched frozen identity before create',async()=>{
  for(const kind of ['artifact','candidate','cliSha256','stack','package','recipe'])await transferFixture(async f=>{
    const p=join(f.previous,'manifest.json'),m=JSON.parse(readFileSync(p));
    if(kind==='artifact')writeFileSync(m.artifacts.package.path,'changed');
    else if(kind==='recipe') {const r=m.artifacts.recipe.path;writeFileSync(r,readFileSync(r,'utf8').replace('github: proxy','github: direct'));m.artifacts.recipe.sha256=digest(readFileSync(r));}
    else if(['stack','package'].includes(kind)){const r=join(f.root,'different');writeFileSync(r,'different');m.artifacts[kind]={path:r,sha256:digest(readFileSync(r))};}
    else m[kind]='d'.repeat(40);
    writeFileSync(p,JSON.stringify(m));await assert.rejects(f.up());assert(!f.getCalls().some(c=>c[0]==='up'));
  });
});
test('wrong returned lineage and failed acknowledged up retain ownership and attempts',async()=>{
  for(const config of [{restoreFrom:'wrong'},{exit:1}])await transferFixture(async f=>{
    f.setConfig(config);await assert.rejects(f.up());
    const entries=readFileSync(join(f.dir,'codex.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert(ownsBox(entries,f.newBox));assert(readFileSync(join(f.dir,'attempts.jsonl'),'utf8').includes('up'));
  });
});
test('unknown create acknowledgement is retained and blocks retry',()=>transferFixture(async f=>{
  f.setConfig({ack:'unknown'});await assert.rejects(f.up(),/unknown create acknowledgement/);
  await assert.rejects(f.up());assert.equal(f.getCalls().filter(c=>c[0]==='up').length,1);
}));

test('fresh up remains available and checks ready direct harness status',()=>transferFixture(async f=>{
  await main(['setup','--dir',f.dir,'--operation','up','--harness','codex']);
  const up=f.getCalls().find(c=>c[0]==='up');assert(!up.includes('--restore-from'));
  const log=JSON.parse(readFileSync(join(f.dir,'codex.jsonl'),'utf8').trim());assert.equal(log.predecessor,undefined);
  assert(f.getCalls().some(c=>c[0]==='status'&&c[1]===f.newBox));
}));
test('restore requires explicit previous directory before any create',()=>transferFixture(async f=>{
  await assert.rejects(main(['setup','--dir',f.dir,'--operation','up','--harness','codex','--restore-from',f.oldBox]),/previous-dir/);
  assert(!f.getCalls().some(c=>c[0]!=='config'));
}));

test('effective config drift blocks up before paid create',async()=>{
  for(const key of configKeys) await transferFixture(async f=>{
    f.setConfig({effective:{[key]:'changed-effective-value'}});
    await assert.rejects(f.up(),/effective CLI configuration changed/);
    assert(!f.getCalls().some(c=>c[0]==='up'));
  });
});
test('predecessor effective config mismatch blocks up even when current config matches',()=>transferFixture(async f=>{
  const path=join(f.previous,'manifest.json'),m=JSON.parse(readFileSync(path));
  m.effectiveConfig={...m.effectiveConfig,namespace:'different-previous-namespace'};writeFileSync(path,JSON.stringify(m));
  await assert.rejects(f.up(),/predecessor effective CLI configuration mismatch/);assert(!f.getCalls().some(c=>c[0]==='up'));
}));
test('effective config source labels and config path are provenance only',()=>transferFixture(async f=>{
  f.setConfig({source:'env',configPath:'/another/config'});await f.up();assert(f.getCalls().some(c=>c[0]==='up'));
}));

test('controller invoked through a symlink executes and rejects invalid invocation',()=>{
  const root=mkdtempSync(join(tmpdir(),'release-entrypoint-'));
  try {
    const alias=join(root,'controller.mjs');symlinkSync(new URL('./live-release-check.mjs',import.meta.url),alias);
    const run=spawnSync(process.execPath,[alias],{encoding:'utf8'});
    assert.notEqual(run.status,0);assert.match(run.stderr,/missing --dir/);
  } finally {rmSync(root,{recursive:true,force:true});}
});

test('postack effective config drift retains new ownership for custody reconciliation',()=>transferFixture(async f=>{
  f.setConfig({afterUpEffective:{namespace:'changed-after-ack'}});
  await assert.rejects(f.up(),/effective CLI configuration changed/);
  const entries=readFileSync(join(f.dir,'codex.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert(ownsBox(entries,f.newBox));assert(!ownsBox(entries,f.oldBox));
  assert(f.getCalls().some(c=>c[0]==='up'));
  assert(!f.getCalls().some(c=>c[0]==='status'&&c[1]===f.newBox));
}));

async function resumeFixture(config, run) {
  return transferFixture(async f=>{
    writeFileSync(join(f.dir,'codex.jsonl'),JSON.stringify({action:'up',box:f.oldBox})+'\n');
    const expires=Date.now()-60000;
    f.setConfig({createdAt:new Date(expires-1800000).toISOString(),expiresAt:new Date(expires).toISOString(),...config});
    f.resume=()=>main(['lifecycle','--dir',f.dir,'--harness','codex','--box',f.oldBox,'--operation','resume']);
    f.log=()=>readFileSync(join(f.dir,'codex.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    await run(f);
  });
}
test('resume rejects missing malformed inconsistent or early successor windows before paid command',async()=>{
  const future=Date.now()+300000;
  for(const config of [
    {createdAt:undefined}, {expiresAt:undefined}, {createdAt:'not-a-date'}, {expiresAt:'2026-99-99T00:00:00.000Z'},
    {createdAt:new Date(Date.now()-3600000).toISOString()},
    {createdAt:new Date(Date.now()+60000).toISOString(),expiresAt:new Date(Date.now()+1860000).toISOString()},
    {createdAt:new Date(future-1800000).toISOString(),expiresAt:new Date(future).toISOString()},
    {state:'suspended',createdAt:new Date(future-1800000).toISOString(),expiresAt:new Date(future).toISOString()},
  ]) await resumeFixture(config,async f=>{
    await assert.rejects(f.resume(),/lifetime|expiry|timestamp/);assert(!f.getCalls().some(c=>c[0]==='resume'));
  });
});
test('expired valid short window permits successor and retains ownership',()=>resumeFixture({},async f=>{
  await f.resume();assert(ownsBox(f.log(),f.newBox));assert(f.log().some(e=>e.action==='resume'&&e.next===f.newBox));
}));
test('unexpected early successor remains acknowledged owned but cannot qualify',()=>{
  const expires=Date.now()+1200000;
  return resumeFixture({state:'suspended',createdAt:new Date(expires-1800000).toISOString(),expiresAt:new Date(expires).toISOString()},async f=>{
    await assert.rejects(f.resume(),/expiry/);assert(ownsBox(f.log(),f.newBox));assert(!f.log().some(e=>e.action==='resume'));
  });
});
test('same ID before cap qualifies native resume but same ID after cap cannot',async()=>{
  const expires=Date.now()+1200000;
  await resumeFixture({state:'suspended',createdAt:new Date(expires-1800000).toISOString(),expiresAt:new Date(expires).toISOString()},async f=>{
    f.setConfig({state:'suspended',createdAt:new Date(expires-1800000).toISOString(),expiresAt:new Date(expires).toISOString(),resumeAck:f.oldBox});
    await f.resume();assert(f.log().some(e=>e.action==='resume'&&e.beforeCap===true));
  });
  await resumeFixture({},async f=>{
    const expires=Date.now()-60000;f.setConfig({createdAt:new Date(expires-1800000).toISOString(),expiresAt:new Date(expires).toISOString(),resumeAck:f.oldBox});
    await assert.rejects(f.resume(),/before-cap|expiry/);assert(!f.log().some(e=>e.action==='resume'));
  });
});
test('frozen recipe TTL drift is rejected even with updated fingerprint',async()=>{
  for(const ttl of ['900','28800','"1800"','1800\nmaxLifetimeSeconds: 1800']) await transferFixture(async f=>{
    const path=join(f.dir,'manifest.json'),m=JSON.parse(readFileSync(path)),r=m.artifacts.recipe.path;
    writeFileSync(r,readFileSync(r,'utf8').replace('maxLifetimeSeconds: 1800','maxLifetimeSeconds: '+ttl));m.artifacts.recipe.sha256=digest(readFileSync(r));writeFileSync(path,JSON.stringify(m));
    await assert.rejects(f.up(),/1800/);assert(!f.getCalls().some(c=>c[0]==='up'));
  });
});
test('init rejects unsupported recipe TTL before invoking CLI',()=>transferFixture(async f=>{
  const m=JSON.parse(readFileSync(join(f.dir,'manifest.json'))),recipe=join(f.root,'bad-ttl.yaml');writeFileSync(recipe,readFileSync(m.artifacts.recipe.path,'utf8').replace('1800','28800'));
  const before=f.getCalls().length;
  await assert.rejects(main(['init','--dir',join(f.root,'bad-evidence'),'--candidate',m.candidate,'--cli',m.cli,'--package',m.artifacts.package.path,'--stack',m.artifacts.stack.path,'--recipe',recipe,'--dockerfile',m.artifacts.dockerfile.path,'--owner','operator','--budget-usd','1','--lane','short']),/1800/);
  assert.equal(f.getCalls().length,before);
}));

test('nonzero resumed CLI exit retains acknowledged successor ownership without acceptance',()=>resumeFixture({exit:17},async f=>{
  await assert.rejects(f.resume(),/outside command failed; retained attempt/);
  const entries=f.log();assert(ownsBox(entries,f.newBox));
  assert(entries.some(e=>e.action==='resume-ack'&&e.next===f.newBox));
  assert(!entries.some(e=>e.action==='resume'));
  assert(!f.getCalls().some(c=>c[0]==='status'&&c[1]===f.newBox));
}));

test('check rejects missing or expired native before-cap resume proof',()=>transferFixture(async f=>{
  const expires=Date.now()-60000;
  for(const resume of [
    {action:'resume',box:f.oldBox,next:f.oldBox},
    {action:'resume',box:f.oldBox,next:f.oldBox,beforeCap:true,at:new Date().toISOString(),before:{info:{state:'suspended',createdAt:new Date(expires-1800000).toISOString(),expiresAt:new Date(expires).toISOString()}}},
  ]) {
    const entries=[...['initial','continue','B','C'].map(phase=>({phase,box:f.oldBox})),{control:'nonzero-tool'},{control:'denied-credential'},resume];
    writeFileSync(join(f.dir,'claude.jsonl'),entries.map(JSON.stringify).join('\n')+'\n');
    await assert.rejects(main(['check','--dir',f.dir]),/missing claude native before-cap resume/);
  }
}));

import { createServer } from 'node:http';
async function securityFixture(run, mode='deterministic-hook', scenario) {
  const ttl=releaseController.scenarioProfile(scenario).ttl;
  const root=mkdtempSync(join(tmpdir(),'release-security-'));
  const box='11111111-1111-4111-8111-111111111111', candidate='a'.repeat(40), dir=join(root,'evidence');
  const artifact=join(root,'artifact'), cli=join(root,'cli'), state=join(root,'state'), calls=join(root,'calls');
  const script=join(root,'qualification-security.mjs'), hook=join(root,'qualification-security-hook.sh'), scopeFile=join(root,'scope.json'), recipe=join(root,'trial.yaml');
  writeFileSync(artifact,'frozen');writeFileSync(script,'reviewed script');writeFileSync(hook,'reviewed hook');
  const scope={nonce:'c'.repeat(64),uid:1000,gid:1000,sourceSha:candidate,scriptSha:digest(readFileSync(script)),brokerOrigin:'https://broker.example'};
  writeFileSync(scopeFile,JSON.stringify(scope));
  const env={QUAL_SECURITY_BOX:'${DEVBOX_ID}',...Object.fromEntries(Object.entries(scope).map(([k,v])=>[{nonce:'QUAL_SECURITY_NONCE',uid:'QUAL_SECURITY_UID',gid:'QUAL_SECURITY_GID',sourceSha:'QUAL_SECURITY_SOURCE_SHA',scriptSha:'QUAL_SECURITY_SCRIPT_SHA',brokerOrigin:'QUAL_SECURITY_BROKER_ORIGIN'}[k],String(v)]))};
  const canonical=v=>v&&typeof v==='object'?Array.isArray(v)?v.map(canonical):Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
  writeFileSync(recipe,mode==='deterministic-hook'?JSON.stringify(canonical({name:'trial',repos:[{repo:'fellowship-dev/pylot-devboxes',ref:candidate}],hooks:{setup:'.selftest-no-setup',start:'scripts/qualification-security-hook.sh'},ports:[3000],env,maxLifetimeSeconds:ttl}))+'\n':`repos:\n  - repo: fellowship-dev/pylot-devboxes\n    ref: ${candidate}\nmaxLifetimeSeconds: ${ttl}\n`);
  const now=Date.now();writeFileSync(state,JSON.stringify({createdAt:new Date(now-1000).toISOString(),expiresAt:new Date(now+ttl*1000-1000).toISOString(),busy:false,turns:0,recipesDir:root}));
  writeFileSync(cli,`#!/usr/bin/env node
const fs=require('node:fs'),a=process.argv.slice(3),c=JSON.parse(fs.readFileSync(${JSON.stringify(state)}));const previousCalls=fs.existsSync(${JSON.stringify(calls)})?fs.readFileSync(${JSON.stringify(calls)},'utf8').split('\\n').filter(Boolean).map(JSON.parse):[];const secondStatus=a[0]==='status'&&previousCalls.some(x=>x[0]==='status');fs.appendFileSync(${JSON.stringify(calls)},JSON.stringify(a)+'\\n');if(a[0]==='config')console.log(c.configDrift?${JSON.stringify(configOutput({namespace:'changed'}))}:${JSON.stringify(configOutput())}.replace('recipesDir  -  default','recipesDir  '+(c.recipesDir||'-')+'  default'));else if(a[0]==='status')console.log(JSON.stringify({providerName:'lambda-microvm',provider:{devboxId:a[1],providerId:c.providerId||'vm-A',recipe:'trial',harness:c.harness||'claude',harnessAccess:'direct',state:c.nativeState||'ready',createdAt:c.createdAt,expiresAt:c.expiresAt,restoreFrom:c.restoreFrom},runtime:{devboxId:a[1],harness:c.harness||'claude',sessionId:c.sessionId,phase:secondStatus?(c.afterPhase||'ready'):'ready',busy:c.busy,turns:c.turns}}));else if(a[0]==='up'){const r=JSON.parse(fs.readFileSync(a[1]));console.log(c.next);const now=Date.now();fs.writeFileSync(${JSON.stringify(state)},JSON.stringify({...c,nativeState:'ready',createdAt:new Date(now-1000).toISOString(),expiresAt:new Date(now-1000+r.maxLifetimeSeconds*1000).toISOString()}));}else if(a[0]==='resume'){console.log(c.next||a[1]);fs.writeFileSync(${JSON.stringify(state)},JSON.stringify({...c,nativeState:'ready',providerId:c.afterProviderId||c.providerId,createdAt:c.afterCreatedAt||c.createdAt,expiresAt:c.afterExpiresAt||c.expiresAt}));}else if(a[0]==='turns')console.log(JSON.stringify(c.turns? [{id:'old-turn'}]:[]));else if(a[0]==='turn'){console.log(JSON.stringify(c.turn));if(c.driftAfterTurn)fs.writeFileSync(${JSON.stringify(state)},JSON.stringify({...c,configDrift:true}));}else if(a[0]==='usage')console.log('{}');else if(a[0]==='persist'){fs.writeFileSync(${JSON.stringify(state)},JSON.stringify({...c,persistEffects:(c.persistEffects||0)+1}));console.log(JSON.stringify(c.persistResult));}else process.exitCode=99;`,{mode:0o755});
  const init=['init','--dir',dir,'--candidate',candidate,'--cli',cli,'--package',artifact,'--stack',artifact,'--dockerfile',artifact,'--recipe',recipe,'--owner','operator','--budget-usd','1','--lane','short',...(scenario?['--scenario',scenario]:[]),...(mode==='deterministic-hook'?['--procedure-mode',mode,'--security-scope',scopeFile,'--security-script',script,'--security-hook',hook]:[])];
  let receipt={...scope,box,proxyOrigin:'http://127.0.0.1:9876',version:1,environment:'agent-hook-base',pid:123,euid:1000,egid:1000,startedAt:new Date(now).toISOString(),routes:{}};
  const urls={harness:scope.brokerOrigin+'/v1/credentials/harness',localHarness:'http://127.0.0.1:9876/broker/v1/credentials/harness',git:'http://127.0.0.1:9876/git-credential',unrelatedSecret:'http://127.0.0.1:9876/s/UNCLAIMED_RELEASE_SECRET'};
  Object.entries(urls).forEach(([k,url],i)=>receipt.routes[k]={url,status:i?404:401});
  let responseStatus=200;
  const server=createServer((req,res)=>{res.writeHead(responseStatus,{'content-type':'application/json',connection:'close'});res.end(JSON.stringify(receipt));});
  await new Promise(r=>server.listen(0,'127.0.0.1',r));
  const capture=()=>main(['security','--dir',dir,'--harness','claude','--box',box,'--forward-url',`http://127.0.0.1:${server.address().port}`]);
  try {await main(init);writeFileSync(join(dir,'claude.jsonl'),JSON.stringify({action:'up',box})+'\n');await run({root,dir,scope,scopeFile,script,hook,recipe,box,init,receipt,capture,state,calls,setStatus:s=>responseStatus=s});}
  finally {server.closeAllConnections();await new Promise(r=>server.close(r));rmSync(root,{recursive:true,force:true});}
}
test('explicit deterministic procedure freezes scope and captures outside before native work',()=>securityFixture(async f=>{
  await f.capture();const entries=readFileSync(join(f.dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(entries[1].action,'security-proof');assert.equal(entries[1].providerId,'vm-A');assert.equal(entries[1].receiptSha256,digest(readFileSync(join(f.dir,entries[1].receiptFile))));assert(entries[1].manifestSha256);await assert.rejects(f.capture(),/already/);
}));
test('security receipt rejects unexpected status, body scope and stale/non-loopback proxy',async()=>{
  for(const kind of ['200','redirect','body','nonce','box','stale','proxy'])await securityFixture(async f=>{
    if(kind==='200')f.receipt.routes.harness.status=200;if(kind==='redirect')f.setStatus(302);if(kind==='body')f.receipt.verdict='PASS';if(kind==='nonce')f.receipt.nonce='d'.repeat(64);if(kind==='box')f.receipt.box='22222222-2222-4222-8222-222222222222';if(kind==='stale')f.receipt.startedAt='2000-01-01T00:00:00.000Z';if(kind==='proxy')f.receipt.proxyOrigin='http://example.com:99';await assert.rejects(f.capture());
  });
});
test('security capture refuses any model history, busy VM, unowned box and changed freezes',async()=>{
  for(const kind of ['turns','busy','log','unowned','scope','script','hook'])await securityFixture(async f=>{
    if(['turns','busy'].includes(kind)){const s=JSON.parse(readFileSync(f.state));s[kind]=kind==='turns'?1:true;writeFileSync(f.state,JSON.stringify(s));}if(kind==='log')appendFileSync(join(f.dir,'claude.jsonl'),JSON.stringify({phase:'initial',box:f.box})+'\n');if(kind==='unowned')writeFileSync(join(f.dir,'claude.jsonl'),JSON.stringify({phase:'initial',box:f.box})+'\n');if(['scope','script','hook'].includes(kind))writeFileSync(kind==='scope'?f.scopeFile:f[kind],'changed');await assert.rejects(f.capture());
  });
});
test('native procedure cannot accept security proof or waive original denied credential control',()=>securityFixture(async f=>{
  await assert.rejects(f.capture(),/deterministic/);
  writeFileSync(join(f.dir,'claude.jsonl'),[{action:'up',box:f.box},...['initial','continue','B','C'].map(phase=>({phase,box:f.box})),{control:'nonzero-tool'},{action:'security-proof'}].map(JSON.stringify).join('\n')+'\n');await assert.rejects(main(['check','--dir',f.dir]),/denied-credential/);
},'native-tool'));
test('deterministic init rejects absent/mismatched scope, noncanonical recipe and source hashes',async()=>{
  for(const kind of ['missing','source','script','env','hook','ttl','canonical'])await securityFixture(async f=>{
    const s=JSON.parse(readFileSync(f.scopeFile)),r=JSON.parse(readFileSync(f.recipe));
    if(kind==='missing')delete s.nonce;if(kind==='source')s.sourceSha='b'.repeat(40);if(kind==='script')s.scriptSha='b'.repeat(64);
    if(kind==='env')r.env.QUAL_SECURITY_NONCE='b'.repeat(64);if(kind==='hook')r.hooks.start='other.sh';if(kind==='ttl')r.maxLifetimeSeconds=60;
    writeFileSync(f.scopeFile,JSON.stringify(s));writeFileSync(f.recipe,JSON.stringify(r)+(kind==='canonical'?'':'\n'));
    const init=[...f.init];init[init.indexOf('--dir')+1]=join(f.root,'rejected-init');await assert.rejects(main(init));
  });
});
test('frozen deterministic manifest cannot upgrade historical evidence or admit model before proof',()=>securityFixture(async f=>{
  await assert.rejects(main(['turn','--dir',f.dir,'--harness','claude','--box',f.box,'--phase','initial']),/security proof/);
  const m=JSON.parse(readFileSync(join(f.dir,'manifest.json')));m.owner='changed';writeFileSync(join(f.dir,'manifest.json'),JSON.stringify(m));await assert.rejects(f.capture(),/manifest changed/);
}));
test('deterministic check still requires native nonzero control and rejects late proof',()=>securityFixture(async f=>{
  await f.capture();const file=join(f.dir,'claude.jsonl');let entries=readFileSync(file,'utf8').trim().split('\n').map(JSON.parse);
  entries.push(...['initial','continue','B','C'].map(phase=>({phase,box:f.box})));writeFileSync(file,entries.map(JSON.stringify).join('\n')+'\n');await assert.rejects(main(['check','--dir',f.dir]),/nonzero-tool/);
  entries.push({control:'nonzero-tool'});const proof=entries.splice(1,1)[0];entries.push(proof);writeFileSync(file,entries.map(JSON.stringify).join('\n')+'\n');await assert.rejects(main(['check','--dir',f.dir]),/precede/);
}));
test('deterministic cross-trial transfer cannot reuse predecessor auth/security proof',()=>securityFixture(async f=>{
  await assert.rejects(main(['setup','--dir',f.dir,'--operation','up','--harness','codex','--restore-from',f.box,'--previous-dir',join(f.root,'previous')]),/cross-trial transfer is unsupported/);
  assert(!readFileSync(f.calls,'utf8').split('\n').some(line=>line&&JSON.parse(line)[0]==='up'));
}));

test('security capture rejects failed runtime on second native status without recording proof',()=>securityFixture(async f=>{
  const state=JSON.parse(readFileSync(f.state));state.afterPhase='failed';writeFileSync(f.state,JSON.stringify(state));
  await assert.rejects(f.capture(),/native state changed/);
  const entries=readFileSync(join(f.dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert(!entries.some(e=>e.action==='security-proof'));
  assert(!readFileSync(f.calls,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(a=>a[0]==='prompt'));
}));

test('security capture crossing actual cap cannot record proof while provider still reports ready',()=>securityFixture(async f=>{
  const actualNow=Date.now, now=actualNow(), expiry=Date.parse(JSON.parse(readFileSync(f.state)).expiresAt);let reads=0;
  Date.now=()=>++reads===1?now:expiry;
  try {await assert.rejects(f.capture(),/expired|lifetime/);} finally {Date.now=actualNow;}
  assert(!readFileSync(join(f.dir,'claude.jsonl'),'utf8').split('\n').filter(Boolean).map(JSON.parse).some(e=>e.action==='security-proof'));
  assert(!readFileSync(f.calls,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(a=>a[0]==='prompt'));
}));
test('security proof replay rejects exact expiry, noncanonical time and changed incarnation lifetime',async()=>{
  for(const kind of ['expiry','invalid','noncanonical','lifetime']) await securityFixture(async f=>{
    await f.capture();const file=join(f.dir,'claude.jsonl'), entries=readFileSync(file,'utf8').trim().split('\n').map(JSON.parse), proof=entries.find(e=>e.action==='security-proof');
    if(kind==='expiry')proof.at=proof.status.info.expiresAt;
    if(kind==='invalid')proof.at='not-a-time';
    if(kind==='noncanonical')proof.at=proof.at.replace('Z','+00:00');
    if(kind==='lifetime'){proof.after.info.createdAt=new Date(Date.parse(proof.after.info.createdAt)+1000).toISOString();proof.after.info.expiresAt=new Date(Date.parse(proof.after.info.expiresAt)+1000).toISOString();}
    writeFileSync(file,entries.map(JSON.stringify).join('\n')+'\n');
    await assert.rejects(main(['turn','--dir',f.dir,'--harness','claude','--box',f.box,'--phase','initial']),/proof time|expired|lifetime/);
    assert(!readFileSync(f.calls,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(a=>a[0]==='prompt'));
  });
});

import * as releaseController from './live-release-check.mjs';
const reconciliationFixture=()=>{
  const box='11111111-1111-4111-8111-111111111111',turnId='22222222-2222-4222-8222-222222222222',failedId='33333333-3333-4333-8333-333333333333',prompt='frozen exact phase prompt',cli='/reviewed/new-cli';
  const turn={...fixture(),id:turnId,prompt};
  const status={providerName:'lambda-microvm',provider:{devboxId:box,providerId:'vm-original',state:'ready',harness:'claude',harnessAccess:'direct',createdAt:'2026-10-13T00:00:00.000Z',expiresAt:'2026-10-13T00:30:00.000Z'}};
  const captures=[{id:'status',binary:cli,args:['devbox','status',box,'--json'],exit:0,stdout:JSON.stringify(status)},{id:'turn',binary:cli,args:['devbox','turn',box,turnId,'--json'],exit:0,stdout:JSON.stringify(turn)},{id:failedId,binary:cli,args:['devbox','persist',box,'--json'],exit:1,stdout:'',stderr:'PYLOT_PRE_MUTATION_READ_FAILURE {"operation":"persist","stage":"resolve-devbox","code":"transient-read-exhausted"}\n'}];
  return {box,turnId,failedId,prompt,captures,manifest:{cli,cliSha256:'a'.repeat(64),candidate:'b'.repeat(40)},info:{...status,info:status.provider,runtime:{devboxId:box,harness:'claude',phase:'ready',busy:false}},prior:[{action:'up',box}],session:'native-session',command};
};
test('reconcile binding admits only exact proven unsent checkpoint for original native turn/incarnation',()=>{
  const f=reconciliationFixture(), binding=releaseController.reconciliationBinding(f);
  assert.equal(binding.failedAttempt,f.failedId);assert.equal(binding.turn.id,f.turnId);assert.equal(binding.cliSha256,f.manifest.cliSha256);
});
test('reconcile refuses legacy stderr, unknown mutation ACK, changed turn/session/provider and replay',()=>{
  for(const kind of ['legacy','stdout','operation','turn','prompt','session','provider','busy','terminated','replay','down']){
    const f=reconciliationFixture(),failed=f.captures.at(-1);
    if(kind==='legacy')failed.stderr='lambda-microvm list failed Throttling';if(kind==='stdout')failed.stdout='unknown ACK';if(kind==='operation')failed.args[1]='up';if(kind==='turn')f.turnId='44444444-4444-4444-8444-444444444444';if(kind==='prompt')f.prompt='changed';if(kind==='session')f.session='other';if(kind==='provider')f.info.info={...f.info.info,providerId:'other-vm'};if(kind==='busy')f.info.runtime.busy=true;if(kind==='terminated')f.info.info={...f.info.info,state:'terminated'};if(kind==='replay')f.prior.push({action:'reconcile-attempt',box:f.box,turnId:f.turnId});if(kind==='down')f.prior.push({action:'down',box:f.box});
    assert.throws(()=>releaseController.reconciliationBinding(f),/reconcil|checkpoint|turn|native|conversation|provider|ready|idle|prompt/);
  }
});

async function reconciliationIntegration(f,success=false,drift=false) {
  const m=JSON.parse(readFileSync(join(f.dir,'manifest.json'))), turnId='22222222-2222-4222-8222-222222222222',failedId='33333333-3333-4333-8333-333333333333';
  const fixturePath=`.release-fixture-${m.nonce.slice(0,16)}-claude`;
  const prompt=`Continue the same native conversation. Write ${fixturePath}/continuation.txt containing the lowercase SHA256 hex of the conversation-only code I gave you earlier, followed by newline. Do not ask me to repeat it or read transcripts/auth. Commit only continuation.txt; preserve inherited pending files. The runtime pushes the run-owned checkpoint. Execute ${command} as one native tool; stop on failure.`;
  const turn={...fixture(),id:turnId,prompt}, state=JSON.parse(readFileSync(f.state));state.turn=turn;state.driftAfterTurn=drift;state.persistResult={ok:success,sessionArchived:success};writeFileSync(f.state,JSON.stringify(state));
  const originalStatus={providerName:'lambda-microvm',provider:{devboxId:f.box,providerId:'vm-A',state:'ready',harness:'claude',harnessAccess:'direct',createdAt:state.createdAt,expiresAt:state.expiresAt}};
  const captures=[{id:'55555555-5555-4555-8555-555555555555',binary:m.cli,args:['devbox','status',f.box,'--json'],exit:0,stdout:JSON.stringify(originalStatus)},{id:'66666666-6666-4666-8666-666666666666',binary:m.cli,args:['devbox','turn',f.box,turnId,'--json'],exit:0,stdout:JSON.stringify(turn)},{id:failedId,binary:m.cli,args:['devbox','persist',f.box,'--json'],exit:1,stdout:'',stderr:'PYLOT_PRE_MUTATION_READ_FAILURE {"operation":"persist","stage":"resolve-devbox","code":"transient-read-exhausted"}\n'}];
  for(const c of captures){writeFileSync(join(f.dir,`attempt-${c.id}.json`),JSON.stringify(c));appendFileSync(join(f.dir,'attempts.jsonl'),JSON.stringify({id:c.id})+'\n');}
  appendFileSync(join(f.dir,'claude.jsonl'),JSON.stringify({phase:'initial',box:f.box,session:'native-session'})+'\n');
  const original=readFileSync(join(f.dir,`attempt-${failedId}.json`));
  const reconcile=()=>main(['reconcile-turn','--dir',f.dir,'--harness','claude','--box',f.box,'--phase','continue','--turn-id',turnId,'--failed-attempt',failedId]);
  const oldPath=process.env.PATH;
  if(success) {
    const bin=join(f.root,'mock-bin');mkdirSync(bin);
    const files={'answer.txt':digest(m.nonce)+'\n','inherited-tracked.txt':digest(m.nonce+':tracked')+'\n','inherited-untracked.txt':digest(m.nonce+':untracked')+'\n','continuation.txt':digest(m.memory)+'\n'};
    writeFileSync(join(bin,'git'),`#!/usr/bin/env node
const a=process.argv.slice(2);if(a.includes('show')){const file=a.at(-1).split('/').at(-1);process.stdout.write(${JSON.stringify(files)}[file]);}else if(a.includes('rev-parse'))console.log(a.at(-1)==='FETCH_HEAD'?${JSON.stringify(m.candidate)}:'mock-tree');`,{mode:0o755});
    process.env.PATH=bin+':'+oldPath;
  }
  try {
    if(success)await reconcile();else await assert.rejects(reconcile(),drift?/effective CLI configuration changed/:/checkpoint\/session persistence failed/);
    if(drift){const current=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...current,configDrift:false,driftAfterTurn:false}));}
    await assert.rejects(reconcile(),success?/phase already accepted/:/already attempted/);
    if(!success)await assert.rejects(main(['turn','--dir',f.dir,'--harness','claude','--box',f.box,'--phase','continue','--turn-id',turnId]),/reconciliation already consumed/);
  } finally {process.env.PATH=oldPath;}

  const calls=readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse);assert.equal(calls.filter(a=>a[0]==='persist').length,drift?0:1);assert(!calls.some(a=>['prompt','up','resume','down'].includes(a[0])));
  assert.equal(JSON.parse(readFileSync(f.state)).persistEffects||0,drift?0:1);assert.deepEqual(readFileSync(join(f.dir,`attempt-${failedId}.json`)),original);
  const entries=readFileSync(join(f.dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(entries.filter(e=>e.action==='reconcile-attempt').length,1);assert.equal(entries.some(e=>e.phase==='continue'),success);if(success){const accepted=entries.find(e=>e.phase==='continue');assert.equal(accepted.reconciliation.failedAttempt,failedId);assert.equal(accepted.reconciliation.failedAttemptSha256,digest(original));assert.equal(accepted.session,'native-session');assert.equal(accepted.reconciliation.originalFailureRetained,true);}
}
test('reconcile dispatch is consumed before unknown checkpoint failure; no duplicate model/create/persist',()=>securityFixture(f=>reconciliationIntegration(f),'native-tool'));
test('reconcile accepts separate checkpoint/Git supplement without repeating native turn or modifying failure',()=>securityFixture(f=>reconciliationIntegration(f,true),'native-tool'));

test('ordinary turn recovery cannot bypass consumed reconciliation after config failure before persist',()=>securityFixture(f=>reconciliationIntegration(f,false,true),'native-tool'));


test('frozen profiles require exact TTL and real compact test proof; full suite remains native continuation',()=>{
  for(const scenario of ['native-resume-900','expiry-restore-300']) {
    const profile=releaseController.scenarioProfile(scenario),now=Date.now();
    const lifetime=ttl=>({createdAt:new Date(now-1000).toISOString(),expiresAt:new Date(now-1000+ttl*1000).toISOString()});
    assert.equal(releaseController.shortLifetime(lifetime(profile.ttl),now,scenario).expired,false);
    for(const ttl of [300,900,1800].filter(v=>v!==profile.ttl)) assert.throws(()=>releaseController.shortLifetime(lifetime(ttl),now,scenario),/exactly/);
    const compact=releaseController.phaseCommand(scenario,'initial'),t=fixture();t.events[1].input.command=compact;t.events[2].output='TAP version 13\n1..2\n# tests 2\n# pass 2\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0';
    verifyTurn(t,{command:compact});t.events[2].output='PASS';assert.throws(()=>verifyTurn(t,{command:compact}),/TAP/);
  }
  assert.equal(releaseController.phaseCommand('native-resume-900','continue'),command);
  assert.equal(releaseController.phaseCommand('expiry-restore-300','B'),'node --test --test-reporter=tap scripts/qualification-security-unit.test.mjs');
  assert.throws(()=>releaseController.phaseCommand('native-resume-900','B'),/unavailable/);
  assert.throws(()=>releaseController.scenarioProfile('arbitrary-300'),/unknown/);
});
test('native resume proof rejects UUID reuse with new provider, wrong lifetime and 600-second boundary',()=>{
  const createdAt='2026-10-13T00:00:00.000Z',expiresAt='2026-10-13T00:15:00.000Z';
  const good={action:'resume',box:'A',next:'A',beforeCap:true,at:'2026-10-13T00:04:59.000Z',before:{info:{state:'suspended',providerId:'native',createdAt,expiresAt}},after:{info:{state:'ready',providerId:'native',createdAt,expiresAt}}};
  assert(releaseController.beforeCapResume(good,'native-resume-900'));
  for(const mutate of [e=>e.next='B',e=>e.after.info.providerId='new',e=>e.after.info.createdAt=expiresAt,e=>e.after.info.expiresAt=createdAt,e=>e.at='2026-10-13T00:05:00.000Z',e=>e.at=expiresAt,e=>e.before.info.expiresAt='2026-10-13T00:30:00.000Z']) {
    const e=structuredClone(good);mutate(e);assert.equal(releaseController.beforeCapResume(e,'native-resume-900'),false);
  }
});
test('split profiles capture security with exact lifetime and reject changed freeze before model',async()=>{
  for(const scenario of ['native-resume-900','expiry-restore-300'])await securityFixture(async f=>{
    await f.capture();const m=JSON.parse(readFileSync(join(f.dir,'manifest.json')));assert.equal(m.scenario,scenario);
    writeFileSync(f.script,'stale script');await assert.rejects(main(['turn','--dir',f.dir,'--harness','claude','--box',f.box,'--phase','initial']),/changed/);
    assert(!readFileSync(f.calls,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(a=>a[0]==='prompt'));
  },'deterministic-hook',scenario);
});
test('expiry profile refuses early resume in ready or suspended state before any mutation',async()=>{
  for(const nativeState of ['ready','suspended'])await securityFixture(async f=>{
    const state=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...state,nativeState}));
    await assert.rejects(main(['lifecycle','--dir',f.dir,'--harness','claude','--box',f.box,'--operation','resume']),/actual short expiry not reached/);
    assert(!readFileSync(f.calls,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(a=>['resume','persist'].includes(a[0])));
  },'deterministic-hook','expiry-restore-300');
});
test('native profile requires seed and rejects late resume before dispatch',async()=>{
  for(const kind of ['no-seed','late'])await securityFixture(async f=>{
    if(kind==='late') {
      appendFileSync(join(f.dir,'claude.jsonl'),JSON.stringify({phase:'initial',box:f.box})+'\n');
      const state=JSON.parse(readFileSync(f.state)),now=Date.now();writeFileSync(f.state,JSON.stringify({...state,nativeState:'suspended',createdAt:new Date(now-301000).toISOString(),expiresAt:new Date(now+599000).toISOString()}));
    }
    await assert.rejects(main(['lifecycle','--dir',f.dir,'--harness','claude','--box',f.box,'--operation','resume']),/initial model|600 seconds/);
    assert(!readFileSync(f.calls,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(a=>['resume','persist'].includes(a[0])));
  },'deterministic-hook','native-resume-900');
});
test('native HTTP/PID survival binds original receipt; restarted PID or provider cannot qualify',async()=>{
  for(const kind of ['good','pid','provider'])await securityFixture(async f=>{
    await f.capture();appendFileSync(join(f.dir,'claude.jsonl'),JSON.stringify({phase:'initial',box:f.box})+'\n');
    const state=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...state,nativeState:'suspended'}));
    await main(['lifecycle','--dir',f.dir,'--harness','claude','--box',f.box,'--operation','resume']);
    if(kind==='pid')f.receipt.pid++;
    if(kind==='provider')writeFileSync(f.state,JSON.stringify({...state,providerId:'replacement'}));
    const security=JSON.parse(readFileSync(join(f.dir,'claude.jsonl'),'utf8').trim().split('\n')[1]);
    const run=()=>main(['resume-http','--dir',f.dir,'--harness','claude','--box',f.box,'--forward-url',security.forwardOrigin]);
    if(kind==='good')await run();else await assert.rejects(run(),/incarnation|receipt changed/);
    const entries=readFileSync(join(f.dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert.equal(entries.some(e=>e.action==='resume-http-proof'),kind==='good');
  },'deterministic-hook','native-resume-900');
});

test('compact command accepts actual dependency-free runner and rejects failed/skipped/ambiguous TAP',()=>{
  const compact=releaseController.phaseCommand('expiry-restore-300','B');
  const output=execFileSync(process.execPath,['--test','--test-reporter=tap','scripts/qualification-security-unit.test.mjs'],{encoding:'utf8',env:{...process.env,NODE_TEST_CONTEXT:undefined}});
  const t=fixture();t.events[1].input.command=compact;t.events[2].output=output;verifyTurn(t,{command:compact});
  for(const broken of [output.replace('# fail 0','# fail 1'),output.replace('# skipped 0','# skipped 1'),output+'\n# tests 2',output.replace(/^# pass .*$/m,''),output.replace(/^1\.\..*$/m,''),'Test Files 1 passed\nTests 1 passed']) {
    t.events[2].output=broken;assert.throws(()=>verifyTurn(t,{command:compact}),/TAP/);
  }
  t.events[2].output=output;t.events[1].input.command='echo '+compact;assert.throws(()=>verifyTurn(t,{command:compact}),/not executed/);
});

test('split live TTL and frozen scenario drift reject before model dispatch',async()=>{
  for(const kind of ['ttl','scenario'])await securityFixture(async f=>{
    await f.capture();
    if(kind==='ttl') {const state=JSON.parse(readFileSync(f.state));state.expiresAt=new Date(Date.parse(state.createdAt)+900000).toISOString();writeFileSync(f.state,JSON.stringify(state));}
    else {const path=join(f.dir,'manifest.json'),m=JSON.parse(readFileSync(path));m.scenario='native-resume-900';writeFileSync(path,JSON.stringify(m));}
    await assert.rejects(main(['turn','--dir',f.dir,'--harness','claude','--box',f.box,'--phase','initial']),/exactly|manifest changed/);
    assert(!readFileSync(f.calls,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(a=>a[0]==='prompt'));
  },'deterministic-hook','expiry-restore-300');
});
test('native same UUID changed returned lifetime retains acknowledgement but never acceptance',()=>securityFixture(async f=>{
  await f.capture();appendFileSync(join(f.dir,'claude.jsonl'),JSON.stringify({phase:'initial',box:f.box})+'\n');
  const state=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...state,nativeState:'suspended',afterExpiresAt:new Date(Date.parse(state.expiresAt)+1000).toISOString()}));
  await assert.rejects(main(['lifecycle','--dir',f.dir,'--harness','claude','--box',f.box,'--operation','resume']),/incarnation/);
  const entries=readFileSync(join(f.dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert(entries.some(e=>e.action==='resume-ack'));assert(!entries.some(e=>e.action==='resume'));
},'deterministic-hook','native-resume-900'));
test('expired split successor wrong TTL or lineage retains custody without acceptance',async()=>{
  for(const kind of ['ttl','lineage'])await securityFixture(async f=>{
    const state=JSON.parse(readFileSync(f.state)),now=Date.now(),next='22222222-2222-4222-8222-222222222222';
    writeFileSync(f.state,JSON.stringify({...state,nativeState:'terminated',next,createdAt:new Date(now-301000).toISOString(),expiresAt:new Date(now-1000).toISOString(),afterCreatedAt:new Date(now).toISOString(),afterExpiresAt:new Date(now+(kind==='ttl'?900000:300000)).toISOString(),restoreFrom:kind==='lineage'?'wrong':f.box}));
    await assert.rejects(main(['lifecycle','--dir',f.dir,'--harness','claude','--box',f.box,'--operation','resume']),/exactly|lineage/);
    const entries=readFileSync(join(f.dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
    assert(ownsBox(entries,next));assert(!entries.some(e=>e.action==='resume'));
  },'deterministic-hook','expiry-restore-300');
});

async function splitTransfer(f,kind='good') {
  const relocation=kind.startsWith('relocate')||kind==='selected-build', successful=kind==='good'||kind==='relocate'||kind==='selected-build';
  await f.capture();
  const old=JSON.parse(readFileSync(join(f.dir,'manifest.json'))),log=join(f.dir,'claude.jsonl');
  appendFileSync(log,JSON.stringify({phase:'initial',box:f.box})+'\n');
  let state=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...state,nativeState:'suspended'}));
  await main(['lifecycle','--dir',f.dir,'--harness','claude','--box',f.box,'--operation','resume']);
  const security=JSON.parse(readFileSync(log,'utf8').trim().split('\n')[1]);
  await main(['resume-http','--dir',f.dir,'--harness','claude','--box',f.box,'--forward-url',security.forwardOrigin]);
  const checkpoint='e'.repeat(40),newBox='22222222-2222-4222-8222-222222222222';
  for(const e of [{phase:'continue',box:f.box,session:'inherited-session',git:{sha:checkpoint,tree:'tree'},checkpoint:{ok:true,sessionArchived:true}},{control:'nonzero-tool',box:f.box},{action:'down',box:f.box,after:{info:{state:'terminated'}}}])appendFileSync(log,JSON.stringify(e)+'\n');
  const nextRecipes=join(f.root,'next-recipes');if(relocation)mkdirSync(nextRecipes);
  const dir=join(f.root,'expiry'),scopeFile=join(f.root,'transfer-scope.json'),recipeFile=relocation?join(nextRecipes,'trial.yaml'):join(f.root,'transfer-recipe.json');
  const scope={...f.scope,nonce:'d'.repeat(64),predecessor:f.box,checkpoint};
  if(kind==='checkpoint')scope.checkpoint='f'.repeat(40);
  const recipe=JSON.parse(readFileSync(f.recipe));recipe.maxLifetimeSeconds=300;recipe.name=relocation?'trial':'expiry';
  recipe.env.QUAL_SECURITY_NONCE=scope.nonce;recipe.env.QUAL_SECURITY_PREDECESSOR=scope.predecessor;recipe.env.QUAL_SECURITY_CHECKPOINT=scope.checkpoint;
  if(kind==='recipe')recipe.extra='unreviewed';
  const canonical=v=>v&&typeof v==='object'?Array.isArray(v)?v.map(canonical):Object.fromEntries(Object.keys(v).sort().map(k=>[k,canonical(v[k])])):v;
  writeFileSync(scopeFile,JSON.stringify(scope));writeFileSync(recipeFile,JSON.stringify(canonical(recipe))+'\n');
  const init=[...f.init];for(const [key,value]of Object.entries({dir,scenario:'expiry-restore-300',recipe:recipeFile,'security-scope':scopeFile}))init[init.indexOf('--'+key)+1]=value;
  if(relocation){state=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...state,recipesDir:nextRecipes}));}
  if(kind==='selected-build') init.push('--build','trial@3.0');
  await main(init);
  if(kind==='relocate-wrong-alias') {const path=join(dir,'manifest.json'),m=JSON.parse(readFileSync(path));m.effectiveConfig.recipesDir=join(nextRecipes,'missing');const drift=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...drift,recipesDir:m.effectiveConfig.recipesDir}));writeFileSync(path,JSON.stringify(m));writeFileSync(join(dir,'manifest.sha256'),JSON.stringify(digest(readFileSync(path)))+'\n');}
  state=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...state,nativeState:kind==='live'?'suspended':'terminated',next:newBox,restoreFrom:f.box}));
  const bin=join(f.root,'git-bin');mkdirSync(bin);
  const files={'answer.txt':digest(old.nonce)+'\n','inherited-tracked.txt':digest(old.nonce+':tracked')+'\n','inherited-untracked.txt':digest(old.nonce+':untracked')+'\n','continuation.txt':digest(old.memory)+'\n'};
  writeFileSync(join(bin,'git'),`#!/usr/bin/env node
const a=process.argv.slice(2);if(a.includes('show'))process.stdout.write(${JSON.stringify(files)}[a.at(-1).split('/').at(-1)]);else if(a.includes('rev-parse'))console.log(a.at(-1)==='FETCH_HEAD'?${JSON.stringify(kind==='remote'?'f'.repeat(40):checkpoint)}:'tree');`,{mode:0o755});
  const oldPath=process.env.PATH;process.env.PATH=bin+':'+oldPath;
  try {
    const up=()=>main(['setup','--dir',dir,'--harness','claude','--operation','up','--restore-from',f.box,'--previous-dir',f.dir]);
    if(successful) {
      await up();const entries=readFileSync(join(dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
      if(kind==='selected-build') {const up=readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse).find(a=>a[0]==='up');assert.deepEqual(up,['up',recipeFile,'--harness','claude','--direct','--build','trial@3.0','--restore-from',f.box,'--wait']);}
      assert.equal(entries[0].predecessor.session,'inherited-session');assert.equal(entries[0].predecessor.checkpoint.sha,checkpoint);
      assert.equal(entries[0].predecessor.manifestSha256,digest(readFileSync(join(f.dir,'manifest.json'))));
      Object.assign(f.receipt,scope,{box:newBox,startedAt:new Date().toISOString()});
      await main(['security','--dir',dir,'--harness','claude','--box',newBox,'--forward-url',security.forwardOrigin]);
    } else {
      await assert.rejects(up(),/predecessor|configuration|checkpoint/);
      assert(!readFileSync(f.calls,'utf8').split('\n').filter(Boolean).map(JSON.parse).some(a=>a[0]==='up'));
    }
  } finally {process.env.PATH=oldPath;}
}
test('split transfer binds exact accepted terminal checkpoint and fresh before-model security',()=>securityFixture(f=>splitTransfer(f),'deterministic-hook','native-resume-900'));
test('split transfer rejects remote checkpoint drift, wrong frozen checkpoint, recipe drift and live predecessor before create',async()=>{
  for(const kind of ['remote','checkpoint','recipe','live']) await securityFixture(f=>splitTransfer(f,kind),'deterministic-hook','native-resume-900');
});

test('split scoped check requires the selected harness and preserves legacy both-harness default',async()=>{
 await securityFixture(async f=>{
  await f.capture();for(const e of [...['initial','continue','B','C'].map(phase=>({phase,box:f.box})),{control:'nonzero-tool',box:f.box},{action:'down',box:f.box,after:{info:{state:'terminated'}}}])appendFileSync(join(f.dir,'claude.jsonl'),JSON.stringify(e)+'\n');
  const state=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...state,nativeState:'terminated'}));
  await main(['check','--dir',f.dir,'--harness','claude']);
  await assert.rejects(main(['check','--dir',f.dir,'--harness','codex']),/missing harness evidence/);
  await assert.rejects(main(['check','--dir',f.dir]),/missing harness evidence/);
  await assert.rejects(main(['check','--dir',f.dir,'--harness','other']),/supported harness/);
 },'deterministic-hook','expiry-restore-300');
 await securityFixture(async f=>{await assert.rejects(main(['check','--dir',f.dir,'--harness','claude']),/scoped check requires/);});
});


test('relocated split transfer preserves candidate and exact same-name frozen recipes',()=>securityFixture(f=>splitTransfer(f,'relocate'),'deterministic-hook','native-resume-900'));
test('relocated split transfer rejects wrong named alias before create',()=>securityFixture(f=>splitTransfer(f,'relocate-wrong-alias'),'deterministic-hook','native-resume-900'));
test('predecessor relocation permits only recipe directory and rejects stale/misnamed/TTL aliases',()=>{
 const root=mkdtempSync(join(tmpdir(),'release-alias-'));
 const make=(which,scenario,ttl)=>{
  const recipesDir=join(root,which);mkdirSync(recipesDir);
  const path=join(recipesDir,'trial.yaml');writeFileSync(path,JSON.stringify({name:'trial',maxLifetimeSeconds:ttl})+'\n');
  return {scenario,procedureMode:'deterministic-hook',effectiveConfig:Object.fromEntries(configKeys.map(k=>[k,k==='recipesDir'?recipesDir:'same'])),artifacts:{recipe:{path,sha256:digest(readFileSync(path))}}};
 };
 try {
  const previous=make('old','native-resume-900',900),current=make('new','expiry-restore-300',300);
  releaseController.verifyPredecessorConfig(previous,current);
  for(const key of configKeys.filter(k=>k!=='recipesDir')) {
   const changed=structuredClone(current);changed.effectiveConfig[key]='changed';assert.throws(()=>releaseController.verifyPredecessorConfig(previous,changed),/configuration mismatch/);
  }
  for(const side of ['old','new'])for(const kind of ['path','directory','name','hash','ttl','profile']) {
   const old=structuredClone(previous),next=structuredClone(current),m=side==='old'?old:next;
   const original=readFileSync(m.artifacts.recipe.path);
   try {
    if(kind==='path')m.artifacts.recipe.path=join(root,'unrelated.yaml');
    if(kind==='directory')m.effectiveConfig.recipesDir=join(root,'missing');
    if(kind==='profile')m.scenario=undefined;
    if(kind==='name'||kind==='ttl'||kind==='hash') {
     const recipe=JSON.parse(original);if(kind==='name')recipe.name='../trial';if(kind==='ttl')recipe.maxLifetimeSeconds=1800;if(kind==='hash')recipe.extra=true;
     writeFileSync(m.artifacts.recipe.path,JSON.stringify(recipe));if(kind!=='hash')m.artifacts.recipe.sha256=digest(readFileSync(m.artifacts.recipe.path));
    }
    assert.throws(()=>releaseController.verifyPredecessorConfig(old,next));
   } finally {writeFileSync((side==='old'?previous:current).artifacts.recipe.path,original);}
  }
  const sameProfile=structuredClone(current);sameProfile.scenario=previous.scenario;assert.throws(()=>releaseController.verifyPredecessorConfig(previous,sameProfile),/configuration mismatch/);
 } finally {rmSync(root,{recursive:true,force:true});}
});

import { verifyTerminalHandover } from './live-release-check.mjs';
function terminalFixture() {
  const box='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', sha='b'.repeat(40), tree='c'.repeat(40), parent='d'.repeat(40);
  const at=n=>`2026-10-13T17:54:${String(n).padStart(2,'0')}.000Z`;
  const previous={cli:'/frozen/pylot',effectiveConfig:{bucket:'owned-bucket'}};
  const final={at:at(0),session:'native-session',git:{sha:'a'.repeat(40),tree}};
  const last={at:at(15),action:'down',box,after:{info:{state:'terminated'}}};
  const persist={binary:previous.cli,args:['devbox','persist',box,'--json'],exit:0,startedAt:at(1),finishedAt:at(8),stdout:JSON.stringify({at:at(9),ok:true,sessionArchived:true,branches:[`fellowship-dev/pylot-devboxes:devbox/${box}`]})};
  const down={binary:previous.cli,args:['devbox','down',box],exit:0,startedAt:at(10),finishedAt:at(11)};
  const state={devboxId:box,harness:'claude',sessionId:final.session,savedAt:at(12),commits:{'pylot-devboxes':sha}};
  const object=file=>({bucket:'owned-bucket',key:`sessions/${box}/${file}`,ContentLength:1,ETag:'"etag"',LastModified:at(13)});
  const proof={version:1,predecessorManifestSha256:'frozen-manifest',harness:'claude',box,phaseCheckpoint:final.git,protectedState:{readAt:at(20),state,stateSha256:digest(JSON.stringify(state)),stateObject:{...object('state.json'),ContentLength:Buffer.byteLength(JSON.stringify(state))},sessionArchiveObject:object('session.tgz')}};
  return {proof,context:{previous,manifestSha256:'frozen-manifest',harness:'claude',box,final,last,persist,down,phaseCommit:{...final.git,parents:parent,subject:'devbox checkpoint'},terminalCommit:{sha,tree,parents:parent,subject:'devbox checkpoint'}}};
}
test('terminal sibling snapshot requires independent protected latest state and postphase cleanup',()=>{
  const {proof,context}=terminalFixture();
  assert.deepEqual(verifyTerminalHandover(proof,context),{sha:'b'.repeat(40),tree:'c'.repeat(40)});
});
for(const [name,mutate] of Object.entries({
  'foreign parent':(p,c)=>c.terminalCommit.parents='e'.repeat(40),
  'merge parent':(p,c)=>c.terminalCommit.parents+=' '+'e'.repeat(40),
  'changed tree':(p,c)=>c.terminalCommit.tree='e'.repeat(40),
  'foreign session':p=>p.protectedState.state.sessionId='other',
  'older state':p=>{p.protectedState.state.savedAt='2026-10-13T17:53:00Z';p.protectedState.stateSha256=digest(JSON.stringify(p.protectedState.state));p.protectedState.stateObject.ContentLength=Buffer.byteLength(JSON.stringify(p.protectedState.state));},
  'older archive':p=>p.protectedState.sessionArchiveObject.LastModified='2026-10-13T17:53:00Z',
  'missing archive':p=>p.protectedState.sessionArchiveObject.ContentLength=0,
  'foreign archive':p=>p.protectedState.sessionArchiveObject.key='sessions/other/session.tgz',
  'foreign bucket':p=>{p.protectedState.stateObject.bucket='other';p.protectedState.sessionArchiveObject.bucket='other';},
  'missing persistence':(p,c)=>c.persist.exit=1,
  'wrong persistence box':(p,c)=>c.persist.args[2]='other',
  'persistence archive failure':(p,c)=>c.persist.stdout=c.persist.stdout.replace('"sessionArchived":true','"sessionArchived":false'),
  'old phase rewrite':p=>p.phaseCheckpoint={sha:'e'.repeat(40),tree:'c'.repeat(40)},
  'wrong terminal SHA':(p,c)=>c.terminalCommit.sha='e'.repeat(40),
  'stale protected read':p=>p.protectedState.readAt='2026-10-13T17:53:00Z',
  'state digest tampering':p=>p.protectedState.stateSha256='e'.repeat(64),
})) test(`terminal handover rejects ${name}`,()=>{const {proof,context}=terminalFixture();mutate(proof,context);assert.throws(()=>verifyTerminalHandover(proof,context),/terminal handover/);});

import { terminalCommitRead } from './live-release-check.mjs';
test('terminal sibling facts use separate historical object store and record only new-trial reads',()=>{
 const root=mkdtempSync(join(tmpdir(),'terminal-sibling-'));
 try {
  const repo=join(root,'repo'),old=join(root,'old'),next=join(root,'next');
  for(const path of [repo,old,next])mkdirSync(path);
  const git=(cwd,args,env={})=>execFileSync('git',['-C',cwd,...args],{encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.test',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.test',...env}}).trim();
  git(repo,['init']);writeFileSync(join(repo,'base'),'base');git(repo,['add','.']);git(repo,['commit','-m','base']);
  const parent=git(repo,['rev-parse','HEAD']),tree=git(repo,['rev-parse','HEAD^{tree}']);
  const snapshot=date=>git(repo,['commit-tree',tree,'-p',parent,'-m','devbox checkpoint'],{GIT_AUTHOR_DATE:date,GIT_COMMITTER_DATE:date});
  const phase=snapshot('2026-10-13T17:53:00Z'),terminal=snapshot('2026-10-13T17:54:00Z');
  for(const [dir,sha] of [[old,phase],[next,terminal]]) {git(dir,['init','--bare','git']);git(join(dir,'git'),['fetch',repo,sha]);}
  assert.notEqual(phase,terminal);
  assert.notEqual(spawnSync('git',['-C',join(next,'git'),'cat-file','-e',phase]).status,0);
  const before=execFileSync('git',['-C',join(old,'git'),'rev-parse','FETCH_HEAD'],{encoding:'utf8'});
  const a=terminalCommitRead(next,phase,old),b=terminalCommitRead(next,terminal);
  assert.equal(a.parents,b.parents);assert.equal(a.tree,b.tree);
  assert.equal(execFileSync('git',['-C',join(old,'git'),'rev-parse','FETCH_HEAD'],{encoding:'utf8'}),before);
  assert.equal(existsSync(join(old,'attempts.jsonl')),false);
  assert.equal(readFileSync(join(next,'attempts.jsonl'),'utf8').trim().split('\n').length,2);
 } finally {rmSync(root,{recursive:true,force:true});}
});

import { verifyCustodySource } from './live-release-check.mjs';
function custodyFixture() {
 const box='9636aafa-06ac-43da-9a56-5e78f4019345',session='01a136e1-8b22-7b83-8a58-5fd7ea81f479';
 const at=n=>`2026-10-13T20:12:${String(n).padStart(2,'0')}.000Z`;
 const previous={scenario:'native-resume-900',procedureMode:'deterministic-hook',candidate:'a'.repeat(40),cli:'/frozen/cli',cliSha256:'cli',effectiveConfig:{bucket:'owned',recipesDir:'/old'},security:{script:{sha256:'script'},hook:{sha256:'hook'}},artifacts:Object.fromEntries(['package','stack','dockerfile','recipe'].map(n=>[n,{path:'/old/trial.yaml',sha256:n}]))};
 const current=structuredClone(previous);current.effectiveConfig.recipesDir='/new';current.artifacts.dockerfile.sha256='corrected-image';
 const live={devboxId:box,providerId:'microvm-original',createdAt:at(0),expiresAt:'2026-10-13T20:27:00Z',harness:'codex',recipe:'trial',state:'terminated'};
 const entries=[{action:'up',box,attempt:'up',at:at(1)},{action:'down',box,at:at(50),after:{info:live}}];
 const state={devboxId:box,harness:'codex',sessionId:session,commits:{},savedAt:at(48)};
 const obj=f=>({bucket:'owned',key:`sessions/${box}/${f}`,ContentLength:20,ETag:'etag',LastModified:at(49)});
 const context={previous,current,manifestSha256:'manifest',journalSha256:'journal',entries,live,now:Date.parse(at(59)),upAttempt:{id:'up',binary:previous.cli,args:['devbox','up',previous.artifacts.recipe.path,'--harness','codex','--direct','--wait'],exit:0,stdout:box},failedTurn:{binary:previous.cli,args:['devbox','turn',box,'failed-turn','--json'],exit:0,startedAt:at(2),finishedAt:at(3),stdout:JSON.stringify({id:'failed-turn',sessionId:session,status:'done',events:[{type:'tool_use',id:'tool',input:{command:"/bin/sh -lc 'git rev-parse HEAD && node --test --test-reporter=tap scripts/qualification-security-unit.test.mjs'"}},{type:'tool_result',id:'tool',isError:true,output:previous.candidate+'\n/bin/sh: 1: node: not found\n'}]})},hold:{at:at(4),result:'HOLD',stage:'initial',automaticRetry:false,automaticCleanup:false,boxes:[box]},downAttempt:{binary:previous.cli,args:['devbox','down',box],exit:0,startedAt:at(40),finishedAt:at(50)},protectedState:{readAt:at(55),state,stateSha256:digest(JSON.stringify(state)),stateObject:{...obj('state.json'),ContentLength:Buffer.byteLength(JSON.stringify(state))},sessionArchiveObject:obj('session.tgz')},authProof:{readAt:at(54),box,casOwner:box,harness:'codex',recoverable:true,sameDedicatedBinding:true,generation:5,expiresAt:'2026-10-22T22:30:01Z'}};
 const proof={version:1,kind:'failed-initial-empty-workspace',sourceQualified:false,harness:'codex',box,session,previousManifestSha256:'manifest',previousJournalSha256:'journal',target:{candidate:current.candidate,cliSha256:current.cliSha256,artifacts:Object.fromEntries(Object.entries(current.artifacts).map(([k,v])=>[k,v.sha256]))}};
 return {proof,context};
}
test('failed initial native custody restores conversation without claiming a functional checkpoint',()=>{
 const {proof,context}=custodyFixture();const result=verifyCustodySource(proof,context);
 assert.equal(result.sourceQualified,false);assert.equal(result.session,proof.session);assert.equal(result.checkpoint,undefined);assert.equal(result.predecessor,undefined);
});
for(const [name,mutate] of Object.entries({
 'qualified source':p=>p.sourceQualified=true,
 'invented checkpoint':p=>p.checkpoint={sha:'a'.repeat(40)},
 'completed predecessor':p=>p.predecessor={},
 'wrong manifest':p=>p.previousManifestSha256='changed',
 'wrong journal':p=>p.previousJournalSha256='changed',
 'wrong box':p=>p.box='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
 'wrong session':p=>p.session='foreign',
 'wrong owner':(p,c)=>c.authProof.casOwner='foreign',
 'unrecoverable auth':(p,c)=>c.authProof.recoverable=false,
 'foreign binding':(p,c)=>c.authProof.sameDedicatedBinding=false,
 'invalid generation':(p,c)=>c.authProof.generation=0,
 'stale auth':(p,c)=>c.authProof.readAt='2026-10-13T19:00:00Z',
 'expired auth':(p,c)=>c.authProof.expiresAt=c.authProof.readAt,
 'live provider':(p,c)=>c.live.state='ready',
 'foreign provider':(p,c)=>c.live={...c.live,providerId:'foreign'},
 'wrong lifetime':(p,c)=>c.live={...c.live,expiresAt:'2026-10-14T20:27:00Z'},
 'missing HOLD':(p,c)=>c.hold.result='PASS',
 'wrong HOLD phase':(p,c)=>c.hold.stage='continue',
 'unbound failed turn':(p,c)=>c.failedTurn.args[2]='foreign',
 'reversed turn times':(p,c)=>c.failedTurn.finishedAt='2026-10-13T20:12:01Z',
 'writing failed command':(p,c)=>{const t=JSON.parse(c.failedTurn.stdout);t.events[0].input.command+='; touch changed';c.failedTurn.stdout=JSON.stringify(t);},
 'extra native tool':(p,c)=>{const t=JSON.parse(c.failedTurn.stdout);t.events.push(t.events[0]);c.failedTurn.stdout=JSON.stringify(t);},
 'foreign candidate HEAD':(p,c)=>c.failedTurn.stdout=c.failedTurn.stdout.replace('a'.repeat(40),'b'.repeat(40)),
 'successful native turn':(p,c)=>c.failedTurn.stdout=c.failedTurn.stdout.replace('"isError":true','"isError":false'),
 'failed cleanup':(p,c)=>c.downAttempt.exit=1,
 'earlier cleanup':(p,c)=>c.downAttempt.startedAt='2026-10-13T19:00:00Z',
 'nonempty commits':(p,c)=>c.protectedState.state.commits.repo='a'.repeat(40),
 'invalid commits shape':(p,c)=>c.protectedState.state.commits=[],
 'changed state bytes':(p,c)=>c.protectedState.stateSha256='changed',
 'old protected state':(p,c)=>c.protectedState.readAt='2026-10-13T19:00:00Z',
 'future protected read':(p,c)=>c.protectedState.readAt='2026-10-14T19:00:00Z',
 'missing archive':(p,c)=>c.protectedState.sessionArchiveObject.ContentLength=0,
 'foreign archive':(p,c)=>c.protectedState.sessionArchiveObject.key='sessions/foreign/session.tgz',
 'old archive':(p,c)=>c.protectedState.sessionArchiveObject.LastModified='2026-10-13T19:00:00Z',
 'functional phase':(p,c)=>c.entries.splice(1,0,{phase:'initial',box:p.box}),
 'previous restore':(p,c)=>c.entries[0].predecessor={},
 'wrong target image':(p,c)=>c.current.artifacts.dockerfile.sha256='unapproved',
 'config drift':(p,c)=>c.current.effectiveConfig.bucket='foreign',
 'security drift':(p,c)=>c.current.security.script.sha256='foreign',
})) test(`custody source rejects ${name}`,()=>{const {proof,context}=custodyFixture();mutate(proof,context);assert.throws(()=>verifyCustodySource(proof,context),/custody source/);});

async function custodyMainFixture(run) {
 await securityFixture(async f=>{
  const previous=JSON.parse(readFileSync(join(f.dir,'manifest.json'))),{proof,context:c}=custodyFixture();
  c.previous=previous;c.current=previous;c.upAttempt.binary=c.failedTurn.binary=c.downAttempt.binary=previous.cli;c.upAttempt.args[2]=previous.artifacts.recipe.path;
  c.upAttempt.id='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';c.entries[0].attempt=c.upAttempt.id;c.failedTurn.id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';c.downAttempt.id='cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  c.live.providerId='vm-A';c.protectedState.stateObject.bucket=c.protectedState.sessionArchiveObject.bucket=previous.effectiveConfig.bucket;
  writeFileSync(join(f.dir,'codex.jsonl'),c.entries.map(JSON.stringify).join('\n')+'\n');
  const driver=join(f.dir,'native900-driver');mkdirSync(driver);
  for(const name of ['upAttempt','failedTurn','downAttempt','hold','protectedState','authProof']) {
   const path=name==='hold'?join(driver,'custody.json'):join(f.dir,name.endsWith('Attempt')||name==='failedTurn'?`attempt-${c[name].id}.json`:name+'.json');
   writeFileSync(path,JSON.stringify(c[name]));proof[name]={path,sha256:digest(readFileSync(path))};
  }
  proof.previousDir=f.dir;proof.previousManifestSha256=digest(readFileSync(join(f.dir,'manifest.json')));proof.previousJournalSha256=digest(readFileSync(join(f.dir,'codex.jsonl')));
  const nextDir=join(f.root,'next'),newRecipes=join(f.root,'new-recipes');mkdirSync(newRecipes);
  const recipe=join(newRecipes,'trial.yaml'),scopeFile=join(newRecipes,'scope.json');
  const scope={...f.scope,nonce:'d'.repeat(64)},r=JSON.parse(readFileSync(f.recipe));r.env.QUAL_SECURITY_NONCE=scope.nonce;
  // Serialization must stay canonical, matching the original fixture.
  writeFileSync(recipe,JSON.stringify(r)+'\n');writeFileSync(scopeFile,JSON.stringify(scope));
  proof.target={candidate:previous.candidate,cliSha256:previous.cliSha256,artifacts:Object.fromEntries(Object.entries(previous.artifacts).map(([k,v])=>[k,k==='recipe'?digest(readFileSync(recipe)):v.sha256]))};
  const proofPath=join(f.root,'custody-source.json');writeFileSync(proofPath,JSON.stringify(proof));
  const nextBox='22222222-2222-4222-8222-222222222222';
  const setState=delta=>writeFileSync(f.state,JSON.stringify({...JSON.parse(readFileSync(f.state)),...delta}));
  setState({harness:'codex',sessionId:proof.session,createdAt:c.live.createdAt,expiresAt:c.live.expiresAt,nativeState:'terminated',recipesDir:newRecipes,next:nextBox,restoreFrom:proof.box});
  const init=[...f.init];init[init.indexOf('--dir')+1]=nextDir;init[init.indexOf('--recipe')+1]=recipe;init[init.indexOf('--security-scope')+1]=scopeFile;init.push('--custody-source',proofPath);
  await main(init);
  const setup=()=>main(['setup','--dir',nextDir,'--operation','up','--harness','codex','--restore-custody-from',proof.box,'--previous-dir',f.dir]);
  const calls=()=>readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse);
  await run({...f,proof,proofPath,nextDir,nextBox,setState,setup,calls});
 },'deterministic-hook','native-resume-900');
}
test('custody setup passes native restore-from and records unqualified source separately',()=>custodyMainFixture(async f=>{
 await f.setup();const entry=JSON.parse(readFileSync(join(f.nextDir,'codex.jsonl'),'utf8'));
 assert.equal(entry.predecessor,undefined);assert.equal(entry.custodySource.sourceQualified,false);assert.equal(entry.custodySource.box,f.proof.box);assert.equal(entry.custodySource.session,f.proof.session);
 assert.equal(entry.custodySource.checkpoint,undefined);assert.deepEqual(f.calls().find(c=>c[0]==='up'),['up',JSON.parse(readFileSync(join(f.nextDir,'manifest.json'))).artifacts.recipe.path,'--harness','codex','--direct','--restore-from',f.proof.box,'--wait']);
}));
test('custody artifact tampering blocks create',()=>custodyMainFixture(async f=>{
 writeFileSync(f.proof.authProof.path,'{}');await assert.rejects(f.setup(),/custody artifact changed/);assert(!f.calls().some(c=>c[0]==='up'));
}));
test('live custody owner blocks create',()=>custodyMainFixture(async f=>{
 f.setState({nativeState:'ready'});await assert.rejects(f.setup(),/writer still live/);assert(!f.calls().some(c=>c[0]==='up'));
}));
test('custody wrong restored session retains acknowledgement and rejects before work',()=>custodyMainFixture(async f=>{
 f.setState({sessionId:'foreign'});await assert.rejects(f.setup(),/session not restored untouched/);
 assert.equal(f.calls().filter(c=>c[0]==='up').length,1);assert.equal(JSON.parse(readFileSync(join(f.nextDir,'codex.jsonl'),'utf8')).box,f.nextBox);
 assert(!f.calls().some(c=>['prompt','turn','persist'].includes(c[0])));
}));


test('ordinary nonlogin turn recovery reads original turn without prompt and blocks another persist',()=>securityFixture(async f=>{
 const m=JSON.parse(readFileSync(join(f.dir,'manifest.json'))),turnId='22222222-2222-4222-8222-222222222222';
 const fixturePath=`.release-fixture-${m.nonce.slice(0,16)}-claude`;
 const prompt=`Continue the same native conversation. Write ${fixturePath}/continuation.txt containing the lowercase SHA256 hex of the conversation-only code I gave you earlier, followed by newline. Do not ask me to repeat it or read transcripts/auth. Commit only continuation.txt; preserve inherited pending files. The runtime pushes the run-owned checkpoint. Execute ${command} as one native tool; stop on failure.`;
 const turn={...fixture(),id:turnId,prompt};turn.events[1].input.command=`/bin/sh -c '${command}'`;
 const state=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...state,turn,persistResult:{ok:false,sessionArchived:false}}));
 const original={id:'66666666-6666-4666-8666-666666666666',binary:m.cli,args:['devbox','turn',f.box,turnId,'--json'],exit:0,stdout:JSON.stringify(turn)};
 const path=join(f.dir,`attempt-${original.id}.json`);writeFileSync(path,JSON.stringify(original));appendFileSync(join(f.dir,'attempts.jsonl'),JSON.stringify({id:original.id})+'\n');
 appendFileSync(join(f.dir,'claude.jsonl'),JSON.stringify({phase:'initial',box:f.box,session:'native-session'})+'\n');
 const before=readFileSync(path);
 const recover=()=>main(['turn','--dir',f.dir,'--harness','claude','--box',f.box,'--phase','continue','--turn-id',turnId]);
 await assert.rejects(recover(),/checkpoint\/session persistence failed/);
 await assert.rejects(recover(),/checkpoint attempt exists/);
 const calls=readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse);
 assert.equal(calls.filter(a=>a[0]==='turn').length,1);assert.equal(calls.filter(a=>a[0]==='persist').length,1);
 assert(!calls.some(a=>['prompt','up','resume','down'].includes(a[0])));assert.deepEqual(readFileSync(path),before);
},'native-tool'));

import { verifyCheckpointCustodySource, initialPrompt, preserveCustodyWorkspace } from './live-release-check.mjs';
function checkpointCustodyFixture() {
 const {proof:p,context:c}=custodyFixture(),box=p.box,session=p.session,at=n=>`2026-10-13T20:12:${String(n).padStart(2,'0')}.000Z`;
 p.kind='failed-initial-checkpoint-workspace';p.previousDir='/previous';
 c.previous.nonce='c'.repeat(64);c.previous.memory='memory';c.current.nonce='d'.repeat(64);c.current.memory='newmemory';c.previous.custodySource={path:'/old-source',sha256:'old'};
 c.current.artifacts.dockerfile.sha256=c.previous.artifacts.dockerfile.sha256;p.target.artifacts.dockerfile=c.current.artifacts.dockerfile.sha256;
 const old='11111111-1111-4111-8111-111111111111';
 c.entries=[{action:'up',box,attempt:'up',at:at(1),custodySource:{box:old,session,sourceQualified:false,receipt:c.previous.custodySource}},{action:'security-proof',box,at:at(2),status:{info:{...c.live,state:'ready'}}}];
 c.upAttempt.args.splice(-1,0,'--restore-from',old);
 const cmd=releaseController.phaseCommand('native-resume-900','initial');
 c.failedTurn.startedAt=at(3);c.failedTurn.finishedAt=at(4);c.failedTurn.stdout=JSON.stringify({...fixture(),id:'failed-turn',sessionId:session,prompt:initialPrompt(c.previous,'codex'),events:[{type:'usage',inputTokens:1,outputTokens:2},{type:'tool_use',id:'tool',input:{command:`/bin/sh -c 'git rev-parse HEAD && ${cmd}'`}},{type:'tool_result',id:'tool',isError:false,output:c.previous.candidate+'\n1..8\n# tests 8\n# pass 8\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n'},{type:'done',exitCode:0}]});
 c.hold.at=at(6);c.hold.children=[{label:'initial',stem:'/previous/native900-driver/initial',exit:1}];p.parserError={path:c.hold.children[0].stem+'.stderr'};p.parserExit={path:c.hold.children[0].stem+'.exit.json'};
 c.parserError='required real command not executed exactly once\n';c.parserExit={exit:1,at:at(5)};
 c.persistAttempt={binary:c.previous.cli,args:['devbox','persist',box,'--json'],exit:0,startedAt:at(35),finishedAt:at(39),stdout:JSON.stringify({ok:true,sessionArchived:true,branches:[`fellowship-dev/pylot-devboxes:devbox/${box}`]})};
 c.cleanupDispatch={at:at(34),argv:['python','wrapper','controller','lifecycle','--dir',p.previousDir,'--harness','codex','--box',box,'--operation','down']};c.cleanupExit={exit:1,at:at(51)};c.cleanupError='cleanup not verified\n';
 c.terminalStatus={providerName:'lambda-microvm',provider:{...c.live}};c.terminalStatusExit={exit:0,at:at(52)};c.authProof.generation=9;
 p.workspace={sha:'d'.repeat(40),tree:'e'.repeat(40),parent:'f'.repeat(40),fixture:`.release-fixture-${c.previous.nonce.slice(0,16)}-codex`};
 c.protectedState.state.commits={'pylot-devboxes':p.workspace.sha};c.protectedState.stateSha256=digest(JSON.stringify(c.protectedState.state));c.protectedState.stateObject.ContentLength=Buffer.byteLength(JSON.stringify(c.protectedState.state));
 c.git={sha:p.workspace.sha,tree:p.workspace.tree,parents:p.workspace.parent,subject:'devbox checkpoint',parentTracked:'baseline\n',parentUntracked:'',files:{'answer.txt':digest(c.previous.nonce)+'\n','inherited-tracked.txt':digest(c.previous.nonce+':tracked')+'\n','inherited-untracked.txt':digest(c.previous.nonce+':untracked')+'\n'}};
 return {proof:p,context:c};
}
test('unqualified checkpoint custody preserves actual workspace without phase credit',()=>{
 const {proof,context}=checkpointCustodyFixture(),v=verifyCheckpointCustodySource(proof,context);
 assert.equal(v.sourceQualified,false);assert.deepEqual(v.workspace,proof.workspace);assert.equal(v.checkpoint,undefined);
 assert.match(initialPrompt(context.current,'codex',v.workspace.sha),new RegExp('restored checkpoint '+v.workspace.sha));
});
for(const [name,mutate] of Object.entries({
 qualified:p=>p.sourceQualified=true, checkpoint:p=>p.checkpoint={}, manifest:p=>p.previousManifestSha256='wrong', journal:p=>p.previousJournalSha256='wrong',
 session:p=>p.session='foreign', tree:p=>p.workspace.tree='a'.repeat(40), parent:p=>p.workspace.parent='a'.repeat(40),fixture:p=>p.workspace.fixture='foreign',
 native:(p,c)=>c.live={...c.live,providerId:'foreign'},live:(p,c)=>c.live={...c.live,state:'ready'},phase:(p,c)=>c.entries.push({phase:'initial'}),
 parser:(p,c)=>c.parserError='unknown error\n',parserExit:(p,c)=>c.parserExit.exit=0,parserBinding:p=>p.parserError.path='foreign',
 missingHead:(p,c)=>{const t=JSON.parse(c.failedTurn.stdout);t.events.find(e=>e.type==='tool_use').input.command=releaseController.phaseCommand('native-resume-900','initial');c.failedTurn.stdout=JSON.stringify(t)},
 nativeTurn:(p,c)=>c.failedTurn.stdout=c.failedTurn.stdout.replace('# pass 8','# pass 7'),turnPrompt:(p,c)=>{const t=JSON.parse(c.failedTurn.stdout);t.prompt='foreign';c.failedTurn.stdout=JSON.stringify(t)},
 persist:(p,c)=>c.persistAttempt.exit=1,archive:(p,c)=>c.protectedState.sessionArchiveObject.ContentLength=0,oldArchive:(p,c)=>c.protectedState.sessionArchiveObject.LastModified='2020-01-01',
 state:(p,c)=>c.protectedState.state.commits={'pylot-devboxes':'a'.repeat(40)},stateHash:(p,c)=>c.protectedState.stateSha256='wrong',
 owner:(p,c)=>c.authProof.casOwner='foreign',generation:(p,c)=>c.authProof.generation=8,cleanup:(p,c)=>c.downAttempt.exit=1,cleanupRejection:(p,c)=>c.cleanupError='unknown',terminalRead:(p,c)=>c.terminalStatusExit.exit=1,
 tracked:(p,c)=>c.git.files['inherited-tracked.txt']='lost',untracked:(p,c)=>c.git.files['inherited-untracked.txt']='lost',answer:(p,c)=>c.git.files['answer.txt']='lost',
 parentBaseline:(p,c)=>c.git.parentTracked='changed',parentUntracked:(p,c)=>c.git.parentUntracked='unexpected',sourceArtifact:(p,c)=>c.previous.artifacts.dockerfile.sha256='foreign',
}))test(`checkpoint custody rejects ${name}`,()=>{const {proof,context}=checkpointCustodyFixture();mutate(proof,context);assert.throws(()=>verifyCheckpointCustodySource(proof,context));});
test('custody full-tree preservation uses real Git and permits only fresh fixture changes',()=>{
 const root=mkdtempSync(join(tmpdir(),'custody-tree-')),repo=join(root,'git');mkdirSync(repo);
 const g=(...args)=>execFileSync('git',['-C',repo,...args],{encoding:'utf8',env:{...process.env,GIT_AUTHOR_NAME:'Test',GIT_AUTHOR_EMAIL:'test@example.test',GIT_COMMITTER_NAME:'Test',GIT_COMMITTER_EMAIL:'test@example.test'}}).trim();
 try {
  g('init');mkdirSync(join(repo,'old'));for(const n of ['answer','tracked','untracked'])writeFileSync(join(repo,'old',n),n);writeFileSync(join(repo,'source'),'source');g('add','.');g('commit','-m','inherited');
  const sha=g('rev-parse','HEAD'),tree=g('rev-parse','HEAD^{tree}'),custody={workspace:{sha,tree}};mkdirSync(join(repo,'fresh'));writeFileSync(join(repo,'fresh','answer'),'new');g('add','.');g('commit','-m','fresh');
  assert.deepEqual(preserveCustodyWorkspace(root,custody,g('rev-parse','HEAD'),'fresh'),{sourceSha:sha,sourceTree:tree,unchangedExceptFixture:true});
  for(const path of ['old/answer','old/tracked','old/untracked','source']) {
   g('checkout','-b','change-'+path.replace('/','-'),sha);writeFileSync(join(repo,path),'changed');g('add','.');g('commit','-m','corrupt');
   assert.throws(()=>preserveCustodyWorkspace(root,custody,g('rev-parse','HEAD'),'fresh'),/workspace changed/);
  }
 } finally {rmSync(root,{recursive:true,force:true});}
});

import { observeTermination, status as boundedStatus } from './live-release-check.mjs';
const terminationFixture=state=>({providerName:'lambda-microvm',info:{devboxId:'box',providerId:'native-vm',createdAt:'2026-10-13T20:53:06.549Z',expiresAt:'2026-10-13T21:08:06.549Z',harness:'codex',harnessAccess:'direct',recipe:'u45-short1',state}});
test('terminal observation accepts terminating then terminated without mutation',async()=>{
 let clock=0,reads=0;const v=await observeTermination(terminationFixture('ready'),terminationFixture('terminating'),()=>{reads++;return terminationFixture('terminated')},{now:()=>clock,sleep:async ms=>clock+=ms});
 assert.equal(reads,1);assert.equal(v.after.info.state,'terminated');assert.deepEqual(v.observations.map(x=>x.state),['terminating','terminated']);
});
test('terminal observation bounds persistent terminating and rejects wrong identity or unknown read',async()=>{
 let clock=0,reads=0;await assert.rejects(observeTermination(terminationFixture('ready'),terminationFixture('terminating'),()=>{reads++;return terminationFixture('terminating')},{now:()=>clock,sleep:async ms=>clock+=ms}),/timed out/);assert.equal(reads,19);assert.equal(clock,38000);
 for(const key of ['devboxId','providerId','createdAt','expiresAt','harness','harnessAccess','recipe']) {
  const wrong=terminationFixture('terminated');wrong.info[key]='foreign';await assert.rejects(observeTermination(terminationFixture('ready'),wrong,()=>assert.fail('no followup')),/incarnation/);
 }
 await assert.rejects(observeTermination(terminationFixture('ready'),terminationFixture('terminating'),()=>{throw Error('unknown native read')},{sleep:async()=>{}}),/unknown native read/);
 await assert.rejects(observeTermination(terminationFixture('ready'),terminationFixture('ready'),()=>assert.fail('no followup')),/unexpected native state/);
 let t=0;await assert.rejects(observeTermination(terminationFixture('ready'),terminationFixture('terminating'),()=>{t=46000;return terminationFixture('terminated')},{now:()=>t,sleep:async()=>{}}),/timed out/);
});

test('terminal observation kills stalled config read and retains unknown capture',()=>{
 const root=mkdtempSync(join(tmpdir(),'release-status-timeout-'));
 try {
  const cli=join(root,'cli');writeFileSync(cli,'#!/usr/bin/env node\nsetInterval(()=>{},1000);\n',{mode:0o755});
  const started=Date.now();assert.throws(()=>boundedStatus(root,{cli,cliSha256:digest(readFileSync(cli))},'box',Date.now()+150),/outside command failed/);
  assert(Date.now()-started<3000);const attempts=readFileSync(join(root,'attempts.jsonl'),'utf8').trim().split('\n').map(JSON.parse);assert.equal(attempts.length,1);
  const capture=JSON.parse(readFileSync(join(root,`attempt-${attempts[0].id}.json`)));assert.deepEqual(capture.args,['devbox','config']);assert.equal(capture.exit,null);assert.match(capture.error,/ETIMEDOUT/);
 } finally {rmSync(root,{recursive:true,force:true});}
});

test('terminal observation rejects changed CLI before any bounded read',()=>{
 const root=mkdtempSync(join(tmpdir(),'release-status-tamper-'));
 try {const cli=join(root,'cli');writeFileSync(cli,'#!/usr/bin/env node\nprocess.exit(99);\n',{mode:0o755});assert.throws(()=>boundedStatus(root,{cli,cliSha256:'0'.repeat(64)},'box',Date.now()+1000),/outside CLI binary changed/);assert(!existsSync(join(root,'attempts.jsonl')));}finally{rmSync(root,{recursive:true,force:true});}
});

async function buildSelectionFixture(f, args = ['--build', 'trial@3.0']) {
  const dir=join(f.root,'selected-evidence'), init=[...f.init];init[init.indexOf('--dir')+1]=dir;
  await main([...init,...args]);
  const state=JSON.parse(readFileSync(f.state));writeFileSync(f.state,JSON.stringify({...state,next:f.box}));
  return {dir,up:extra=>main(['setup','--dir',dir,'--operation','up','--harness','claude',...(extra??[])])};
}
test('frozen build selector reaches actual CLI up and absence preserves default',async()=>{
 for(const selected of [true,false]) await securityFixture(async f=>{
  const x=await buildSelectionFixture(f,selected?['--build','trial@3.0']:[]);
  const m=JSON.parse(readFileSync(join(x.dir,'manifest.json')));
  assert.equal(m.build,selected?'trial@3.0':undefined);
  await x.up();
  const up=readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse).find(a=>a[0]==='up');
  assert.deepEqual(up,['up',f.recipe,'--harness','claude','--direct',...(selected?['--build','trial@3.0']:[]),'--wait']);
 },'deterministic-hook','native-resume-900');
});
test('build selector rejects mutable, wrong-recipe, duplicate and malformed inputs before CLI',async()=>{
 for(const args of [['--build','latest'],['--build','other@3.0'],['--build','trial@3'],['--build','trial@3.0 '],['--build'],['--build','trial@3.0','--build','trial@5.0'],['--build=trial@3.0']]) await securityFixture(async f=>{
  const before=readFileSync(f.calls,'utf8');
  await assert.rejects(buildSelectionFixture(f,args),/build/);
  assert.equal(readFileSync(f.calls,'utf8'),before);
 },'deterministic-hook','native-resume-900');
});
test('build selector rejects unsealed native-tool mode and unsupported provider',async()=>{
 await securityFixture(async f=>{await assert.rejects(buildSelectionFixture(f),/build.*deterministic/);},'native-tool');
 await securityFixture(async f=>{
  const cli=f.init[f.init.indexOf('--cli')+1];writeFileSync(cli,readFileSync(cli,'utf8').replaceAll('provider  lambda-microvm  default','provider  microsandbox  default'));
  await assert.rejects(buildSelectionFixture(f),/build.*lambda-microvm/);
  assert(!readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse).some(a=>a[0]==='up'));
 },'deterministic-hook','native-resume-900');
});
test('build selection cannot be overridden at setup or changed in frozen manifest',async()=>{
 for(const kind of ['override','equals','drift']) await securityFixture(async f=>{
  const x=await buildSelectionFixture(f);
  if(kind==='drift') {const p=join(x.dir,'manifest.json'),m=JSON.parse(readFileSync(p));m.build='trial@5.0';writeFileSync(p,JSON.stringify(m));}
  await assert.rejects(x.up(kind==='override'?['--build','trial@5.0']:kind==='equals'?['--build=trial@5.0']:[]),/build.*init|frozen manifest/);
  assert(!readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse).some(a=>a[0]==='up'));
 },'deterministic-hook','native-resume-900');
});

test('frozen build selection preserves completed predecessor transfer',()=>securityFixture(f=>splitTransfer(f,'selected-build'),'deterministic-hook','native-resume-900'));

async function selectedExpiryFixture(run) {
 return securityFixture(async f=>{
  // Model the provider's per-instance identities; the old instance stays terminated after up.
  const cli=f.init[f.init.indexOf('--cli')+1];
  let mock=readFileSync(cli,'utf8').replace("providerId:c.providerId||'vm-A'","providerId:a[1]===c.next?'vm-B-'+a[1]:'vm-A'").replace("state:c.nativeState||'ready'","state:c.next&&a[1]!==c.next?'terminated':c.nativeState||'ready'").replace("restoreFrom:c.restoreFrom}","restoreFrom:c.restoreFrom,model:c.model,tags:c.tags}");
  writeFileSync(cli,mock);
  const x=await buildSelectionFixture(f);
  writeFileSync(join(x.dir,'claude.jsonl'),JSON.stringify({action:'up',box:f.box})+'\n');
  const resume=box=>main(['lifecycle','--dir',x.dir,'--harness','claude','--box',box,'--operation','resume']);
  await run({...f,...x,resume});
 },'deterministic-hook','expiry-restore-300');
}
test('selected expiry restores B and C with frozen build, direct harness, model and exact lineage',()=>selectedExpiryFixture(async f=>{
 let old=f.box;
 for(const [next,model,tags] of [['22222222-2222-4222-8222-222222222222','chosen-model',{'pylot-devboxes:model':'fallback'}],['33333333-3333-4333-8333-333333333333',undefined,{'pylot-devboxes:model':'fallback'}]]) {
  const now=Date.now(),state=JSON.parse(readFileSync(f.state));
  writeFileSync(f.state,JSON.stringify({...state,next,model,tags,restoreFrom:old,nativeState:'terminated',createdAt:new Date(now-301000).toISOString(),expiresAt:new Date(now-1000).toISOString()}));
  await f.resume(old);
  const calls=readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse);
  assert.deepEqual(calls.filter(a=>a[0]==='up').at(-1),['up',f.recipe,'--harness','claude','--direct','--build','trial@3.0','--restore-from',old,'--model',model??'fallback','--wait']);
  assert(!calls.some(a=>a[0]==='resume'));
  const log=readFileSync(join(f.dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
  assert(log.some(e=>e.action==='resume'&&e.box===old&&e.next===next));old=next;
 }
}));
test('selected expiry rejects unexpired lifetime before successor create',()=>selectedExpiryFixture(async f=>{
 await assert.rejects(f.resume(f.box),/actual short expiry not reached/);
 assert(!readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse).some(a=>['up','resume'].includes(a[0])));
}));
test('selected expiry retains wrong-lineage successor acknowledgement without acceptance',()=>selectedExpiryFixture(async f=>{
 const state=JSON.parse(readFileSync(f.state)),now=Date.now(),next='22222222-2222-4222-8222-222222222222';
 writeFileSync(f.state,JSON.stringify({...state,next,restoreFrom:'wrong',nativeState:'terminated',createdAt:new Date(now-301000).toISOString(),expiresAt:new Date(now-1000).toISOString()}));
 await assert.rejects(f.resume(f.box),/wrong successor lineage/);
 const log=readFileSync(join(f.dir,'claude.jsonl'),'utf8').trim().split('\n').map(JSON.parse);
 assert(ownsBox(log,next));assert(!log.some(e=>e.action==='resume'));
}));
test('selected native resume keeps the same CLI resume and never creates a successor',()=>securityFixture(async f=>{
 const x=await buildSelectionFixture(f);
 writeFileSync(join(x.dir,'claude.jsonl'),[{action:'up',box:f.box},{phase:'initial',box:f.box}].map(JSON.stringify).join('\n')+'\n');
 const state=JSON.parse(readFileSync(f.state));delete state.next;writeFileSync(f.state,JSON.stringify({...state,nativeState:'suspended'}));
 await main(['lifecycle','--dir',x.dir,'--harness','claude','--box',f.box,'--operation','resume']);
 const calls=readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse);
 assert.deepEqual(calls.find(a=>a[0]==='resume'),['resume',f.box,'--wait']);assert(!calls.some(a=>a[0]==='up'));
},'deterministic-hook','native-resume-900'));

test('restored-B kind init and exact custody setup reach guarded loader without paid create',async()=>{
 for(const wrong of ['missing-artifact','source-ttl'])await securityFixture(async f=>{
  const previous=JSON.parse(readFileSync(join(f.dir,'manifest.json'))),sourceBox='22222222-2222-4222-8222-222222222222';
  const nextDir=join(f.root,'next-b'),recipes=join(f.root,'recipes-b');mkdirSync(recipes);
  const recipe=join(recipes,'trial.yaml'),scopeFile=join(recipes,'scope.json'),proofPath=join(f.root,'restored-b-proof.json');
  const scope={...f.scope,nonce:'d'.repeat(64),predecessor:sourceBox,checkpoint:'e'.repeat(40)};
  const r=JSON.parse(readFileSync(f.recipe));r.maxLifetimeSeconds=900;
  Object.assign(r.env,{QUAL_SECURITY_NONCE:scope.nonce,QUAL_SECURITY_PREDECESSOR:sourceBox,QUAL_SECURITY_CHECKPOINT:scope.checkpoint});
  const canon=v=>v&&typeof v==='object'?Array.isArray(v)?v.map(canon):Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])):v;
  writeFileSync(recipe,JSON.stringify(canon(r))+'\n');writeFileSync(scopeFile,JSON.stringify(scope));
  const proof={version:1,kind:'failed-expiry300-restored-b-checkpoint',sourceQualified:false,harness:'codex',box:sourceBox,previousDir:f.dir,workspace:{sha:scope.checkpoint}};
  writeFileSync(proofPath,JSON.stringify(proof));
  const state=JSON.parse(readFileSync(f.state));state.recipesDir=recipes;writeFileSync(f.state,JSON.stringify(state));
  const init=[...f.init];for(const [flag,value]of [['--dir',nextDir],['--recipe',recipe],['--security-scope',scopeFile],['--scenario','native-resume-900']])init[init.indexOf(flag)+1]=value;
  init.push('--custody-source',proofPath);await main(init);
  writeFileSync(join(f.dir,'codex.jsonl'),'{}\n');
  if(wrong==='source-ttl') {
   const original=JSON.parse(readFileSync(f.recipe));original.maxLifetimeSeconds=900;writeFileSync(f.recipe,JSON.stringify(canon(original))+'\n');
   previous.artifacts.recipe.sha256=digest(readFileSync(f.recipe));writeFileSync(join(f.dir,'manifest.json'),JSON.stringify(previous,null,2)+'\n');writeFileSync(join(f.dir,'manifest.sha256'),JSON.stringify(digest(readFileSync(join(f.dir,'manifest.json'))))+'\n');
  }
  await assert.rejects(main(['setup','--dir',nextDir,'--operation','up','--harness','codex','--restore-custody-from',sourceBox,'--previous-dir',f.dir]),wrong==='source-ttl'?/security recipe candidate\/TTL mismatch/:/restored B artifact changed/);
  const calls=readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse);assert(!calls.some(x=>['up','prompt','persist','resume'].includes(x[0])));
 },'deterministic-hook','expiry-restore-300');
});

test('Claude B-after kind init and exact custody setup reach guarded loader without paid create',async()=>{
 for(const wrong of ['missing-artifact','source-ttl'])await securityFixture(async f=>{
  const previous=JSON.parse(readFileSync(join(f.dir,'manifest.json'))),sourceBox='22222222-2222-4222-8222-222222222222';
  const nextDir=join(f.root,'next-b'),recipes=join(f.root,'recipes-b');mkdirSync(recipes);
  const recipe=join(recipes,'trial.yaml'),scopeFile=join(recipes,'scope.json'),proofPath=join(f.root,'restored-b-proof.json');
  const scope={...f.scope,nonce:'d'.repeat(64),predecessor:sourceBox,checkpoint:'e'.repeat(40)};
  const r=JSON.parse(readFileSync(f.recipe));r.maxLifetimeSeconds=900;
  Object.assign(r.env,{QUAL_SECURITY_NONCE:scope.nonce,QUAL_SECURITY_PREDECESSOR:sourceBox,QUAL_SECURITY_CHECKPOINT:scope.checkpoint});
  const canon=v=>v&&typeof v==='object'?Array.isArray(v)?v.map(canon):Object.fromEntries(Object.keys(v).sort().map(k=>[k,canon(v[k])])):v;
  writeFileSync(recipe,JSON.stringify(canon(r))+'\n');writeFileSync(scopeFile,JSON.stringify(scope));
  const proof={version:1,kind:'failed-expiry300-claude-b-after-checkpoint',sourceQualified:false,harness:'claude',box:sourceBox,previousDir:f.dir,workspace:{sha:scope.checkpoint}};
  writeFileSync(proofPath,JSON.stringify(proof));
  const state=JSON.parse(readFileSync(f.state));state.recipesDir=recipes;writeFileSync(f.state,JSON.stringify(state));
  const init=[...f.init];for(const [flag,value]of [['--dir',nextDir],['--recipe',recipe],['--security-scope',scopeFile],['--scenario','native-resume-900']])init[init.indexOf(flag)+1]=value;
  init.push('--custody-source',proofPath);await main(init);
  writeFileSync(join(f.dir,'claude.jsonl'),'{}\n');
  if(wrong==='source-ttl') {
   const original=JSON.parse(readFileSync(f.recipe));original.maxLifetimeSeconds=900;writeFileSync(f.recipe,JSON.stringify(canon(original))+'\n');
   previous.artifacts.recipe.sha256=digest(readFileSync(f.recipe));writeFileSync(join(f.dir,'manifest.json'),JSON.stringify(previous,null,2)+'\n');writeFileSync(join(f.dir,'manifest.sha256'),JSON.stringify(digest(readFileSync(join(f.dir,'manifest.json'))))+'\n');
  }
  await assert.rejects(main(['setup','--dir',nextDir,'--operation','up','--harness','claude','--restore-custody-from',sourceBox,'--previous-dir',f.dir]),wrong==='source-ttl'?/security recipe candidate\/TTL mismatch/:/Claude B-after artifact changed/);
  const calls=readFileSync(f.calls,'utf8').trim().split('\n').map(JSON.parse);assert(!calls.some(x=>['up','prompt','persist','resume'].includes(x[0])));
 },'deterministic-hook','expiry-restore-300');
});
