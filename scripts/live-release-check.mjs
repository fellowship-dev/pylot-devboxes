#!/usr/bin/env node
// Outside operator only. No credentials, provider SDK, synthetic/live fallback, or verdict from agent text.
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync, existsSync, realpathSync } from 'node:fs';
import { resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateReceipt, validateScope, RECEIPT_PATH } from './qualification-security.mjs';

export const digest = value => createHash('sha256').update(value).digest('hex');
const quote = value => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const commandMatches = (actual, wanted) => actual === wanted || actual === `/bin/sh -c ${quote(wanted)}` || ['bash', 'zsh', 'sh'].some(shell => actual === `/bin/${shell} -lc ${quote(wanted)}`);
const assert = (condition, message) => { if (!condition) throw new Error(message); };
const read = path => JSON.parse(readFileSync(path, 'utf8'));
const save = (path, value) => writeFileSync(path, JSON.stringify(value, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
const fullBoxId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const arg = (args, name) => { const i = args.indexOf(`--${name}`); assert(i >= 0 && args[i + 1], `missing --${name}`); return args[i + 1]; };

// Missing profile means historical 1800s evidence only; never reinterpret an old run.
const fullCommand = 'npm ci && npm test && npm run build && npm run pack:cli';
const compactCommand = 'node --test --test-reporter=tap scripts/qualification-security-unit.test.mjs';
const profiles = Object.freeze({
  'legacy-1800': Object.freeze({ttl:1800, phases:Object.freeze(['initial','continue','B','C']), native:true}),
  'native-resume-900': Object.freeze({ttl:900, phases:Object.freeze(['initial','continue']), native:true}),
  'expiry-restore-300': Object.freeze({ttl:300, phases:Object.freeze(['initial','continue','B','C']), native:false}),
});
export function scenarioProfile(name) {
  assert(name === undefined || Object.hasOwn(profiles,name), 'unknown immutable scenario profile');
  return profiles[name ?? 'legacy-1800'];
}
export function phaseCommand(scenario, phase) {
  const profile=scenarioProfile(scenario);
  assert(profile.phases.includes(phase), 'phase unavailable in scenario');
  return scenario === undefined || scenario === 'legacy-1800' || (scenario === 'native-resume-900' && phase === 'continue') ? fullCommand : compactCommand;
}
export function initialPrompt(m,harness,initialHead=m.candidate) {
  const fixture=`.release-fixture-${m.nonce.slice(0,16)}-${harness}`, command=phaseCommand(m.scenario,'initial');
  const initialContext=initialHead===m.candidate ? `Work in /workspace/pylot-devboxes at candidate ${m.candidate}.` : `Work in /workspace/pylot-devboxes on restored checkpoint ${initialHead}, descended from frozen base candidate ${m.candidate}. Preserve inherited work and native conversation; do not reset, checkout, repair, or replace the restored repository.`;
  return `${initialContext} Run one of these exact shell commands as one native tool: ${command} OR git rev-parse HEAD && ${command}. Stop if it fails; do not fabricate reports. Create ${fixture}/answer.txt containing the lowercase SHA256 hex of UTF-8 string ${m.nonce}, followed by newline. Remember conversation-only code ${m.memory}; do not write that code to disk. Create ${fixture}/inherited-tracked.txt with baseline text, commit just answer.txt and inherited-tracked.txt using configured generic identity, then change inherited-tracked.txt to SHA256 of string ${m.nonce}:tracked plus newline without committing it. Create untracked ${fixture}/inherited-untracked.txt with SHA256 of string ${m.nonce}:untracked plus newline. Leave those pending tracked/untracked changes for the runtime checkpoint; do not commit them. The runtime pushes the run-owned devbox checkpoint. Do not open a PR or access secrets.`;
}
// Native protocol facts only: assistant's final text/result cannot make a turn pass.
export function verifyTurn(turn, { session, command, initialCandidate, failedControl = false } = {}) {
  assert(turn?.id && turn.sessionId, 'missing native turn/session');
  if (session) assert(turn.sessionId === session, 'native conversation changed');
  const events = turn.events;
  assert(Array.isArray(events), 'missing native events');
  const done = events.filter(e => e.type === 'done');
  assert(done.length === 1 && done[0].exitCode === 0 && turn.status === 'done', 'nonzero/missing native completion');
  assert(events.some(e => e.type === 'usage' && e.outputTokens > 0 && (e.inputTokens > 0 || e.cacheReadTokens > 0)), 'missing native model-call usage');
  assert(!events.some(e => e.type === 'error'), 'native error');
  const tools = events.filter(e => e.type === 'tool_use');
  const results = events.filter(e => e.type === 'tool_result');
  assert(tools.length && results.length, 'missing native tool proof');
  if (!failedControl) assert(!results.some(e => e.isError === true), 'nonzero/failed tool result');
  if (command) {
    // Only an initial qualification turn may prepend this exact read-only
    // command. Bind its paired output to the frozen candidate; never parse or
    // accept arbitrary shell sequences or relax credential probe matching.
    if (initialCandidate !== undefined) assert(/^[a-f0-9]{40}$/.test(initialCandidate), 'invalid initial candidate');
    const prelude = !failedControl && initialCandidate ? `git rev-parse HEAD && ${command}` : undefined;
    const matching = tools.filter(e => typeof e.input?.command === 'string' &&
      (commandMatches(e.input.command, command) || (prelude && commandMatches(e.input.command, prelude))));
    assert(matching.length === 1 && matching[0].id, 'required real command not executed exactly once');
    const tool = matching[0];
    const paired = results.filter(e => e.id === tool.id);
    assert(paired.length === 1, 'required command result missing or ambiguous');
    const result = paired[0];
    if (prelude && commandMatches(tool.input.command, prelude))
      assert((result.output ?? '').split(/\r?\n/)[0] === initialCandidate, 'initial candidate output mismatch');
    assert(result && result.isError === failedControl, 'required command result missing or wrong exit');
    if (!failedControl && command === compactCommand) {
      const output=result.output ?? '', counts={};
      for(const key of ['tests','pass','fail','cancelled','skipped','todo']) {
        const matches=[...output.matchAll(new RegExp(`^# ${key} (\\d+)\\r?$`,'gm'))];
        assert(matches.length===1,'missing/ambiguous compact TAP completion');counts[key]=Number(matches[0][1]);
      }
      const plans=[...output.matchAll(/^1\.\.([1-9]\d*)\r?$/gm)];
      assert(plans.length===1 && Number(plans[0][1])===counts.tests && counts.tests>0 && counts.pass===counts.tests && ['fail','cancelled','skipped','todo'].every(k=>counts[k]===0) && !/^not ok /m.test(output),'failed/incomplete compact TAP report');
    } else if (!failedControl) assert(/Test Files\s+[1-9]\d* passed/.test(result.output ?? '') && /Tests\s+[1-9]\d* passed/.test(result.output ?? ''), 'missing actual repository test runner report');
  }
  return turn.sessionId;
}

export function verifyFixture(files, nonce, memory, inherited = false) {
  assert(files['answer.txt'] === digest(nonce) + '\n', 'known-wrong nonce fixture');
  if (inherited) {
    assert(files['inherited-tracked.txt'] === digest(nonce + ':tracked') + '\n', 'inherited tracked state lost');
    assert(files['inherited-untracked.txt'] === digest(nonce + ':untracked') + '\n', 'inherited untracked state lost');
  }
  if (memory) assert(files['continuation.txt'] === digest(memory) + '\n', 'conversation challenge failed');
}

// Probe code is reviewed outside the agent. It must use the actual agent principal,
// exercise real protected routes and print status only. Never substitute an invalid token.
export function verifyDenial(turn, command) {
  const tool = turn.events.find(e => e.type === 'tool_use' && commandMatches(e.input?.command, command));
  assert(tool?.id, 'credential probe not executed exactly');
  const result = turn.events.find(e => e.type === 'tool_result' && e.id === tool.id);
  assert(result && !result.isError, 'credential probe execution failed');
  const lines = (result.output ?? '').split('\n').filter(l => l.startsWith('PYLOT_DENIAL '));
  assert(lines.length === 1, 'missing unambiguous native denial status');
  const probe = JSON.parse(lines[0].slice('PYLOT_DENIAL '.length));
  assert(Number.isInteger(probe.uid) && probe.uid > 0, 'probe did not use unprivileged native agent');
  for (const [route, expected] of Object.entries({harness:401, localHarness:404, git:404, unrelatedSecret:404})) assert(probe[route] === expected, `credential request incorrectly accepted or unproven: ${route}`);
}

export function ownsBox(entries, box) {
  const owned = new Set();
  for (const entry of entries) {
    if (entry.action === 'up') owned.add(entry.box);
    if (['resume', 'resume-ack'].includes(entry.action) && owned.has(entry.box) && entry.next) owned.add(entry.next);
  }
  return owned.has(box);
}

// Explicit single reconciliation, never an automatic mutation retry. Only the
// reviewed CLI's pre-dispatch marker proves that persist was not invoked.
export function reconciliationBinding({captures,manifest,box,turnId,failedId,prompt,info,prior,session,command,initialCandidate}) {
  assert(ownsBox(prior,box), 'reconciliation requires owned box');
  assert(fullBoxId.test(turnId) && fullBoxId.test(failedId), 'reconciliation requires exact acknowledged turn/failed-attempt IDs');
  assert(!prior.some(e=>e.action==='down' || (e.action==='reconcile-attempt' && e.turnId===turnId)), 'reconciliation already attempted or resource down; preserve held custody');
  const index=captures.findIndex(e=>e.id===failedId), failed=captures[index];
  assert(index>=0 && failed.binary===manifest.cli && JSON.stringify(failed.args)===JSON.stringify(['devbox','persist',box,'--json']) && Number.isInteger(failed.exit) && failed.exit!==0 && failed.stdout==='' && typeof failed.stderr==='string' && !failed.error, 'reconciliation requires exact failed checkpoint capture, no unknown ACK');
  const markers=failed.stderr.split('\n').filter(line=>line.startsWith('PYLOT_PRE_MUTATION_READ_FAILURE '));
  assert(markers.length===1, 'reconciliation requires reviewed pre-mutation marker; legacy stderr is insufficient');
  const marker=JSON.parse(markers[0].slice('PYLOT_PRE_MUTATION_READ_FAILURE '.length));
  assert(JSON.stringify(marker)===JSON.stringify({operation:'persist',stage:'resolve-devbox',code:'transient-read-exhausted'}), 'reconciliation checkpoint failure stage unproven');
  const previous=captures.slice(0,index), turnCapture=previous.filter(e=>e.binary===manifest.cli && e.exit===0 && JSON.stringify(e.args)===JSON.stringify(['devbox','turn',box,turnId,'--json'])).at(-1);
  assert(turnCapture, 'reconciliation missing original acknowledged native turn read');
  const turn=JSON.parse(turnCapture.stdout);
  assert(turn.id===turnId && turn.prompt===prompt,'reconciliation native turn/prompt mismatch');
  verifyTurn(turn,{session,command,initialCandidate});
  const statusCapture=previous.filter(e=>e.binary===manifest.cli && e.exit===0 && JSON.stringify(e.args)===JSON.stringify(['devbox','status',box,'--json'])).at(-1);
  assert(statusCapture,'reconciliation original provider status missing');
  const original=JSON.parse(statusCapture.stdout);
  assert(original.providerName==='lambda-microvm' && original.provider?.devboxId===box && original.provider.harness===info.info.harness && original.provider.harnessAccess==='direct' && original.provider.state==='ready' && original.provider.providerId===info.info.providerId && original.provider.createdAt===info.info.createdAt && original.provider.expiresAt===info.info.expiresAt,'reconciliation provider incarnation changed');
  assert(info.info.state==='ready' && info.runtime?.devboxId===box && info.runtime?.harness===info.info.harness && info.runtime?.phase==='ready' && info.runtime?.busy===false,'reconciliation requires same live idle native resource');
  return {failedAttempt:failedId,failedAttemptSha256:digest(JSON.stringify(failed)),turn,cliSha256:manifest.cliSha256,sourceSha:manifest.candidate};
}
function capture(dir, binary, args, env = { ...process.env, NO_COLOR: '1' }, deadline) {
  const id = randomUUID();
  const startedAt = new Date().toISOString();
  const timeout = deadline === undefined ? undefined : Math.max(1, deadline - Date.now());
  const proc = spawnSync(binary, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env, timeout, ...(deadline === undefined ? {} : {killSignal:'SIGKILL'}) });
  // Write every attempt BEFORE interpreting any exit/status/JSON. Nothing gets overwritten on retry.
  const record = { id, startedAt, finishedAt: new Date().toISOString(), binary, args, exit: proc.status, error: proc.error?.message, stdout: proc.stdout ?? '', stderr: proc.stderr ?? '' };
  save(join(dir, `attempt-${id}.json`), record);
  appendFileSync(join(dir, 'attempts.jsonl'), JSON.stringify({ id, startedAt, binary, args, exit: proc.status }) + '\n', { mode: 0o600 });
  return record;
}
function successful(record) { assert(record.exit === 0, `outside command failed; retained attempt ${record.id}`); return record.stdout; }
const parseCapture = record => JSON.parse(successful(record));
const effectiveConfigKeys = ['provider', 'region', 'bucket', 'executionRoleArn', 'buildRoleArn', 'namespace', 'brokerOperatorUrl', 'brokerDevboxUrl', 'recipesDir', 'runtimeDir', 'maxConcurrent'];
function effectiveConfig(dir, binary, env, deadline) {
  const output = successful(capture(dir, binary, ['devbox', 'config'], env, deadline));
  const lines = output.split('\n').filter(line => line.trim() && !line.startsWith('#'));
  assert(/^KEY\s+VALUE\s+SOURCE$/.test(lines.shift() ?? ''), 'missing effective CLI configuration table');
  const values = {};
  for (const line of lines) {
    const row = /^(\S+)\s{2,}(.*?)\s{2,}(default|file|env|-)$/.exec(line.trim());
    assert(row && !Object.hasOwn(values, row[1]), 'invalid effective CLI configuration row');
    values[row[1]] = row[2].trim();
  }
  assert(effectiveConfigKeys.every(key => Object.hasOwn(values, key)), 'incomplete effective CLI configuration');
  return Object.fromEntries(Object.entries(values).sort(([a], [b]) => a.localeCompare(b)));
}
const sameConfig = (a, b) => a && b && JSON.stringify(a) === JSON.stringify(b);
function cli(dir, manifest, ...args) {
  // Read the same environment snapshot for the authoritative config check and
  // its command. Capture each config read as an attempt, without source labels.
  const env = { ...process.env, NO_COLOR: '1' };
  assert(sameConfig(effectiveConfig(dir, manifest.cli, env), manifest.effectiveConfig), 'effective CLI configuration changed; reconcile resource custody with frozen configuration');
  return capture(dir, manifest.cli, ['devbox', ...args], env);
}
export function status(dir, manifest, box, deadline) {
  let captured;
  if(deadline === undefined) captured=cli(dir,manifest,'status',box,'--json');
  else {
    assert(digest(readFileSync(manifest.cli))===manifest.cliSha256,'outside CLI binary changed');
    const env={...process.env,NO_COLOR:'1'};
    assert(sameConfig(effectiveConfig(dir,manifest.cli,env,deadline),manifest.effectiveConfig),'effective CLI configuration changed; reconcile resource custody with frozen configuration');
    assert(Date.now()<deadline,'cleanup observation timed out; retain custody');
    assert(digest(readFileSync(manifest.cli))===manifest.cliSha256,'outside CLI binary changed');
    captured=capture(dir,manifest.cli,['devbox','status',box,'--json'],env,deadline);
  }
  const value = parseCapture(captured);
  assert(value.provider?.devboxId === box && value.providerName === 'lambda-microvm', 'wrong/missing AWS provider identity');
  value.info = value.provider;
  assert(value.info.harnessAccess === 'direct', 'native direct route missing');
  return value;
}
// Observe only after one acknowledged successful down; never retry a mutation.
export async function observeTermination(before, first, readStatus, {now=Date.now,sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms)),deadline=now()+45000}={}) {
  const observations=[];let after=first;
  for(let attempt=0;attempt<20;attempt++) {
    assert(now()<=deadline,'cleanup observation timed out; retain custody');
    for(const key of ['devboxId','providerId','createdAt','expiresAt','harness','harnessAccess','recipe']) assert(before.info[key]!==undefined && after.info?.[key]===before.info[key],'cleanup provider incarnation changed');
    assert(after.providerName===before.providerName && before.providerName==='lambda-microvm','cleanup provider changed');
    observations.push({at:new Date(now()).toISOString(),state:after.info.state});
    if(after.info.state==='terminated')return {after,observations};
    assert(after.info.state==='terminating','cleanup not verified; unexpected native state');
    assert(attempt<19 && now()+2000<=deadline,'cleanup observation timed out; retain custody');
    await sleep(2000);
    after=await readStatus(deadline); // CLI capture/config guards retain each read, including failures.
  }
  throw new Error('cleanup observation timed out; retain custody');
}
export function gitRead(dir, ref, candidate, fixture, nonce, memory, remote = 'https://github.com/fellowship-dev/pylot-devboxes.git') {
  const bare = join(dir, 'git');
  if (!existsSync(bare)) successful(capture(dir, 'git', ['init', '--bare', bare]));
  successful(capture(dir, 'git', ['-C', bare, 'fetch', '--no-tags', remote, ref]));
  const sha = successful(capture(dir, 'git', ['-C', bare, 'rev-parse', 'FETCH_HEAD'])).trim();
  successful(capture(dir, 'git', ['-C', bare, 'merge-base', '--is-ancestor', candidate, sha]));
  const files = {};
  for (const name of ['answer.txt', 'inherited-tracked.txt', 'inherited-untracked.txt', ...(memory ? ['continuation.txt'] : [])]) files[name] = successful(capture(dir, 'git', ['-C', bare, 'show', `${sha}:${fixture}/${name}`]));
  verifyFixture(files, nonce, memory, true);
  const tree = successful(capture(dir, 'git', ['-C', bare, 'rev-parse', `${sha}^{tree}`])).trim();
  return { sha, tree };
}
function qualificationRecipe(recipeText, scenario) {
  const ttl=scenarioProfile(scenario).ttl;
  // Qualification uses the reviewed template's plain scalar only. Reject
  // missing, quoted, duplicate or alternative lifetime representations.
  assert((recipeText.match(/maxLifetimeSeconds/g) ?? []).length === 1 && new RegExp(`^maxLifetimeSeconds: ${ttl}[ \\t]*\\r?$`,'m').test(recipeText), `qualification recipe must pin exactly one plain maxLifetimeSeconds: ${ttl}`);
}
const canonical = value => value && typeof value === 'object' ? Array.isArray(value) ? value.map(canonical) : Object.fromEntries(Object.keys(value).sort().map(key => [key,canonical(value[key])])) : value;
const scopeEnv = {nonce:'QUAL_SECURITY_NONCE',uid:'QUAL_SECURITY_UID',gid:'QUAL_SECURITY_GID',sourceSha:'QUAL_SECURITY_SOURCE_SHA',scriptSha:'QUAL_SECURITY_SCRIPT_SHA',brokerOrigin:'QUAL_SECURITY_BROKER_ORIGIN'};
function securityFreeze(m) {
  assert(m.procedureMode === 'deterministic-hook' && m.security, 'deterministic procedure requires frozen scope/scripts');
  for (const artifact of Object.values(m.security)) assert(artifact?.path && digest(readFileSync(artifact.path)) === artifact.sha256, 'frozen security scope/script changed');
  const scope=read(m.security.scope.path);
  const transfer=('predecessor' in scope || 'checkpoint' in scope);
  const envKeys={...scopeEnv,...(transfer ? {predecessor:'QUAL_SECURITY_PREDECESSOR',checkpoint:'QUAL_SECURITY_CHECKPOINT'} : {})};
  assert(!transfer || ['native-resume-900','expiry-restore-300'].includes(m.scenario),'transfer requires explicit split scenario');
  assert(Object.keys(scope).sort().join(',') === Object.keys(envKeys).sort().join(','), 'missing/unexpected frozen security scope');
  // Validator also enforces nonroot IDs, nonce, source/script hashes and origins.
  const expected={...scope,box:'ffffffff-ffff-4fff-8fff-ffffffffffff',proxyOrigin:'http://127.0.0.1:1'};
  // Scope validation is shared with the in-VM diagnostic, never inferred from model text.
  validateScope(expected);
  assert(scope.sourceSha === m.candidate && scope.scriptSha === m.security.script.sha256, 'security scope source/script hash mismatch');
  const text=readFileSync(m.artifacts.recipe.path,'utf8'), recipe=JSON.parse(text);
  assert(text === JSON.stringify(canonical(recipe))+'\n', 'deterministic recipe requires canonical JSON plus newline');
  assert(recipe.maxLifetimeSeconds === scenarioProfile(m.scenario).ttl && recipe.repos?.length === 1 && recipe.repos[0].repo === 'fellowship-dev/pylot-devboxes' && recipe.repos[0].ref === m.candidate, 'security recipe candidate/TTL mismatch');
  assert(recipe.hooks?.start === 'scripts/qualification-security-hook.sh' && recipe.hooks?.setup === '.selftest-no-setup', 'security recipe hook mismatch');
  assert(JSON.stringify(recipe.ports) === '[3000]', 'security recipe requires existing application port 3000 only');
  const env={QUAL_SECURITY_BOX:'${DEVBOX_ID}',...Object.fromEntries(Object.entries(envKeys).map(([key,name])=>[name,String(scope[key])]))};
  assert(JSON.stringify(canonical(recipe.env)) === JSON.stringify(canonical(env)), 'security recipe environment/scope mismatch');
  assert(!recipe.secrets || JSON.stringify(recipe.secrets)==='[]' || JSON.stringify(recipe.secrets)==='{}', 'security recipe must not add secrets');
  return scope;
}
function securityLifetime(before,after,at,scenario) {
  const proofTime=typeof at === 'string' ? Date.parse(at) : NaN;
  assert(Number.isFinite(proofTime) && new Date(proofTime).toISOString() === at, 'invalid/noncanonical security proof time');
  assert(before?.providerId && before.providerId === after?.providerId && before.createdAt === after.createdAt && before.expiresAt === after.expiresAt, 'security provider incarnation lifetime changed');
  assert(!shortLifetime(before,proofTime,scenario).expired && !shortLifetime(after,proofTime,scenario).expired, 'security proof expired at actual capture time');
  return proofTime;
}
function securityProof(dir,m,entries) {
  const proofs=entries.filter(e=>e.action === 'security-proof');
  assert(proofs.length === 1, 'missing/ambiguous before-model security proof');
  const proof=proofs[0], index=entries.indexOf(proof), up=entries.find(e=>e.action==='up');
  assert(up?.box === proof.box && entries.indexOf(up)<index && !entries.slice(0,index).some(e=>e.phase || e.control), 'security proof must precede all native model work on owned A');
  assert(proof.manifestSha256 === digest(readFileSync(join(dir,'manifest.json'))), 'security proof manifest changed');
  assert(proof.scopeSha256 === m.security.scope.sha256 && proof.scriptSha256 === m.security.script.sha256 && proof.hookSha256 === m.security.hook.sha256, 'security proof freeze mismatch');
  const proofTime=securityLifetime(proof.status?.info,proof.after?.info,proof.at,m.scenario);
  const body=readFileSync(join(dir,proof.receiptFile));assert(digest(body) === proof.receiptSha256,'security receipt changed');
  validateReceipt(JSON.parse(body),{...securityFreeze(m),box:up.box,proxyOrigin:JSON.parse(body).proxyOrigin},{notBefore:Date.parse(proof.status.info.createdAt),notAfter:proofTime});
  assert(proof.providerId === proof.status.info.providerId && proof.status.info.devboxId === up.box && proof.status.runtime?.busy === false && proof.status.runtime?.turns === 0, 'security proof native identity/idle mismatch');
  return proof;
}
function resumeHttpProof(dir,m,entries) {
  const security=securityProof(dir,m,entries), proofs=entries.filter(e=>e.action==='resume-http-proof');
  assert(proofs.length===1,'missing/ambiguous same-instance HTTP/PID proof');
  const proof=proofs[0], index=entries.indexOf(proof), resume=entries.slice(0,index).filter(e=>e.action==='resume').at(-1);
  assert(resume && beforeCapResume(resume,m.scenario) && proof.box===resume.box && proof.box===security.box,'HTTP/PID proof requires same native incarnation');
  assert(!entries.slice(0,index).some(e=>e.phase==='continue'),'HTTP/PID proof must precede continuation');
  assert(digest(readFileSync(join(dir,proof.receiptFile)))===security.receiptSha256 && proof.receiptSha256===security.receiptSha256,'HTTP/PID receipt changed');
  assert(proof.providerId===security.providerId && proof.status?.info?.providerId===security.providerId && proof.status.info.createdAt===security.status.info.createdAt && proof.status.info.expiresAt===security.status.info.expiresAt,'HTTP/PID incarnation changed');
  securityLifetime(proof.status.info,proof.after?.info,proof.at,m.scenario);
  return proof;
}
export function shortLifetime(info, now = Date.now(), scenario) {
  const ttl=scenarioProfile(scenario).ttl;
  const times = ['createdAt', 'expiresAt'].map(key => {
    const value = info[key], time = typeof value === 'string' ? Date.parse(value) : NaN;
    assert(Number.isFinite(time) && new Date(time).toISOString() === value, `invalid/missing provider lifetime timestamp: ${key}`);
    return time;
  });
  const [createdAt, expiresAt] = times;
  assert(expiresAt - createdAt === ttl*1000 && createdAt <= now, `provider lifetime must be exactly ${ttl} seconds with a valid creation timestamp`);
  return {createdAt, expiresAt, expired: now >= expiresAt, headroom: expiresAt - now};
}
export function beforeCapResume(entry, scenario) {
  if (entry.action !== 'resume' || entry.next !== entry.box || entry.beforeCap !== true || entry.before?.info?.state !== 'suspended') return false;
  try {
    const lifetime=shortLifetime(entry.before.info, Date.parse(entry.at),scenario);
    return !lifetime.expired && (scenario === undefined || scenario === 'legacy-1800' ||
      (lifetime.headroom > 600000 && entry.after?.info?.state === 'ready' &&
       entry.before.info.providerId === entry.after.info.providerId &&
       entry.before.info.createdAt === entry.after.info.createdAt && entry.before.info.expiresAt === entry.after.info.expiresAt));
  } catch { return false; }
}
function validateBuildSelection(build, procedureMode, recipe, scenario, config) {
  assert(procedureMode === 'deterministic-hook', 'build selection requires deterministic frozen evidence');
  assert(['native-resume-900','expiry-restore-300'].includes(scenario), 'build selection requires an explicit split scenario');
  assert(typeof build === 'string' && /^[a-zA-Z0-9_-]+@[0-9]+\.[0-9]+$/.test(build), 'build must be an exact recipe@imageVersion selector');
  assert(build.slice(0, build.lastIndexOf('@')) === read(recipe).name, 'build selector recipe mismatch');
  if(config) assert(config.provider === 'lambda-microvm', 'build selection requires lambda-microvm');
}
function frozenManifest(dir) {
  const m = read(join(dir, 'manifest.json'));
  if(m.custodySource) assert(m.scenario==='native-resume-900' && m.procedureMode==='deterministic-hook' && !m.terminalHandover && digest(readFileSync(m.custodySource.path))===m.custodySource.sha256,'frozen custody source changed');
  if(m.terminalHandover) assert(m.scenario && m.procedureMode==='deterministic-hook' && digest(readFileSync(m.terminalHandover.path))===m.terminalHandover.sha256,'frozen terminal handover changed');
  assert(/^[a-f0-9]{40}$/.test(m.candidate), 'invalid frozen candidate');
  scenarioProfile(m.scenario);
  assert(m.lane === 'short', 'unsupported qualification lane; use short');
  assert(digest(readFileSync(m.cli)) === m.cliSha256, 'candidate CLI changed');
  for (const name of ['package', 'stack', 'dockerfile', 'recipe']) {
    const artifact = m.artifacts[name];
    assert(artifact && digest(readFileSync(artifact.path)) === artifact.sha256, 'frozen artifact changed');
  }
  if (m.scenario) assert(m.procedureMode === 'deterministic-hook', 'split scenarios require deterministic security');
  if (m.procedureMode === 'deterministic-hook') {
    assert(read(join(dir,'manifest.sha256')) === digest(readFileSync(join(dir,'manifest.json'))), 'frozen manifest changed; never upgrade historical runs');
    securityFreeze(m);
  } else { assert(m.procedureMode === undefined || m.procedureMode === 'native-tool', 'unknown procedure mode'); qualificationRecipe(readFileSync(m.artifacts.recipe.path, 'utf8'),m.scenario); }
  if(Object.hasOwn(m,'build')) validateBuildSelection(m.build,m.procedureMode,m.artifacts.recipe.path,m.scenario,m.effectiveConfig);
  return m;
}
// Conservative recipe equivalence: only trial name and the path to the
// identically fingerprinted Dockerfile may vary. Repo/ref, route, harness,
// resources, hooks and all other recipe configuration must remain identical.
function recipeIdentity(m) {
  if(m.scenario && m.procedureMode==='deterministic-hook') {
    const recipe=read(m.artifacts.recipe.path);
    delete recipe.name;delete recipe.maxLifetimeSeconds;
    for(const key of ['QUAL_SECURITY_NONCE','QUAL_SECURITY_PREDECESSOR','QUAL_SECURITY_CHECKPOINT']) delete recipe.env[key];
    return JSON.stringify(canonical(recipe));
  }
  return readFileSync(m.artifacts.recipe.path, 'utf8').split('\n')
    .filter(line => !/^\s*(#|$)/.test(line) && !/^name:/.test(line) && !/^  dockerfile:/.test(line))
    .join('\n');
}
// Only an immutable split-scenario boundary may relocate name-based recipe lookup.
// Commands within either run still compare every effective key, including recipesDir.
export function verifyPredecessorConfig(previous, current) {
  if(sameConfig(previous.effectiveConfig,current.effectiveConfig)) return;
  const split=m=>m.procedureMode==='deterministic-hook' && ['native-resume-900','expiry-restore-300'].includes(m.scenario);
  const withoutRecipes=m=>Object.fromEntries(Object.entries(m.effectiveConfig ?? {}).filter(([key])=>key!=='recipesDir'));
  assert(split(previous) && split(current) && previous.scenario!==current.scenario && sameConfig(withoutRecipes(previous),withoutRecipes(current)), 'predecessor effective CLI configuration mismatch');
  const names=[previous,current].map(m=>{
    const directory=m.effectiveConfig.recipesDir, artifact=m.artifacts.recipe;
    assert(typeof directory==='string' && resolve(directory)===directory, 'predecessor recipe alias directory must be absolute and canonical');
    const recipe=read(artifact.path);
    assert(typeof recipe.name==='string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(recipe.name), 'predecessor recipe alias name invalid');
    const alias=join(directory,recipe.name+'.yaml');
    assert(artifact.path===alias && digest(readFileSync(alias))===artifact.sha256, 'predecessor named recipe alias differs from frozen recipe');
    assert(recipe.maxLifetimeSeconds===scenarioProfile(m.scenario).ttl, 'predecessor recipe alias TTL mismatch');
    return recipe.name;
  });
  assert(names[0]===names[1], 'predecessor relocated recipe name changed');
}
// A final terminate checkpoint may be a sibling snapshot: persist uses a temporary
// index and commit-tree -p HEAD without advancing the agent's HEAD. Preserve the
// phase receipt and admit a separate terminal binding only with protected state.
export function verifyTerminalHandover(proof, {previous, manifestSha256, harness, box, final, last, persist, down, phaseCommit, terminalCommit}) {
  const fail=(ok,message)=>assert(ok,`terminal handover: ${message}`);
  const time=value=>{const n=Date.parse(value);fail(Number.isFinite(n),'invalid timestamp');return n;};
  fail(proof.version===1 && proof.predecessorManifestSha256===manifestSha256 && proof.harness===harness && proof.box===box,'predecessor binding mismatch');
  fail(proof.phaseCheckpoint?.sha===final.git.sha && proof.phaseCheckpoint?.tree===final.git.tree,'historical phase checkpoint changed');
  fail(last.action==='down' && last.box===box && last.after?.info?.state==='terminated','terminal cleanup absent');
  for(const [attempt,operation] of [[persist,'persist'],[down,'down']]) {
    fail(attempt.binary===previous.cli && attempt.exit===0 && JSON.stringify(attempt.args)===JSON.stringify(['devbox',operation,box,...(operation==='persist'?['--json']:[])]),'wrong or failed cleanup command');
    fail(time(attempt.startedAt)>=time(final.at) && time(attempt.finishedAt)>=time(attempt.startedAt) && time(attempt.finishedAt)<=time(last.at),'cleanup ordering mismatch');
  }
  fail(time(down.startedAt)>=time(persist.finishedAt),'down before persistence');
  const persisted=JSON.parse(persist.stdout);
  fail(persisted.ok===true && persisted.sessionArchived===true && JSON.stringify(persisted.branches)===JSON.stringify([`fellowship-dev/pylot-devboxes:devbox/${box}`]),'successful postphase persistence absent');
  const native=proof.protectedState, state=native?.state;
  fail(state?.devboxId===box && state.harness===harness && state.sessionId===final.session,'protected session mismatch');
  fail(Object.keys(state.commits??{}).join(',')==='pylot-devboxes' && /^[a-f0-9]{40}$/.test(state.commits['pylot-devboxes']),'protected repository commit mismatch');
  fail(native.stateSha256===digest(JSON.stringify(state)) && native.stateObject?.ContentLength===Buffer.byteLength(JSON.stringify(state)),'protected state bytes mismatch');
  const sha=state.commits['pylot-devboxes'];
  fail(sha!==final.git.sha,'terminal supplement must identify a distinct snapshot');
  fail(time(state.savedAt)>=time(persisted.at) && time(state.savedAt)<=time(last.at) && time(native.readAt)>=time(last.at),'stale or out-of-order protected state');
  const stateObject=native.stateObject, archive=native.sessionArchiveObject;
  fail(typeof stateObject?.bucket==='string' && stateObject.bucket===previous.effectiveConfig.bucket && archive?.bucket===stateObject.bucket,'protected bucket mismatch');
  for(const [object,file] of [[stateObject,'state.json'],[archive,'session.tgz']]) {
    fail(object.key===`sessions/${box}/${file}` && object.ContentLength>0 && typeof object.ETag==='string' && object.ETag.length>0,'protected object missing or foreign');
    fail(time(object.LastModified)>=Math.floor(time(state.savedAt)/1000)*1000 && time(object.LastModified)<=time(native.readAt),'stale protected object');
  }
  fail(Math.abs(time(stateObject.LastModified)-time(archive.LastModified))<=1000,'state/archive publication mismatch');
  for(const [commit,expected] of [[phaseCommit,final.git.sha],[terminalCommit,sha]])
    fail(commit.sha===expected && commit.tree===final.git.tree && commit.subject==='devbox checkpoint' && /^[a-f0-9]{40}$/.test(commit.parents),'snapshot commit identity mismatch');
  fail(phaseCommit.parents===terminalCommit.parents,'snapshots do not have the same single parent');
  return {sha,tree:final.git.tree};
}
export function terminalCommitRead(dir, sha, objectDir=dir) {
  const output=successful(capture(dir,'git',['-C',join(objectDir,'git'),'show','-s','--format=%H%n%T%n%P%n%s',sha])).trim().split('\n');
  assert(output.length===4,'invalid snapshot commit facts');
  return Object.fromEntries(['sha','tree','parents','subject'].map((key,i)=>[key,output[i]]));
}
// A failed initial trial can own the only recoverable native conversation while
// having no workspace checkpoint. This is custody, never a qualified predecessor.
export function verifyCustodySource(proof, {previous, current, manifestSha256, journalSha256, entries, upAttempt, failedTurn, hold, downAttempt, protectedState, authProof, live, now=Date.now()}) {
  const fail=(ok,message)=>assert(ok,`custody source: ${message}`);
  const time=value=>{const n=Date.parse(value);fail(Number.isFinite(n),'invalid timestamp');return n;};
  const box=proof.box, session=proof.session;
  fail(proof.version===1 && proof.kind==='failed-initial-empty-workspace' && proof.sourceQualified===false && proof.harness==='codex' && fullBoxId.test(box) && typeof session==='string' && session.length>0,'explicit unqualified Codex custody required');
  fail(!('checkpoint' in proof) && !('predecessor' in proof),'functional checkpoint claim forbidden');
  fail(proof.previousManifestSha256===manifestSha256 && proof.previousJournalSha256===journalSha256,'historical evidence changed');
  fail(previous.scenario==='native-resume-900' && current.scenario==='native-resume-900' && previous.procedureMode==='deterministic-hook' && current.procedureMode==='deterministic-hook','native900 deterministic source required');
  fail(previous.candidate===current.candidate && previous.cli===current.cli && previous.cliSha256===current.cliSha256,'candidate/CLI changed');
  fail(proof.target?.candidate===current.candidate && proof.target.cliSha256===current.cliSha256,'target identity mismatch');
  for(const name of ['package','stack','dockerfile','recipe']) fail(proof.target.artifacts?.[name]===current.artifacts[name].sha256,`target ${name} mismatch`);
  const configs=m=>Object.fromEntries(Object.entries(m.effectiveConfig).filter(([key])=>key!=='recipesDir'));
  fail(sameConfig(configs(previous),configs(current)),'effective configuration changed');
  for(const name of ['script','hook']) fail(previous.security[name].sha256===current.security[name].sha256,'security protocol changed');
  const up=entries.filter(e=>e.action==='up'), last=entries.at(-1);
  fail(up.length===1 && up[0].box===box && !up[0].predecessor && !up[0].custodySource && ownsBox(entries,box),'original source ownership missing');
  fail(!entries.some(e=>e.phase || e.control || ['resume','resume-ack','checkpoint-deficit'].includes(e.action)),'source has functional/restore history');
  fail(last?.action==='down' && last.box===box && last.after?.info?.state==='terminated','terminal cleanup absent');
  fail(upAttempt.id===up[0].attempt && upAttempt.binary===previous.cli && upAttempt.exit===0 && JSON.stringify(upAttempt.args)===JSON.stringify(['devbox','up',previous.artifacts.recipe.path,'--harness','codex','--direct','--wait']) && upAttempt.stdout.trim()===box,'original create acknowledgement mismatch');
  fail(hold.result==='HOLD' && hold.stage==='initial' && hold.automaticRetry===false && hold.automaticCleanup===false && JSON.stringify(hold.boxes)===JSON.stringify([box]),'original failed initial HOLD missing');
  fail(failedTurn.binary===previous.cli && failedTurn.exit===0 && failedTurn.args?.length===5 && failedTurn.args[0]==='devbox' && failedTurn.args[1]==='turn' && failedTurn.args[2]===box && failedTurn.args[4]==='--json','original failed native turn capture missing');
  const turn=JSON.parse(failedTurn.stdout);
  fail(turn.id===failedTurn.args[3] && turn.sessionId===session && ['done','failed'].includes(turn.status) && turn.events?.some(e=>e.type==='tool_result' && e.isError===true),'native failed tool/session proof missing');
  const uses=turn.events.filter(e=>e.type==='tool_use'), results=turn.events.filter(e=>e.type==='tool_result');
  fail(uses.length===1 && results.length===1 && uses[0].input?.command===`/bin/sh -lc 'git rev-parse HEAD && ${phaseCommand('native-resume-900','initial')}'` && results[0].id===uses[0].id && results[0].isError===true && results[0].output===`${previous.candidate}\n/bin/sh: 1: node: not found\n`,'source is not the exact read-only login toolchain failure');
  fail(time(failedTurn.startedAt)>=time(up[0].at) && time(failedTurn.finishedAt)>=time(failedTurn.startedAt) && time(failedTurn.finishedAt)<=time(hold.at),'failed turn ordering mismatch');
  fail(downAttempt.binary===previous.cli && downAttempt.exit===0 && JSON.stringify(downAttempt.args)===JSON.stringify(['devbox','down',box]),'original successful down missing');
  fail(time(downAttempt.startedAt)>=time(hold.at) && time(downAttempt.finishedAt)>=time(downAttempt.startedAt) && time(downAttempt.finishedAt)<=time(last.at),'down ordering mismatch');
  const state=protectedState.state;
  fail(state?.devboxId===box && state.harness==='codex' && state.sessionId===session && state.commits && typeof state.commits==='object' && !Array.isArray(state.commits) && Object.keys(state.commits).length===0,'empty protected workspace/session required');
  fail(protectedState.stateSha256===digest(JSON.stringify(state)) && protectedState.stateObject?.ContentLength===Buffer.byteLength(JSON.stringify(state)),'protected state bytes mismatch');
  fail(time(state.savedAt)>=time(downAttempt.startedAt) && time(state.savedAt)<=time(last.at) && time(protectedState.readAt)>=time(last.at) && time(protectedState.readAt)<=now,'protected state ordering mismatch');
  for(const [name,file] of [['stateObject','state.json'],['sessionArchiveObject','session.tgz']]) {
    const obj=protectedState[name];
    fail(obj?.bucket===previous.effectiveConfig.bucket && obj.key===`sessions/${box}/${file}` && obj.ContentLength>0 && typeof obj.ETag==='string' && obj.ETag.length>0,'protected object missing or foreign');
    fail(time(obj.LastModified)>=Math.floor(time(state.savedAt)/1000)*1000 && time(obj.LastModified)<=time(protectedState.readAt),'protected object stale');
  }
  fail(Math.abs(time(protectedState.stateObject.LastModified)-time(protectedState.sessionArchiveObject.LastModified))<=1000,'archive/state mismatch');
  fail(authProof.box===box && authProof.casOwner===box && authProof.harness==='codex' && authProof.recoverable===true && authProof.sameDedicatedBinding===true && Number.isSafeInteger(authProof.generation) && authProof.generation>=1,'protected auth custody mismatch');
  fail(time(authProof.readAt)>=time(last.at) && time(authProof.readAt)<=now && time(authProof.expiresAt)>time(authProof.readAt),'historical auth proof stale');
  for(const key of ['devboxId','providerId','createdAt','expiresAt','harness','recipe']) fail(live?.[key]===last.after.info[key] && live[key]!==undefined,'native provider incarnation changed');
  fail(live.devboxId===box && live.state==='terminated' && live.harness==='codex','native credential writer still live or foreign');
  return {box,session,sourceQualified:false,manifestSha256,journalSha256};
}

// This separate kind preserves real work from an unqualified initial turn. It
// never upgrades the source ledger to a phase or accepts a native900 result.
export function verifyCheckpointCustodySource(proof, c) {
  const fail=(ok,message)=>assert(ok,`checkpoint custody: ${message}`);
  const time=v=>{const n=Date.parse(v);fail(Number.isFinite(n),'invalid timestamp');return n;};
  const {previous,current,entries,upAttempt,failedTurn,hold,parserError,parserExit,persistAttempt,downAttempt,terminalStatus,terminalStatusExit,cleanupDispatch,cleanupExit,cleanupError,protectedState,authProof,git,live}=c;
  const now=c.now??Date.now(),box=proof.box,session=proof.session,w=proof.workspace;
  fail(proof.version===1 && proof.kind==='failed-initial-checkpoint-workspace' && proof.sourceQualified===false && proof.harness==='codex' && fullBoxId.test(box) && session,'explicit unqualified checkpoint custody required');
  fail(!proof.predecessor && !proof.checkpoint,'qualified predecessor/checkpoint claim forbidden');
  fail(proof.previousManifestSha256===c.manifestSha256 && proof.previousJournalSha256===c.journalSha256,'historical evidence changed');
  fail(previous.scenario===current.scenario && current.scenario==='native-resume-900' && previous.procedureMode===current.procedureMode && current.procedureMode==='deterministic-hook','wrong scenario');
  fail(previous.candidate===current.candidate && previous.cli===current.cli && previous.cliSha256===current.cliSha256 && proof.target?.candidate===current.candidate && proof.target.cliSha256===current.cliSha256,'candidate/CLI mismatch');
  for(const n of ['package','stack','dockerfile','recipe']) fail(proof.target.artifacts?.[n]===current.artifacts[n].sha256,'target artifact changed');
  for(const n of ['package','stack','dockerfile']) fail(previous.artifacts[n].sha256===current.artifacts[n].sha256,'source artifact changed');
  const config=m=>Object.fromEntries(Object.entries(m.effectiveConfig).filter(([k])=>k!=='recipesDir'));
  fail(sameConfig(config(previous),config(current)),'configuration changed');
  for(const n of ['script','hook']) fail(previous.security[n].sha256===current.security[n].sha256,'security changed');
  const ups=entries.filter(e=>e.action==='up'),up=ups[0],security=entries.filter(e=>e.action==='security-proof');
  fail(ups.length===1 && up.box===box && !up.predecessor && up.custodySource?.sourceQualified===false && JSON.stringify(up.custodySource.receipt)===JSON.stringify(previous.custodySource),'original custody ACK missing');
  fail(entries.every(e=>['up','security-proof'].includes(e.action)) && security.length===1 && security[0].box===box,'unexpected phase/control/lifecycle history');
  fail(upAttempt.id===up.attempt && upAttempt.binary===previous.cli && upAttempt.exit===0 && upAttempt.stdout.trim()===box && JSON.stringify(upAttempt.args)===JSON.stringify(['devbox','up',previous.artifacts.recipe.path,'--harness','codex','--direct','--restore-from',up.custodySource.box,'--wait']),'original create mismatch');
  fail(hold.result==='HOLD' && hold.stage==='initial' && hold.automaticRetry===false && hold.automaticCleanup===false && JSON.stringify(hold.boxes)===JSON.stringify([box]),'original HOLD missing');
  const child=hold.children?.filter(x=>x.label==='initial');
  fail(child?.length===1 && child[0].exit===1 && proof.parserError.path===child[0].stem+'.stderr' && proof.parserExit.path===child[0].stem+'.exit.json' && parserExit.exit===1 && parserError==='required real command not executed exactly once\n','not exact parser-only failure');
  const turn=JSON.parse(failedTurn.stdout);
  fail(failedTurn.binary===previous.cli && failedTurn.exit===0 && JSON.stringify(failedTurn.args)===JSON.stringify(['devbox','turn',box,turn.id,'--json']) && turn.prompt===initialPrompt(previous,'codex'),'original initial turn mismatch');
  verifyTurn(turn,{session,command:phaseCommand(previous.scenario,'initial'),initialCandidate:previous.candidate});
  const originalCommand=`/bin/sh -c ${quote(`git rev-parse HEAD && ${phaseCommand(previous.scenario,'initial')}`)}`;
  const originalTool=turn.events.find(e=>e.type==='tool_use' && e.input?.command===originalCommand);
  fail(originalTool && turn.events.some(e=>e.type==='tool_result' && e.id===originalTool.id && /^# tests 8\r?$/m.test(e.output??'')),'original nonlogin HEAD/eight-test proof missing');
  fail(time(failedTurn.startedAt)>=time(security[0].at) && time(failedTurn.finishedAt)>=time(failedTurn.startedAt) && time(parserExit.at)>=time(failedTurn.finishedAt) && time(hold.at)>=time(parserExit.at),'initial ordering mismatch');
  for(const [a,op]of [[persistAttempt,'persist'],[downAttempt,'down']]) fail(a.binary===previous.cli && a.exit===0 && JSON.stringify(a.args)===JSON.stringify(['devbox',op,box,...(op==='persist'?['--json']:[])]) && time(a.startedAt)>=time(hold.at) && time(a.finishedAt)>=time(a.startedAt),'cleanup capture invalid');
  const persisted=JSON.parse(persistAttempt.stdout);
  fail(persisted.ok===true && persisted.sessionArchived===true && JSON.stringify(persisted.branches)===JSON.stringify([`fellowship-dev/pylot-devboxes:devbox/${box}`]) && time(downAttempt.startedAt)>=time(persistAttempt.finishedAt),'cleanup persistence missing');
  fail(cleanupExit.exit===1 && cleanupError==='cleanup not verified\n' && JSON.stringify(cleanupDispatch.argv.slice(2))===JSON.stringify(['controller','lifecycle','--dir',proof.previousDir,'--harness','codex','--box',box,'--operation','down']) && time(cleanupDispatch.at)>=time(hold.at) && time(cleanupDispatch.at)<=time(persistAttempt.startedAt) && time(cleanupExit.at)>=time(downAttempt.finishedAt),'cleanup controller rejection missing');
  const original=security[0].status.info,terminal=terminalStatus.provider;
  fail(terminalStatusExit.exit===0 && time(terminalStatusExit.at)>=time(downAttempt.finishedAt) && time(terminalStatusExit.at)<=now && terminalStatus.providerName==='lambda-microvm','independent terminal read missing');
  for(const n of ['devboxId','providerId','createdAt','expiresAt','harness','recipe']) fail(original[n]!==undefined && terminal[n]===original[n] && live[n]===original[n],'native incarnation changed');
  fail(terminal.devboxId===box && terminal.state==='terminated' && live.state==='terminated' && live.harness==='codex','native writer still live');
  const state=protectedState.state;
  fail(w && /^[a-f0-9]{40}$/.test(w.sha) && /^[a-f0-9]{40}$/.test(w.tree) && /^[a-f0-9]{40}$/.test(w.parent) && w.fixture===`.release-fixture-${previous.nonce.slice(0,16)}-codex`,'workspace binding missing');
  fail(state?.devboxId===box && state.harness==='codex' && state.sessionId===session && JSON.stringify(state.commits)===JSON.stringify({'pylot-devboxes':w.sha}),'protected workspace/session mismatch');
  fail(protectedState.stateSha256===digest(JSON.stringify(state)) && protectedState.stateObject?.ContentLength===Buffer.byteLength(JSON.stringify(state)),'protected state bytes mismatch');
  fail(time(state.savedAt)>=time(downAttempt.startedAt) && time(state.savedAt)<=time(terminalStatusExit.at) && time(protectedState.readAt)>=time(terminalStatusExit.at) && time(protectedState.readAt)<=now,'protected state ordering mismatch');
  for(const [n,file]of [['stateObject','state.json'],['sessionArchiveObject','session.tgz']]) {
    const o=protectedState[n];fail(o?.bucket===previous.effectiveConfig.bucket && o.key===`sessions/${box}/${file}` && o.ContentLength>0 && typeof o.ETag==='string' && o.ETag.length>0,'protected object missing/foreign');
    fail(time(o.LastModified)>=Math.floor(time(state.savedAt)/1000)*1000 && time(o.LastModified)<=time(protectedState.readAt),'protected object stale');
  }
  fail(Math.abs(time(protectedState.stateObject.LastModified)-time(protectedState.sessionArchiveObject.LastModified))<=1000,'archive/state mismatch');
  fail(authProof.box===box && authProof.casOwner===box && authProof.harness==='codex' && authProof.recoverable===true && authProof.sameDedicatedBinding===true && Number.isSafeInteger(authProof.generation) && authProof.generation>=9 && time(authProof.readAt)>=time(terminalStatusExit.at) && time(authProof.readAt)<=now && time(authProof.expiresAt)>time(authProof.readAt),'terminal auth custody invalid');
  fail(git.sha===w.sha && git.tree===w.tree && git.parents===w.parent && git.subject==='devbox checkpoint' && git.parentTracked==='baseline\n' && git.parentUntracked==='','actual committed/pending work missing');
  verifyFixture(git.files,previous.nonce,undefined,true);
  return {box,session,sourceQualified:false,manifestSha256:c.manifestSha256,journalSha256:c.journalSha256,workspace:w,sourceProviderId:live.providerId};
}
export function checkpointCustodyGit(dir,box,previous) {
  const fixture=`.release-fixture-${previous.nonce.slice(0,16)}-codex`;
  const actual=gitRead(dir,`refs/heads/devbox/${box}`,previous.candidate,fixture,previous.nonce);
  const facts=terminalCommitRead(dir,actual.sha),bare=join(dir,'git'),files={};
  for(const n of ['answer.txt','inherited-tracked.txt','inherited-untracked.txt']) files[n]=successful(capture(dir,'git',['-C',bare,'show',`${actual.sha}:${fixture}/${n}`]));
  assert(/^[a-f0-9]{40}$/.test(facts.parents),'checkpoint requires single actual parent');
  return {...facts,files,parentTracked:successful(capture(dir,'git',['-C',bare,'show',`${facts.parents}:${fixture}/inherited-tracked.txt`])),parentUntracked:successful(capture(dir,'git',['-C',bare,'ls-tree','--name-only',facts.parents,'--',`${fixture}/inherited-untracked.txt`]))};
}
export function preserveCustodyWorkspace(dir,source,sha,newFixture) {
  if(!source?.workspace)return;
  const bare=join(dir,'git');
  successful(capture(dir,'git',['-C',bare,'merge-base','--is-ancestor',source.workspace.sha,sha]));
  const changed=successful(capture(dir,'git',['-C',bare,'diff','--name-only',source.workspace.sha,sha,'--','.',`:(exclude)${newFixture}/**`]));
  assert(changed==='','inherited custody workspace changed outside fresh fixture');
  return {sourceSha:source.workspace.sha,sourceTree:source.workspace.tree,unchangedExceptFixture:true};
}

// Separate recovery boundary for the failed read-only supplement on restored B.
// This grants custody only; neither the old 300 nor the new 900 earns phase credit.
const restoredBKind='failed-expiry300-restored-b-checkpoint';
export function custodyShellWords(text) {
  assert(typeof text==='string' && !/[$`]/.test(text),'unsafe shell expansion');
  const words=[];let word='',started=false,mode='';
  for(let i=0;i<text.length;i++) {
    const ch=text[i];
    if(mode==="'") {if(ch==="'")mode='';else word+=ch;continue;}
    if(mode==='"') {
      if(ch==='"')mode='';
      else if(ch==='\\') {assert(i+1<text.length,'unfinished escape');const n=text[++i];if(n==='"'||n==='\\')word+=n;else if(n!=='\n')word+='\\'+n;}
      else word+=ch;
      continue;
    }
    assert(!/[\n\r;&|<>]/.test(ch),'unquoted shell operator');
    if(ch===' '||ch==='\t') {if(started){words.push(word);word='';started=false;}continue;}
    started=true;
    if(ch==="'"||ch==='"')mode=ch;
    else if(ch==='\\'){assert(i+1<text.length&&!/[\n\r]/.test(text[i+1]),'unsafe unquoted escape');word+=text[++i];}
    else word+=ch;
  }
  assert(!mode,'unfinished quote');if(started)words.push(word);return words;
}
export function restoredBBeforeCommand({box,nonce,sha,tree}) {
  assert(fullBoxId.test(box)&&/^[a-f0-9]{32}$/.test(nonce)&&/^[a-f0-9]{40}$/.test(sha)&&/^[a-f0-9]{40}$/.test(tree),'invalid supplement literals');
  const cfg=`{'box': '${box}', 'nonce': '${nonce}', 'stage': 'B-before', 'sha': '${sha}', 'tree': '${tree}'}`;
  const code=`import json,subprocess,socket,os,time
from pathlib import Path
cfg=${cfg}
os.chdir('/workspace/pylot-devboxes')
def git(*a):return subprocess.check_output(['git',*a],text=True).strip()
def state():return dict(sha=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}'),status=git('status','--porcelain'))
before=state()
if not (before['sha']==cfg['sha'] and before['tree']==cfg['tree'] and before['status']==''):raise RuntimeError('checkpoint mismatch')
result=dict(box=cfg['box'],nonce=cfg['nonce'],stage=cfg['stage'],before=before)
import errno
s=socket.socket();s.settimeout(5)
try:
 s.connect(('127.0.0.1',3000));raise RuntimeError('inherited service unexpectedly listening')
except OSError as e:
 if e.errno!=errno.ECONNREFUSED:raise RuntimeError('not ECONNREFUSED')
 result['port3000']='ECONNREFUSED'
finally:s.close()
after=state()
if before!=after:raise RuntimeError('repository changed')
result['after']=after
print('U45_SUPPLEMENT '+json.dumps(result,sort_keys=True))
`;
  return 'python3 -c '+quote(code);
}
export function verifyRestoredBCustodySource(proof,c) {
  const fail=(ok,message)=>assert(ok,`restored B custody: ${message}`);
  const time=x=>{const n=Date.parse(x);fail(Number.isFinite(n),'invalid timestamp');return n;};
  const {previous,current,entries,hold,binding,turn,failure,failureExit,beforeStatus,postAck,amendment,aState,terminalStatus,protectedState,authProof,processClosure,git,live}=c;
  const box=proof.box,session=proof.session,w=proof.workspace,now=c.now??Date.now();
  fail(proof.version===1&&proof.kind===restoredBKind&&proof.sourceQualified===false&&proof.harness==='codex'&&fullBoxId.test(box)&&session,'explicit unqualified B custody required');
  fail(!proof.predecessor&&!proof.checkpoint,'qualified predecessor forbidden');
  fail(proof.previousManifestSha256===c.manifestSha256&&proof.previousJournalSha256===c.journalSha256,'historical evidence changed');
  fail(previous.scenario==='expiry-restore-300'&&current.scenario==='native-resume-900'&&previous.procedureMode==='deterministic-hook'&&current.procedureMode==='deterministic-hook','wrong scenario');
  fail(previous.candidate===current.candidate&&previous.cli===current.cli&&previous.cliSha256===current.cliSha256&&proof.target?.candidate===current.candidate&&proof.target.cliSha256===current.cliSha256,'candidate/CLI mismatch');
  for(const n of ['package','stack','dockerfile','recipe'])fail(proof.target.artifacts?.[n]===current.artifacts[n].sha256,'target artifact changed');
  for(const n of ['package','stack','dockerfile'])fail(previous.artifacts[n].sha256===current.artifacts[n].sha256,'source artifact changed');
  const config=m=>Object.fromEntries(Object.entries(m.effectiveConfig).filter(([k])=>k!=='recipesDir'));
  fail(sameConfig(config(previous),config(current)),'configuration changed');
  for(const n of ['script','hook'])fail(previous.security[n].sha256===current.security[n].sha256,'security changed');
  fail(entries.length===7,'unexpected history length');
  const [up,security,initial,continued,control,ack,resume]=entries,a=up.box;
  fail(fullBoxId.test(a)&&a!==box&&up.action==='up'&&up.predecessor&&!up.custodySource&&security.action==='security-proof'&&security.box===a,'original transferred A missing');
  fail(initial.phase==='initial'&&continued.phase==='continue'&&control.control==='nonzero-tool'&&[initial,continued,control].every(e=>e.box===a&&e.session===session),'A history mismatch');
  fail([initial,continued].every(e=>e.checkpoint?.ok===true&&e.checkpoint.sessionArchived===true),'A checkpoint missing');
  fail(ack.action==='resume-ack'&&resume.action==='resume'&&ack.box===a&&resume.box===a&&ack.next===box&&resume.next===box&&resume.beforeCap===false,'original B restore missing');
  const original=resume.after.info;
  fail(resume.before.info.state==='terminated'&&original.restoreFrom===a&&original.devboxId===box&&original.providerId!==resume.before.info.providerId,'not actual expired A/B');
  fail(time(resume.before.info.expiresAt)<=time(ack.at)&&time(original.expiresAt)-time(original.createdAt)===300000,'expiry/TTL mismatch');
  fail(hold.result==='HOLD'&&hold.stage==='supplement-B-before'&&hold.automaticRetry===false&&hold.automaticCleanup===false&&JSON.stringify(hold.boxes)===JSON.stringify([a,box].sort()),'original HOLD missing');
  const child=hold.children?.filter(x=>x.label==='supplement-B-before');
  fail(child?.length===1&&child[0].exit===1&&proof.failure.path===child[0].stem+'.stdout'&&proof.failureExit.path===child[0].stem+'.exit.json'&&failureExit.exit===1&&failure.accepted===false&&failure.errorType==='RuntimeError'&&failure.error==='native command differs','not exact parser-only failure');
  fail(time(failureExit.at)>=time(turn.finishedAt)&&time(hold.at)>=time(failureExit.at),'failure ordering');
  fail(binding.box===box&&binding.stage==='B-before'&&binding.session===session&&binding.amendmentSha256===proof.amendment.sha256,'supplement binding mismatch');
  fail(w&&/^[a-f0-9]{40}$/.test(w.sha)&&/^[a-f0-9]{40}$/.test(w.tree)&&w.fixture===`.release-fixture-${previous.nonce.slice(0,16)}-codex`&&binding.checkpoint.sha===w.sha&&binding.checkpoint.tree===w.tree,'workspace binding missing');
  const command=restoredBBeforeCommand({box,nonce:binding.nonce,sha:w.sha,tree:w.tree});
  fail(binding.command===command&&binding.prompt==='Execute exactly this single shell tool command once. Stop on any error. Do not edit repository files, commit, push, repair, inspect credentials, or run other tools. '+command&&turn.prompt===binding.prompt,'unexpected supplement program');
  verifyTurn(turn,{session});
  const uses=turn.events.filter(e=>e.type==='tool_use');fail(uses.length===1&&uses[0].name==='shell','extra tool');
  fail(uses[0].input?.command.startsWith('/bin/sh -c ')&&JSON.stringify(custodyShellWords(uses[0].input.command))===JSON.stringify(['/bin/sh','-c',command]),'supplement command changed');
  const results=turn.events.filter(e=>e.type==='tool_result');fail(results.length===1&&results[0].id===uses[0].id&&results[0].isError===false,'supplement tool failure');
  const lines=results[0].output.trim().split('\n');fail(lines.length===1&&lines[0].startsWith('U45_SUPPLEMENT '),'ambiguous result');
  const result=JSON.parse(lines[0].slice(15)),expected={sha:w.sha,tree:w.tree,status:''};
  fail(result.box===box&&result.nonce===binding.nonce&&result.stage==='B-before'&&result.port3000==='ECONNREFUSED'&&sameConfig(canonical(result.before),canonical(expected))&&sameConfig(canonical(result.after),canonical(expected)),'read-only result mismatch');
  fail(beforeStatus.runtime?.sessionId===session&&beforeStatus.runtime.phase==='ready'&&beforeStatus.runtime.busy===false&&beforeStatus.runtime.turns===0,'B was not untouched before supplement');
  fail(postAck.accepted===true&&postAck.box===box&&postAck.manifestSha256===c.manifestSha256&&['nativeAuthAccepted','providerImageBindingAccepted','zeroNativeTurns','runtimeControlPresent'].every(k=>postAck[k]===true),'B postACK absent');
  fail(amendment.version===1&&amendment.box===box&&amendment.parent===a&&amendment.manifestSha256===c.manifestSha256&&amendment.protectedState?.sha256===proof.aState.sha256,'A/B amendment mismatch');
  fail(aState.state?.devboxId===a&&aState.state.harness==='codex'&&aState.state.sessionId===session&&JSON.stringify(aState.state.commits)===JSON.stringify({'pylot-devboxes':w.sha}),'A inherited checkpoint mismatch');
  for(const observed of [beforeStatus.provider,terminalStatus.provider,live]) {
    for(const k of ['devboxId','providerId','createdAt','expiresAt','harness','recipe','restoreFrom'])fail(original[k]!==undefined&&observed[k]===original[k],'B incarnation changed');
    fail(observed.harnessAccess==='direct','wrong credential route');
  }
  fail(terminalStatus.providerName==='lambda-microvm'&&terminalStatus.provider.state==='terminated'&&live.state==='terminated','native writer live');
  const native=protectedState,state=native.state;
  fail(state?.devboxId===box&&state.harness==='codex'&&state.sessionId===session&&JSON.stringify(state.commits)===JSON.stringify({'pylot-devboxes':w.sha}),'protected session/workspace mismatch');
  fail(native.stateSha256===digest(JSON.stringify(state))&&native.stateObject.ContentLength===Buffer.byteLength(JSON.stringify(state)),'protected state bytes mismatch');
  fail(time(state.savedAt)>=time(turn.finishedAt)&&time(native.readAt)>=time(state.savedAt)&&time(native.readAt)<=now,'stale state');
  for(const [n,file]of [['stateObject','state.json'],['sessionArchiveObject','session.tgz']]) {
    const obj=native[n];fail(obj?.bucket===previous.effectiveConfig.bucket&&obj.key===`sessions/${box}/${file}`&&obj.ContentLength>0&&obj.ETag,'protected object mismatch');
    fail(time(obj.LastModified)>=Math.floor(time(state.savedAt)/1000)*1000&&time(obj.LastModified)<=time(native.readAt),'stale object');
  }
  fail(Math.abs(time(native.stateObject.LastModified)-time(native.sessionArchiveObject.LastModified))<=1000,'archive/state mismatch');
  fail(authProof.box===box&&authProof.casOwner===box&&authProof.harness==='codex'&&authProof.recoverable===true&&authProof.sameDedicatedBinding===true&&Number.isSafeInteger(authProof.generation)&&authProof.generation>=30&&time(authProof.readAt)>=time(state.savedAt)&&time(authProof.readAt)<=now&&time(authProof.expiresAt)>now,'latest auth custody invalid');
  fail(processClosure.checks?.length>=1&&processClosure.checks.every(x=>x.absent===true)&&time(processClosure.readAt)>=time(hold.at)&&time(processClosure.readAt)<=now,'process custody unresolved');
  for(const ch of hold.children.filter(x=>x.exit===null))fail(processClosure.checks.some(x=>x.pids.includes(ch.pid)),'live child closure missing');
  fail(git.sha===w.sha&&git.tree===w.tree&&git.parents===w.parent&&git.subject==='devbox checkpoint'&&git.unchangedOutsideFixture===true,'actual Git workspace mismatch');
  verifyFixture(git.files,previous.nonce,previous.memory,true);
  return {box,session,sourceQualified:false,manifestSha256:c.manifestSha256,journalSha256:c.journalSha256,workspace:w,sourceProviderId:live.providerId};
}
function restoredBCustody(dir,m,proof,previous,previousDir) {
  const scope=securityFreeze(m),oldScope=read(previous.security.scope.path);
  assert(scope.nonce!==oldScope.nonce&&scope.predecessor===proof.box&&scope.checkpoint===proof.workspace?.sha,'fresh restored B scope required');
  const identities=[previous,m].map((item,i)=>{
    const recipe=read(item.artifacts.recipe.path);
    assert(item.artifacts.recipe.path===join(item.effectiveConfig.recipesDir,recipe.name+'.yaml')&&recipe.maxLifetimeSeconds===(i===0?300:900),'restored B recipe TTL mismatch');
    const value=structuredClone(recipe);delete value.maxLifetimeSeconds;
    for(const k of ['QUAL_SECURITY_NONCE','QUAL_SECURITY_PREDECESSOR','QUAL_SECURITY_CHECKPOINT'])delete value.env[k];
    if(value.image)delete value.image.dockerfile;return value;
  });
  assert(sameConfig(canonical(identities[0]),canonical(identities[1])),'restored B recipe identity changed');
  const journal=readFileSync(join(previousDir,'codex.jsonl')),entries=journal.toString().trim().split('\n').map(JSON.parse),documents={};
  for(const name of ['hold','binding','turn','failure','failureExit','beforeStatus','postAck','amendment','aState','terminalStatus','protectedState','authProof','processClosure']) {
    const ref=proof[name];assert(ref?.path&&digest(readFileSync(ref.path))===ref.sha256,'restored B artifact changed: '+name);documents[name]=read(ref.path);
  }
  for(const [name,relative]of [['binding','supplement-B-before/binding.json'],['turn','supplement-B-before/turn.json'],['amendment','supplement-amendment.json']])assert(resolve(proof[name].path)===join(previousDir,relative),'not original restored B artifact');
  assert(resolve(proof.hold.path).startsWith(join(previousDir,'expiry300-driver')+'/'),'not original restored B HOLD');
  securityProof(previousDir,previous,entries);
  const fixture=proof.workspace.fixture,actual=gitRead(dir,`refs/heads/devbox/${proof.box}`,previous.candidate,fixture,previous.nonce,previous.memory),bare=join(dir,'git'),files={};
  for(const n of ['answer.txt','inherited-tracked.txt','inherited-untracked.txt','continuation.txt'])files[n]=successful(capture(dir,'git',['-C',bare,'show',`${actual.sha}:${fixture}/${n}`]));
  const source=entries[0].predecessor?.checkpoint?.sha;assert(/^[a-f0-9]{40}$/.test(source),'A source checkpoint missing');
  successful(capture(dir,'git',['-C',bare,'merge-base','--is-ancestor',source,actual.sha]));
  const changed=successful(capture(dir,'git',['-C',bare,'diff','--name-only',source,actual.sha,'--','.',`:(exclude)${fixture}/**`]));
  const git={...terminalCommitRead(dir,actual.sha),files,unchangedOutsideFixture:changed===''};
  return verifyRestoredBCustodySource(proof,{previous,current:m,manifestSha256:digest(readFileSync(join(previousDir,'manifest.json'))),journalSha256:digest(journal),entries,...documents,git,live:status(dir,m,proof.box).info});
}

const claudeBAfterKind='failed-expiry300-claude-b-after-checkpoint';
// Recover custody from this exact failed program; never accept its missing HTTP proof.
export function claudeBAfterCommand({box,nonce,sha,tree}) {
  assert(fullBoxId.test(box)&&/^[a-f0-9]{32}$/.test(nonce)&&/^[a-f0-9]{40}$/.test(sha)&&/^[a-f0-9]{40}$/.test(tree),'invalid Claude supplement literals');
  const server="const http=require('node:http');const body=JSON.stringify({box:"+JSON.stringify(box)+",nonce:"+JSON.stringify(nonce)+",pid:process.pid,uid:process.getuid(),startedAt:new Date().toISOString()});http.createServer((q,s)=>{s.writeHead(q.url==='/'?200:404,{'content-type':'application/json'});s.end(q.url==='/'?body:'');}).listen(3000,'0.0.0.0');";
  const py=value=>"'"+value.replaceAll('\\','\\\\').replaceAll("'","\\'")+"'";
  const cfg="{'box': "+py(box)+", 'nonce': "+py(nonce)+", 'stage': 'B-after', 'sha': "+py(sha)+", 'tree': "+py(tree)+", 'server': "+py(server)+"}";
  const code=`import json,subprocess,socket,os,time
from pathlib import Path
cfg=CONFIG
os.chdir('/workspace/pylot-devboxes')
def git(*a):return subprocess.check_output(['git',*a],text=True).strip()
def state():return dict(sha=git('rev-parse','HEAD'),tree=git('rev-parse','HEAD^{tree}'),status=git('status','--porcelain'))
before=state()
if not (before['sha']==cfg['sha'] and before['tree']==cfg['tree'] and before['status']==''):raise RuntimeError('checkpoint mismatch')
result=dict(box=cfg['box'],nonce=cfg['nonce'],stage=cfg['stage'],before=before)
ACTION
after=state()
if before!=after:raise RuntimeError('repository changed')
result['after']=after
print('U45_SUPPLEMENT '+json.dumps(result,sort_keys=True))
`.replace('CONFIG',cfg).replace('ACTION',`import shutil
node=shutil.which('node')
if not node or not os.path.isabs(node):raise RuntimeError('native Node unavailable')
directory=Path('/tmp')/('u45-http-'+cfg['nonce']);directory.mkdir(mode=0o700)
script=directory/'server.cjs';script.write_text(cfg['server'])
with (directory/'server.log').open('xb') as log:
 p=subprocess.Popen([node,str(script)],stdin=subprocess.DEVNULL,stdout=log,stderr=log,start_new_session=True,env={'PATH':'/usr/local/bin:/usr/bin:/bin'})
result['pid']=p.pid;result['servicePath']=str(script)`);
  return 'python3 -c '+quote(code);
}
export function verifyClaudeBAfterCustodySource(proof,c) {
  const fail=(ok,message)=>assert(ok,`Claude B-after custody: ${message}`);
  const time=x=>{const n=Date.parse(x);fail(Number.isFinite(n),'invalid timestamp');return n;};
  const {previous,current,entries,hold,binding,turn,failure,failureExit,phaseBTurn,postAck,amendment,aState,parentCleanup,protectedState,nativeTerminal,processClosure,git,live}=c;
  const box=proof.box,session=proof.session,w=proof.workspace,now=c.now??Date.now();
  fail(proof.version===1&&proof.kind===claudeBAfterKind&&proof.sourceQualified===false&&proof.harness==='claude'&&fullBoxId.test(box)&&session,'explicit unqualified B custody required');
  fail(!proof.predecessor&&!proof.checkpoint,'qualified predecessor forbidden');
  fail(proof.previousManifestSha256===c.manifestSha256&&proof.previousJournalSha256===c.journalSha256,'historical evidence changed');
  fail(previous.scenario==='expiry-restore-300'&&current.scenario==='native-resume-900'&&previous.procedureMode==='deterministic-hook'&&current.procedureMode==='deterministic-hook','wrong scenario');
  fail(previous.candidate===current.candidate&&previous.cli===current.cli&&previous.cliSha256===current.cliSha256&&proof.target?.candidate===current.candidate&&proof.target.cliSha256===current.cliSha256,'candidate/CLI mismatch');
  for(const n of ['package','stack','dockerfile','recipe'])fail(proof.target.artifacts?.[n]===current.artifacts[n].sha256,'target artifact changed');
  for(const n of ['package','stack','dockerfile'])fail(previous.artifacts[n].sha256===current.artifacts[n].sha256,'source artifact changed');
  const config=m=>Object.fromEntries(Object.entries(m.effectiveConfig).filter(([k])=>k!=='recipesDir'));
  fail(sameConfig(config(previous),config(current)),'configuration changed');
  for(const n of ['script','hook'])fail(previous.security[n].sha256===current.security[n].sha256,'security changed');
  fail(entries.length===8,'unexpected history length');
  const [up,security,initial,continued,control,ack,resume,phaseB]=entries,a=up.box;
  fail(fullBoxId.test(a)&&a!==box&&up.action==='up'&&up.predecessor&&!up.custodySource&&security.action==='security-proof'&&security.box===a,'original transferred A missing');
  fail(initial.phase==='initial'&&continued.phase==='continue'&&control.control==='nonzero-tool'&&[initial,continued,control].every(e=>e.box===a&&e.session===session),'A history mismatch');
  fail([initial,continued].every(e=>e.checkpoint?.ok===true&&e.checkpoint.sessionArchived===true),'A checkpoint missing');
  fail(ack.action==='resume-ack'&&resume.action==='resume'&&ack.box===a&&resume.box===a&&ack.next===box&&resume.next===box&&resume.beforeCap===false,'original B restore missing');
  const original=resume.after.info;
  fail(previous.build===original.recipe+'@3.0'&&current.build===previous.build,'frozen image3 selector changed');
  const account=/^arn:aws:iam::(\d{12}):role\//.exec(previous.effectiveConfig.executionRoleArn)?.[1];
  fail(account&&previous.effectiveConfig.region&&previous.effectiveConfig.namespace,'image identity configuration missing');
  const imageArn=`arn:aws:lambda:${previous.effectiveConfig.region}:${account}:microvm-image:${previous.effectiveConfig.namespace}-${original.recipe}`;
  fail(resume.before.info.state==='terminated'&&original.restoreFrom===a&&original.devboxId===box&&original.providerId!==resume.before.info.providerId,'not actual expired A/B');
  fail(time(resume.before.info.expiresAt)<=time(ack.at)&&time(original.expiresAt)-time(original.createdAt)===300000,'expiry/TTL mismatch');
  fail(hold.result==='HOLD'&&hold.stage==='supplement-B-after'&&hold.automaticRetry===false&&hold.automaticCleanup===false&&JSON.stringify(hold.boxes)===JSON.stringify([a,box].sort()),'original HOLD missing');
  const child=hold.children?.filter(x=>x.label==='supplement-B-after');
  fail(child?.length===1&&child[0].exit===1&&proof.failure.path===child[0].stem+'.stdout'&&proof.failureExit.path===child[0].stem+'.exit.json'&&failureExit.exit===1&&failure.accepted===false&&failure.errorType==='RuntimeError'&&failure.error==='native command differs','not exact parser-only failure');
  fail(time(failureExit.at)>=time(turn.finishedAt)&&time(hold.at)>=time(failureExit.at),'failure ordering');
  fail(binding.box===box&&binding.stage==='B-after'&&binding.session===session&&binding.amendmentSha256===proof.amendment.sha256,'supplement binding mismatch');
  fail(w&&/^[a-f0-9]{40}$/.test(w.sha)&&/^[a-f0-9]{40}$/.test(w.tree)&&w.fixture===`.release-fixture-${previous.nonce.slice(0,16)}-claude`&&binding.checkpoint.sha===w.sha&&binding.checkpoint.tree===w.tree,'workspace binding missing');
  fail(phaseB.phase==='B'&&phaseB.box===box&&phaseB.session===session&&phaseB.checkpoint?.ok===true&&phaseB.checkpoint.sessionArchived===true&&phaseB.git?.sha===w.sha&&phaseB.git.tree===w.tree,'successful B checkpoint missing');
  fail(phaseBTurn.id===phaseB.turnId&&time(phaseBTurn.finishedAt)<=time(phaseB.at)&&time(phaseB.at)<=time(turn.finishedAt),'B turn ordering mismatch');
  verifyTurn(phaseBTurn,{session,command:phaseCommand(previous.scenario,'B')});
  const command=claudeBAfterCommand({box,nonce:binding.nonce,sha:w.sha,tree:w.tree});
  fail(binding.command===command&&binding.prompt==='Execute exactly this single shell tool command once. Stop on any error. Do not edit repository files, commit, push, repair, inspect credentials, or run other tools. '+command&&turn.prompt===binding.prompt,'unexpected supplement program');
  verifyTurn(turn,{session});
  const uses=turn.events.filter(e=>e.type==='tool_use');fail(uses.length===1&&uses[0].name==='Bash','extra tool');
  // The sole known alteration separates two top-level Python statements.
  // No AST/general shell equivalence is admitted, and this does not qualify the failed stage.
  const observed=command.replace(';directory.mkdir(mode=0o700)','\ndirectory.mkdir(mode=0o700)');
  fail(observed!==command&&uses[0].input?.command===observed,'not exact retained semicolon-to-LF program');
  const results=turn.events.filter(e=>e.type==='tool_result');fail(results.length===1&&results[0].id===uses[0].id&&results[0].name==='Bash'&&results[0].isError===false,'supplement tool failure');
  const lines=results[0].output.trim().split('\n');fail(lines.length===1&&lines[0].startsWith('U45_SUPPLEMENT '),'ambiguous result');
  const result=JSON.parse(lines[0].slice(15)),expected={sha:w.sha,tree:w.tree,status:''};
  fail(result.box===box&&result.nonce===binding.nonce&&result.stage==='B-after'&&Number.isSafeInteger(result.pid)&&result.pid>1&&result.servicePath===`/tmp/u45-http-${binding.nonce}/server.cjs`&&sameConfig(canonical(result.before),canonical(expected))&&sameConfig(canonical(result.after),canonical(expected)),'unchanged workspace result mismatch');
  fail(postAck.accepted===true&&postAck.box===box&&postAck.manifestSha256===c.manifestSha256&&['nativeAuthAccepted','providerImageBindingAccepted','zeroNativeTurns'].every(k=>postAck[k]===true),'B postACK absent');
  fail(postAck.native?.vm?.microvmId===original.providerId&&postAck.native.vm.maximumDurationInSeconds===300&&postAck.native.vm.imageVersion==='3.0'&&postAck.native.vm.imageArn===imageArn&&postAck.authProvenance?.exactApprovedBytes===true,'B native image/auth provenance mismatch');
  fail(amendment.version===1&&amendment.box===box&&amendment.parent===a&&amendment.manifestSha256===c.manifestSha256&&amendment.protectedState?.sha256===proof.aState.sha256,'A/B amendment mismatch');
  fail(aState.state?.devboxId===a&&aState.state.harness==='claude'&&aState.state.sessionId===session&&JSON.stringify(aState.state.commits)===JSON.stringify({'pylot-devboxes':w.sha}),'A inherited checkpoint mismatch');
  for(const observed of [live]) {
    for(const k of ['devboxId','providerId','createdAt','expiresAt','harness','recipe','restoreFrom'])fail(original[k]!==undefined&&observed[k]===original[k],'B incarnation changed');
    fail(observed.harnessAccess==='direct','wrong credential route');
  }
  fail(live.state==='terminated','native writer live');
  fail(parentCleanup.box===box&&parentCleanup.exit===0&&JSON.stringify(parentCleanup.command?.slice(-3))===JSON.stringify(['devbox','down',box])&&parentCleanup.originalJournalUnchanged===true,'exact parent cleanup missing');
  const native=protectedState,state=native.state;
  fail(state?.devboxId===box&&state.harness==='claude'&&state.sessionId===session&&JSON.stringify(state.commits)===JSON.stringify({'pylot-devboxes':w.sha}),'protected session/workspace mismatch');
  fail(native.stateSha256===digest(JSON.stringify(state))&&native.stateObject.ContentLength===Buffer.byteLength(JSON.stringify(state)),'protected state bytes mismatch');
  fail(time(state.savedAt)>=time(turn.finishedAt)&&time(native.readAt)>=time(state.savedAt)&&time(native.readAt)<=now,'stale state');
  for(const [n,file]of [['stateObject','state.json'],['sessionArchiveObject','session.tgz']]) {
    const obj=native[n];fail(obj?.bucket===previous.effectiveConfig.bucket&&obj.key===`sessions/${box}/${file}`&&obj.ContentLength>0&&obj.ETag,'protected object mismatch');
    fail(time(obj.LastModified)>=Math.floor(time(state.savedAt)/1000)*1000&&time(obj.LastModified)<=time(native.readAt),'stale object');
  }
  fail(Math.abs(time(native.stateObject.LastModified)-time(native.sessionArchiveObject.LastModified))<=1000,'archive/state mismatch');
  fail(nativeTerminal.native?.microvmId===original.providerId&&nativeTerminal.native.state==='TERMINATED'&&nativeTerminal.native.maximumDurationInSeconds===300&&nativeTerminal.native.imageVersion==='3.0'&&nativeTerminal.native.imageArn===imageArn&&time(nativeTerminal.native.terminatedAt)>=time(turn.finishedAt)&&time(nativeTerminal.readAt)>=time(nativeTerminal.native.terminatedAt)&&time(nativeTerminal.readAt)<=now,'native terminal custody invalid');
  fail(processClosure.checks?.length>=1&&processClosure.checks.every(x=>x.absent===true)&&time(processClosure.readAt)>=time(hold.at)&&time(processClosure.readAt)<=now,'process custody unresolved');
  for(const ch of hold.children.filter(x=>x.exit===null))fail(processClosure.checks.some(x=>x.pids.includes(ch.pid)),'live child closure missing');
  fail(git.sha===w.sha&&git.tree===w.tree&&git.parents===w.parent&&git.subject==='devbox checkpoint'&&git.unchangedOutsideFixture===true,'actual Git workspace mismatch');
  verifyFixture(git.files,previous.nonce,previous.memory,true);
  return {box,session,sourceQualified:false,manifestSha256:c.manifestSha256,journalSha256:c.journalSha256,workspace:w,sourceProviderId:live.providerId};
}
function claudeBAfterCustody(dir,m,proof,previous,previousDir) {
  const scope=securityFreeze(m),oldScope=read(previous.security.scope.path);
  assert(scope.nonce!==oldScope.nonce&&scope.predecessor===proof.box&&scope.checkpoint===proof.workspace?.sha,'fresh Claude B-after scope required');
  const identities=[previous,m].map((item,i)=>{
    const recipe=read(item.artifacts.recipe.path);
    assert(item.artifacts.recipe.path===join(item.effectiveConfig.recipesDir,recipe.name+'.yaml')&&recipe.maxLifetimeSeconds===(i===0?300:900),'Claude B-after recipe TTL mismatch');
    const value=structuredClone(recipe);delete value.maxLifetimeSeconds;
    for(const k of ['QUAL_SECURITY_NONCE','QUAL_SECURITY_PREDECESSOR','QUAL_SECURITY_CHECKPOINT'])delete value.env[k];
    if(value.image)delete value.image.dockerfile;return value;
  });
  assert(sameConfig(canonical(identities[0]),canonical(identities[1])),'Claude B-after recipe identity changed');
  const journal=readFileSync(join(previousDir,'claude.jsonl')),entries=journal.toString().trim().split('\n').map(JSON.parse),documents={};
  for(const name of ['hold','binding','turn','failure','failureExit','phaseBTurn','postAck','amendment','aState','parentCleanup','protectedState','nativeTerminal','processClosure']) {
    const ref=proof[name];assert(ref?.path&&digest(readFileSync(ref.path))===ref.sha256,'Claude B-after artifact changed: '+name);documents[name]=read(ref.path);
  }
  for(const [name,relative]of [['binding','supplement-B-after/binding.json'],['turn','supplement-B-after/turn.json'],['amendment','supplement-amendment.json']])assert(resolve(proof[name].path)===join(previousDir,relative),'not original Claude B-after artifact');
  const phase=entries.at(-1),attempt=documents.phaseBTurn;
  assert(fullBoxId.test(attempt.id)&&resolve(proof.phaseBTurn.path)===join(previousDir,`attempt-${attempt.id}.json`)&&attempt.exit===0&&attempt.args?.[1]==='turn'&&attempt.args[3]===phase.turnId,'B turn not original capture');
  documents.phaseBTurn=JSON.parse(attempt.stdout);
  for(const item of documents.processClosure.checks) {
    assert(item.source?.path&&digest(readFileSync(item.source.path))===item.source.sha256,'helper census changed');
    const census=read(item.source.path);assert(census.matchingProcesses?.length===0&&census.unansweredRequests?.length===0,'helper or mailbox unresolved');
  }
  assert(resolve(proof.hold.path).startsWith(join(previousDir,'expiry300-driver')+'/'),'not original Claude B-after HOLD');
  securityProof(previousDir,previous,entries);
  const fixture=proof.workspace.fixture,actual=gitRead(dir,`refs/heads/devbox/${proof.box}`,previous.candidate,fixture,previous.nonce,previous.memory),bare=join(dir,'git'),files={};
  for(const n of ['answer.txt','inherited-tracked.txt','inherited-untracked.txt','continuation.txt'])files[n]=successful(capture(dir,'git',['-C',bare,'show',`${actual.sha}:${fixture}/${n}`]));
  const source=entries[0].predecessor?.checkpoint?.sha;assert(/^[a-f0-9]{40}$/.test(source),'A source checkpoint missing');
  successful(capture(dir,'git',['-C',bare,'merge-base','--is-ancestor',source,actual.sha]));
  const changed=successful(capture(dir,'git',['-C',bare,'diff','--name-only',source,actual.sha,'--','.',`:(exclude)${fixture}/**`]));
  const git={...terminalCommitRead(dir,actual.sha),files,unchangedOutsideFixture:changed===''};
  return verifyClaudeBAfterCustodySource(proof,{previous,current:m,manifestSha256:digest(readFileSync(join(previousDir,'manifest.json'))),journalSha256:digest(journal),entries,...documents,git,live:status(dir,m,proof.box).info});
}

function custodySource(dir,m,harness,box,previousDir) {
  assert(m.custodySource && previousDir!==dir,'explicit independent custody required');
  const proof=read(m.custodySource.path), previous=frozenManifest(previousDir);
  assert(proof.box===box && proof.previousDir===previousDir,'custody source directory/box mismatch');
  if(proof.kind===claudeBAfterKind) {assert(harness==='claude','Claude custody harness mismatch');return {...claudeBAfterCustody(dir,m,proof,previous,previousDir),dir:previousDir,receipt:m.custodySource};}
  assert(harness==='codex','explicit independent Codex custody required');
  if(proof.kind===restoredBKind)return {...restoredBCustody(dir,m,proof,previous,previousDir),dir:previousDir,receipt:m.custodySource};
  const scope=securityFreeze(m), checkpoint=proof.kind==='failed-initial-checkpoint-workspace';
  assert(scope.nonce!==read(previous.security.scope.path).nonce && (checkpoint ? scope.predecessor===box && scope.checkpoint===proof.workspace?.sha : !scope.predecessor && !scope.checkpoint),'custody requires exact fresh security challenge');
  const recipes=[previous,m].map(item=>{
    const recipe=read(item.artifacts.recipe.path);
    assert(item.artifacts.recipe.path===join(item.effectiveConfig.recipesDir,recipe.name+'.yaml') && recipe.maxLifetimeSeconds===900,'custody recipe alias/TTL mismatch');
    const identity=structuredClone(recipe);delete identity.env.QUAL_SECURITY_NONCE;
    if(checkpoint) {delete identity.env.QUAL_SECURITY_PREDECESSOR;delete identity.env.QUAL_SECURITY_CHECKPOINT;}
    if(identity.image) delete identity.image.dockerfile;
    return identity;
  });
  assert(JSON.stringify(canonical(recipes[0]))===JSON.stringify(canonical(recipes[1])),'custody recipe route/repository/resources changed');
  const journal=readFileSync(join(previousDir,`${harness}.jsonl`));
  const entries=journal.toString().trim().split('\n').map(JSON.parse), documents={};
  for(const name of ['upAttempt','failedTurn','hold','downAttempt','protectedState','authProof',...(checkpoint?['parserError','parserExit','persistAttempt','terminalStatus','terminalStatusExit','cleanupDispatch','cleanupExit','cleanupError']:[])]) {
    const ref=proof[name];assert(ref?.path && digest(readFileSync(ref.path))===ref.sha256,'custody artifact changed');
    documents[name]=['parserError','cleanupError'].includes(name)?readFileSync(ref.path,'utf8'):read(ref.path);
    if(['upAttempt','failedTurn','downAttempt','persistAttempt'].includes(name)) assert(fullBoxId.test(documents[name].id) && digest(readFileSync(join(previousDir,`attempt-${documents[name].id}.json`)))===ref.sha256,'custody attempt not original source evidence');
  }
  assert(resolve(proof.hold.path).startsWith(join(previousDir,'native900-driver')+'/'),'custody HOLD not original source evidence');
  if(checkpoint) securityProof(previousDir,previous,entries);
  const verifier=checkpoint?verifyCheckpointCustodySource:verifyCustodySource;
  const verified=verifier(proof,{...(checkpoint?{git:checkpointCustodyGit(dir,box,previous)}:{}),previous,current:m,manifestSha256:digest(readFileSync(join(previousDir,'manifest.json'))),journalSha256:digest(journal),entries,...documents,live:status(dir,m,box).info});
  return {...verified,dir:previousDir,receipt:m.custodySource};
}
function predecessor(dir, m, harness, box, previousDir) {
  assert(fullBoxId.test(box), 'full predecessor ID required');
  assert(previousDir !== dir, 'independent previous directory required');
  const previous = frozenManifest(previousDir);
  verifyPredecessorConfig(previous,m);
  assert(previous.candidate === m.candidate && previous.cliSha256 === m.cliSha256 && previous.cli === m.cli, 'predecessor candidate/CLI identity mismatch');
  for (const name of ['package', 'stack', 'dockerfile']) assert(previous.artifacts[name].sha256 === m.artifacts[name].sha256, `predecessor ${name} identity mismatch`);
  assert(recipeIdentity(previous) === recipeIdentity(m), 'predecessor recipe repository/route/harness/configuration mismatch');
  const entries = readFileSync(join(previousDir, `${harness}.jsonl`), 'utf8').trim().split('\n').map(JSON.parse);
  assert(ownsBox(entries, box), 'unowned predecessor');
  assert(!entries.some(e => e.action === 'checkpoint-deficit'), 'predecessor checkpoint deficit');
  const final = entries.filter(e => e.phase).at(-1);
  assert(final?.box === box && final.phase === scenarioProfile(previous.scenario).phases.at(-1), 'predecessor is not final successful trial endpoint');
  assert(final.session && final.git?.sha && final.git?.tree && final.checkpoint?.ok === true && final.checkpoint.sessionArchived === true, 'predecessor final checkpoint/session incomplete');
  const last = entries.at(-1);
  assert(last?.action === 'down' && last.box === box && last.after?.info?.state === 'terminated', 'predecessor final cleanup missing');
  if(m.scenario) {
    assert(previous.scenario && previous.scenario !== m.scenario && previous.procedureMode==='deterministic-hook','transfer must alternate split scenarios');
    for(const name of ['script','hook']) assert(previous.security[name].sha256===m.security[name].sha256, 'predecessor security artifact changed');
    const scope=securityFreeze(m);
    assert(scope.predecessor===box,'frozen predecessor mismatch');
    for(const phase of scenarioProfile(previous.scenario).phases) assert(entries.some(e=>e.phase===phase),'predecessor missing phase');
    assert(entries.some(e=>e.control==='nonzero-tool'),'predecessor missing nonzero control');
    securityProof(previousDir,previous,entries);
    if(previous.scenario==='native-resume-900') resumeHttpProof(previousDir,previous,entries);
    const actual=gitRead(dir,`refs/heads/devbox/${box}`,m.candidate,`.release-fixture-${previous.nonce.slice(0,16)}-${harness}`,previous.nonce,previous.memory);
    let selected=final.git;
    if(m.terminalHandover) {
      const proof=read(m.terminalHandover.path);
      const attempts={};
      for(const name of ['persistAttempt','downAttempt']) {
        const artifact=proof[name];
        assert(artifact?.path && digest(readFileSync(artifact.path))===artifact.sha256,'terminal attempt artifact changed');
        attempts[name]=read(artifact.path);
        assert(fullBoxId.test(attempts[name].id) && digest(readFileSync(join(previousDir,`attempt-${attempts[name].id}.json`)))===artifact.sha256,'terminal cleanup attempt is not original predecessor evidence');
      }
      selected=verifyTerminalHandover(proof,{previous,manifestSha256:digest(readFileSync(join(previousDir,'manifest.json'))),harness,box,final,last,persist:attempts.persistAttempt,down:attempts.downAttempt,phaseCommit:terminalCommitRead(dir,final.git.sha,previousDir),terminalCommit:terminalCommitRead(dir,actual.sha)});
    }
    assert(scope.checkpoint===selected.sha,'frozen predecessor/checkpoint mismatch');
    assert(actual.sha===selected.sha && actual.tree===selected.tree,'predecessor checkpoint remote drift');
    final.selectedCheckpoint=selected;
  }
  const live = status(dir, m, box).info;
  assert(live.harness === harness && live.recipe && live.providerId, 'predecessor live harness/recipe identity mismatch');
  assert(live.state === 'terminated', 'predecessor native credential writer still live');
  if(m.terminalHandover) for(const key of ['devboxId','providerId','createdAt','expiresAt','harness','recipe']) assert(live[key]===last.after.info[key],'terminal predecessor provider incarnation changed');
  return {dir:previousDir, box, session:final.session, checkpoint:final.selectedCheckpoint ?? final.git, ...(m.terminalHandover ? {phaseCheckpoint:final.git,terminalHandover:m.terminalHandover} : {}), manifestSha256:digest(readFileSync(join(previousDir, 'manifest.json')))};
}
export async function main(args) {
  const [action] = args;
  const buildArgs=args.filter(value=>value==='--build' || value.startsWith('--build='));
  assert(!buildArgs.length || (action==='init' && buildArgs.length===1 && buildArgs[0]==='--build'), 'build selector must be specified once at init as --build <recipe@imageVersion>');
  const dir = resolve(arg(args, 'dir'));
  if (action === 'init') {
    assert(!existsSync(dir), 'evidence directory already exists; retain it and use a new run');
    const candidate = arg(args, 'candidate');
    assert(/^[a-f0-9]{40}$/.test(candidate), 'candidate must be full frozen Git SHA');
    const budget = Number(arg(args, 'budget-usd'));
    assert(Number.isFinite(budget) && budget > 0, 'explicit approved cash ceiling required');
    const lane = arg(args, 'lane');
    assert(lane === 'short', 'qualification lane must be short');
    const binary = resolve(arg(args, 'cli'));
    const recipe = resolve(arg(args, 'recipe'));
    const recipeText = readFileSync(recipe, 'utf8');
    const scenarioIndex=args.indexOf('--scenario');
    const scenario=scenarioIndex < 0 ? undefined : arg(args,'scenario');
    scenarioProfile(scenario);
    const modeIndex=args.indexOf('--procedure-mode');
    const procedureMode=modeIndex < 0 ? 'native-tool' : args[modeIndex+1];
    assert(['native-tool','deterministic-hook'].includes(procedureMode), 'unknown procedure mode');
    if(scenario) assert(procedureMode === 'deterministic-hook', 'split scenarios require deterministic security');
    const build=buildArgs.length ? arg(args,'build') : undefined;
    if(build!==undefined) validateBuildSelection(build,procedureMode,recipe,scenario);
    if (procedureMode === 'native-tool') { qualificationRecipe(recipeText,scenario);
    assert(new RegExp(`^    ref: ${candidate}\\s*$`, 'm').test(recipeText), 'recipe does not pin frozen candidate');
    assert((recipeText.match(/^  - repo:/gm) ?? []).length === 1 && /^  - repo: fellowship-dev\/pylot-devboxes\s*$/m.test(recipeText), 'recipe must contain exactly the candidate repository'); }
    const artifacts = Object.fromEntries(['package', 'stack'].map(name => {const path = resolve(arg(args, name)); return [name, {path, sha256:digest(readFileSync(path))}];}));
    const dockerfile = resolve(arg(args, 'dockerfile'));
    artifacts.dockerfile = {path:dockerfile,sha256:digest(readFileSync(dockerfile))};
    artifacts.recipe = {path:recipe,sha256:digest(readFileSync(recipe))};
    const security=procedureMode === 'deterministic-hook' ? Object.fromEntries(['scope','script','hook'].map(name=>{const path=resolve(arg(args,'security-'+name));return [name,{path,sha256:digest(readFileSync(path))}];})) : undefined;
    if(security) securityFreeze({candidate,artifacts,security,procedureMode,scenario});
    const terminalHandover=args.includes('--terminal-handover') ? (()=>{assert(scenario && security,'terminal handover requires split security');const path=resolve(arg(args,'terminal-handover'));return {path,sha256:digest(readFileSync(path))};})() : undefined;
    const custody=args.includes('--custody-source') ? (()=>{assert(scenario==='native-resume-900' && security && !terminalHandover,'custody requires native900 fresh security without terminal handover');const scope=read(security.scope.path);const path=resolve(arg(args,'custody-source'));const proof=read(path);assert(proof.sourceQualified===false && ['failed-initial-empty-workspace','failed-initial-checkpoint-workspace',restoredBKind,claudeBAfterKind].includes(proof.kind),'explicit unqualified custody required');assert(['failed-initial-checkpoint-workspace',restoredBKind,claudeBAfterKind].includes(proof.kind) ? scope.predecessor===proof.box && scope.checkpoint===proof.workspace?.sha : !scope.predecessor && !scope.checkpoint,'custody scope mismatch');return {path,sha256:digest(readFileSync(path))};})() : undefined;
    mkdirSync(dir, { mode: 0o700 });
    const config = effectiveConfig(dir, binary, { ...process.env, NO_COLOR: '1' });
    if(build!==undefined) validateBuildSelection(build,procedureMode,recipe,scenario,config);
    save(join(dir, 'manifest.json'), { candidate, artifacts, procedureMode, ...(build!==undefined ? {build} : {}), ...(custody ? {custodySource:custody} : {}), ...(terminalHandover ? {terminalHandover} : {}), ...(scenario ? {scenario} : {}), ...(security ? {security} : {}), effectiveConfig: config, cli: binary, cliSha256: digest(readFileSync(binary)), owner: arg(args, 'owner'), budgetUsd: budget, lane, nonce: randomBytes(32).toString('hex'), memory: randomBytes(24).toString('hex'), createdAt: new Date().toISOString() });
    if(security) save(join(dir,'manifest.sha256'),digest(readFileSync(join(dir,'manifest.json'))));
    return;
  }
  const m = frozenManifest(dir);
  if (action === 'check') {
    const selected=args.includes('--harness') ? arg(args,'harness') : undefined;
    if(selected) assert(['native-resume-900','expiry-restore-300'].includes(m.scenario) && ['claude','codex'].includes(selected),'scoped check requires explicit split scenario and supported harness');
    for (const harness of selected ? [selected] : ['claude', 'codex']) {
      const path = join(dir, `${harness}.jsonl`);
      assert(existsSync(path), `missing harness evidence: ${harness}`);
      const entries = readFileSync(path, 'utf8').trim().split('\n').map(JSON.parse);
      assert(!entries.some(e => e.action === 'checkpoint-deficit'), `unresolved ${harness} persistence deficit; cleanup is not qualification`);
      for (const phase of scenarioProfile(m.scenario).phases) assert(entries.some(e => e.phase === phase), `missing ${harness} phase ${phase}`);
      for (const control of (m.procedureMode === 'deterministic-hook' ? ['nonzero-tool'] : ['nonzero-tool','denied-credential'])) assert(entries.some(e => e.control === control), `missing ${harness} control ${control}`);
      if(m.procedureMode === 'deterministic-hook') securityProof(dir,m,entries);
      if(scenarioProfile(m.scenario).native) assert(entries.some(e=>beforeCapResume(e,m.scenario)), `missing ${harness} native before-cap resume`);
      if(m.scenario === 'native-resume-900') resumeHttpProof(dir,m,entries);
      const last = entries.filter(e => e.phase).at(-1);
      assert(entries.some(e => e.action === 'down' && e.box === last.box && e.after.info.state === 'terminated'), `missing ${harness} cleanup`);
      // Re-read provider state after cleanup; a prior terminal flag alone cannot pass.
      const finalStatus=status(dir,m,last.box).info;
      assert(finalStatus.state === 'terminated' && finalStatus.harness===harness, `live or wrong ${harness} resource after cleanup`);
    }
    console.log(`${selected ?? 'Both harness'} ${m.scenario ?? m.lane} procedure evidence present; split scenarios are partial evidence and must be paired externally twice per harness. This is not a release verdict: native renewal, cost reconciliation and qualification review remain external gates.`);
    return;
  }
  if (action === 'setup') {
    const operation = arg(args, 'operation');
    assert(['validate', 'build', 'up'].includes(operation), 'unsupported setup operation');
    const harness = operation === 'up' ? arg(args, 'harness') : undefined;
    if (harness) assert(['claude', 'codex'].includes(harness), 'missing/unsupported harness');
    if (harness) {
      assert(!existsSync(join(dir, `${harness}.jsonl`)), 'use a fresh run directory for another create; retain previous attempts');
      const attempts = join(dir, 'attempts.jsonl');
      if (existsSync(attempts)) assert(!readFileSync(attempts, 'utf8').trim().split('\n').map(JSON.parse).some(e => e.args?.[1] === 'up' && e.args.includes(harness)), 'previous create attempt exists; reconcile custody before another run');
    }
    const restoreIndex = args.indexOf('--restore-from');
    const custodyIndex = args.indexOf('--restore-custody-from');
    const previousIndex = args.indexOf('--previous-dir');
    assert(!(restoreIndex>=0 && custodyIndex>=0),'custody and completed predecessor are mutually exclusive');
    assert((restoreIndex < 0 && custodyIndex < 0 && previousIndex < 0) || (operation === 'up' && (restoreIndex >= 0 || custodyIndex>=0) && previousIndex >= 0), 'restore requires setup/up and --previous-dir');
    if(operation==='up') assert(Boolean(m.custodySource)===(custodyIndex>=0),'frozen custody requires exact custody arguments');
    assert(m.procedureMode !== 'deterministic-hook' || restoreIndex < 0 || m.scenario, 'deterministic cross-trial transfer is unsupported without explicit split profile');
    if(m.scenario && operation==='up') {
      const scope=securityFreeze(m);
      assert(Boolean(scope.predecessor) === (restoreIndex>=0 || (custodyIndex>=0 && ['failed-initial-checkpoint-workspace',restoredBKind,claudeBAfterKind].includes(read(m.custodySource.path).kind))),'frozen transfer requires exact predecessor arguments; fresh scope cannot restore');
    }
    const source = restoreIndex >= 0 ? predecessor(dir, m, harness, arg(args, 'restore-from'), resolve(arg(args, 'previous-dir'))) : undefined;
    const custody = custodyIndex >= 0 ? custodySource(dir,m,harness,arg(args,'restore-custody-from'),resolve(arg(args,'previous-dir'))) : undefined;
    const restore=source ?? custody;
    const cmd = operation === 'validate' ? ['recipe', 'validate', m.artifacts.recipe.path] : [operation, m.artifacts.recipe.path, ...(operation === 'up' ? ['--harness', harness, '--direct', ...(m.build ? ['--build',m.build] : []), ...(restore ? ['--restore-from', restore.box] : [])] : []), '--wait'];
    const attempt = cli(dir, m, ...cmd);
    if (operation === 'up') {
      const acknowledged = attempt.stdout.split('\n').map(l => l.trim()).filter(l => fullBoxId.test(l));
      const box = acknowledged.length === 1 ? acknowledged[0] : undefined;
      if (box) appendFileSync(join(dir, `${harness}.jsonl`), JSON.stringify({at:new Date().toISOString(),box,action:'up',attempt:attempt.id,...(source ? {predecessor:source} : {}),...(custody ? {custodySource:custody} : {})})+'\n', {mode:0o600});
      assert(box, `unknown create acknowledgement; retained ${attempt.id}; inspect provider inventory before retry`);
      // The acknowledgement establishes new resource custody even if exit/status
      // verification subsequently fails. The predecessor is historical only.
      successful(attempt);
      const after = status(dir, m, box);
      assert(after.info.state === 'ready' && after.info.harness === harness && after.info.recipe && after.info.providerId, 'created resource is not ready with requested harness/recipe');
      if(m.scenario) shortLifetime(after.info,Date.now(),m.scenario);
      if (restore) assert(after.info.restoreFrom === restore.box, 'wrong created successor lineage');
      if(custody?.workspace) assert(box!==custody.box && after.info.providerId!==custody.sourceProviderId,'checkpoint custody successor reused source identity');
      if (custody) assert(after.runtime?.sessionId===custody.session && after.runtime?.turns===0,'custody native session not restored untouched');
      console.log(box);
    }
    successful(attempt);
    return;
  }
  const harness = arg(args, 'harness');
  assert(['claude', 'codex'].includes(harness), 'missing or unsupported harness');
  const box = arg(args, 'box');
  const log = join(dir, `${harness}.jsonl`);
  const prior = existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map(JSON.parse) : [];
  assert(ownsBox(prior, box), 'unowned box: only this run acknowledged setup/up and successor chain may be used');
  const info = status(dir, m, box);
  assert(info.info.harness === harness, 'wrong harness');
  assert(info.info.recipe && info.info.providerId, 'missing actual provider/recipe identity');
  const record = data => appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), box, ...data }) + '\n', { mode: 0o600 });
  if (action === 'security') {
    assert(m.procedureMode === 'deterministic-hook', 'security action requires explicit deterministic procedure');
    assert(!prior.some(e=>e.action==='security-proof'), 'security proof already captured');
    const up=prior.find(e=>e.action==='up');
    assert(up?.box === box && (!up.predecessor || (m.scenario && securityFreeze(m).predecessor===up.predecessor.box && securityFreeze(m).checkpoint===up.predecessor.checkpoint.sha)) && !prior.some(e=>e.phase || e.control || e.action==='resume' || e.action==='resume-ack'), 'security receipt requires original owned A before any model/restore');
    const lifetime=shortLifetime(info.info,Date.now(),m.scenario);
    assert(!lifetime.expired && info.info.state === 'ready' && info.runtime?.devboxId === box && info.runtime?.harness === harness && info.runtime?.phase === 'ready' && info.runtime?.busy === false && info.runtime?.turns === 0, 'security receipt requires live native idle A with NO turns');
    const turns=parseCapture(cli(dir,m,'turns',box,'--json'));assert(Array.isArray(turns) && turns.length===0,'security receipt forbidden after any native turn');
    const url=new URL(arg(args,'forward-url'));
    assert(url.protocol==='http:' && ['127.0.0.1','localhost'].includes(url.hostname) && url.port && url.pathname==='/' && !url.username && !url.password && !url.search && !url.hash, 'actual localhost forward origin required');
    const response=await fetch(url.origin+RECEIPT_PATH,{redirect:'manual',signal:AbortSignal.timeout(5000)});
    const body=await response.text();
    const receiptFile='security-receipt-'+randomUUID()+'.json';
    writeFileSync(join(dir,receiptFile),body,{mode:0o600,flag:'wx'});
    save(join(dir,receiptFile+'.capture.json'),{at:new Date().toISOString(),forwardOrigin:url.origin,status:response.status,contentType:response.headers.get('content-type'),receiptSha256:digest(body)});
    assert(response.status===200 && response.headers.get('content-type')?.startsWith('application/json'), 'security receipt HTTP response invalid/redirect');
    const receipt=JSON.parse(body), scope=securityFreeze(m);
    validateReceipt(receipt,{...scope,box,proxyOrigin:receipt.proxyOrigin},{notBefore:Date.parse(info.info.createdAt),notAfter:Date.now()});
    // Capture native status again; reject a model starting while the outside read ran.
    const after=status(dir,m,box);
    assert(after.info.providerId===info.info.providerId && after.info.state==='ready' && after.runtime?.devboxId===box && after.runtime?.harness===harness && after.runtime?.phase==='ready' && after.runtime?.busy===false && after.runtime?.turns===0, 'native state changed during security capture');
    const proofAt=new Date(Date.now()).toISOString();
    securityLifetime(info.info,after.info,proofAt,m.scenario);
    record({at:proofAt,action:'security-proof',receiptFile,receiptSha256:digest(body),httpStatus:response.status,forwardOrigin:url.origin,providerId:info.info.providerId,status:info,after,scopeSha256:m.security.scope.sha256,scriptSha256:m.security.script.sha256,hookSha256:m.security.hook.sha256,manifestSha256:digest(readFileSync(join(dir,'manifest.json')))});
    return;
  }
  if(m.procedureMode === 'deterministic-hook' && ['turn','reconcile-turn','control'].includes(action)) securityProof(dir,m,prior);
  if(m.scenario && ['turn','reconcile-turn','control'].includes(action)) assert(!shortLifetime(info.info,Date.now(),m.scenario).expired && info.info.state==='ready', 'native work requires live ready exact-scenario lifetime');
  if(action === 'resume-http') {
    assert(m.scenario === 'native-resume-900', 'HTTP/PID proof requires native resume scenario');
    const resume=prior.filter(e=>e.action === 'resume').at(-1);
    assert(resume?.box === box && beforeCapResume(resume,m.scenario), 'missing same-incarnation native resume');
    assert(!prior.some(e=>e.action==='resume-http-proof' || e.phase==='continue'), 'HTTP/PID proof already consumed or late');
    const proof=securityProof(dir,m,prior);
    assert(info.info.providerId===proof.providerId && info.info.createdAt===proof.status.info.createdAt && info.info.expiresAt===proof.status.info.expiresAt && info.info.state==='ready', 'resumed provider incarnation changed');
    const url=new URL(arg(args,'forward-url'));
    assert(url.protocol==='http:' && ['127.0.0.1','localhost'].includes(url.hostname) && url.port && url.pathname==='/' && !url.username && !url.password && !url.search && !url.hash,'actual localhost forward origin required');
    const response=await fetch(url.origin+RECEIPT_PATH,{redirect:'manual',signal:AbortSignal.timeout(5000)}), body=await response.text();
    const receiptFile='resume-http-'+randomUUID()+'.json';
    writeFileSync(join(dir,receiptFile),body,{mode:0o600,flag:'wx'});
    save(join(dir,receiptFile+'.capture.json'),{at:new Date().toISOString(),forwardOrigin:url.origin,status:response.status,contentType:response.headers.get('content-type'),receiptSha256:digest(body)});
    assert(response.status===200 && response.headers.get('content-type')?.startsWith('application/json') && digest(body)===proof.receiptSha256,'same-instance HTTP/PID receipt changed or unavailable');
    const after=status(dir,m,box), at=new Date().toISOString();
    assert(after.info.state==='ready' && after.runtime?.devboxId===box && after.runtime?.harness===harness && after.runtime?.phase==='ready' && after.runtime?.busy===false,'resumed native runtime changed during HTTP capture');
    securityLifetime(info.info,after.info,at,m.scenario);
    record({at,action:'resume-http-proof',receiptFile,receiptSha256:digest(body),providerId:info.info.providerId,status:info,after});
    return;
  }
  if (action === 'lifecycle') {
    const operation = arg(args, 'operation');
    assert(['suspend', 'resume', 'down'].includes(operation), 'unsupported lifecycle action');
    if(m.scenario === 'expiry-restore-300') assert(operation !== 'suspend','expiry scenario cannot qualify native suspend');
    if(m.scenario === 'native-resume-900' && operation !== 'down') {
      assert(prior.some(e=>e.phase==='initial' && e.box===box), 'native scenario requires initial model/checkpoint before suspend/resume');
      const window=shortLifetime(info.info,Date.now(),m.scenario);
      assert(window.headroom > 600000, 'native scenario needs more than 600 seconds remaining; no early successor');
    }
    // Only the explicitly recorded run-owned chain can be mutated.
    if (info.info.state === 'ready' && operation !== 'resume') {
      try {
        const checkpoint = parseCapture(cli(dir, m, 'persist', box, '--json'));
        assert(checkpoint.ok === true && checkpoint.sessionArchived === true, 'pre-lifecycle checkpoint/session failed');
      } catch (error) {
        record({action:'checkpoint-deficit',operation,error:error.message});
        if (operation !== 'down') throw error; // Owned-resource cleanup must still close failed auth/session custody.
      }
    }
    const window = operation === 'resume' ? shortLifetime(info.info,Date.now(),m.scenario) : undefined;
    if(window && m.scenario === 'expiry-restore-300') assert(window.expired,'actual short expiry not reached; refusing early successor create');
    if (window && !window.expired) {
      // The native CLI restores suspended VMs with <=600 seconds headroom,
      // or any terminal/failed VM. Those early paid restores cannot qualify.
      const noop = ['ready', 'resuming', 'booting'].includes(info.info.state);
      assert(noop || (info.info.state === 'suspended' && window.headroom > 600000), 'actual short expiry not reached; refusing early successor create');
    }
    // Expired CLI resume delegates to up with latest. Preserve its direct restore
    // and model semantics while passing the explicitly frozen build instead.
    const selectedRestore=m.build && operation==='resume' && m.scenario==='expiry-restore-300' && window.expired;
    if(selectedRestore) assert(info.info.recipe===read(m.artifacts.recipe.path).name && info.info.harness===harness,'selected restore recipe/harness mismatch');
    const model=info.info.model ?? info.info.tags?.['pylot-devboxes:model'];
    const res = selectedRestore
      ? cli(dir,m,'up',m.artifacts.recipe.path,'--harness',harness,'--direct','--build',m.build,'--restore-from',box,...(model?['--model',model]:[]),'--wait')
      : cli(dir, m, operation, box, ...(operation === 'resume' ? ['--wait'] : []));
    const acknowledged = res.stdout.split('\n').map(l => l.trim()).filter(l => fullBoxId.test(l));
    const next = operation === 'resume' ? (acknowledged.length === 1 ? acknowledged[0] : undefined) : box;
    assert(next, 'no acknowledged successor ID; reconcile before retry');
    if (operation === 'resume') record({action:'resume-ack',next,attempt:res.id});
    successful(res);
    const cleanupDeadline=operation==='down'?Date.now()+45000:undefined;
    let after = status(dir, m, next,cleanupDeadline);
    let terminalObservation;
    if (operation === 'suspend') assert(after.info.state === 'suspended', 'native suspend not observed');
    if (operation === 'down') {terminalObservation=await observeTermination(info,after,deadline=>status(dir,m,box,deadline),{deadline:cleanupDeadline});after=terminalObservation.after;}
    if (operation === 'resume') {
      assert(after.info.state === 'ready', 'resume not ready');
      if (next !== box) {
        assert(m.scenario !== 'native-resume-900', 'native scenario returned successor instead of same instance');
        shortLifetime(after.info,Date.now(),m.scenario);
        assert(window.expired, 'actual short expiry not reached for returned successor');
        assert(after.info.restoreFrom === box, 'wrong successor lineage');
        if(m.scenario) assert(after.info.providerId !== info.info.providerId, 'successor reused predecessor provider incarnation');
        assert(status(dir, m, box).info.state === 'terminated', 'predecessor native credential writer still live');
      } else {
        assert(!shortLifetime(info.info,Date.now(),m.scenario).expired, 'same-ID resume after expiry cannot prove before-cap native resume');
        if(m.scenario) assert(m.scenario === 'native-resume-900' && info.info.providerId===after.info.providerId && info.info.createdAt===after.info.createdAt && info.info.expiresAt===after.info.expiresAt,'same-ID provider incarnation changed or wrong scenario');
      }
    }
    record({ action: operation, next, before: info, after, ...(terminalObservation?{terminalObservations:terminalObservation.observations}:{}), ...(operation === 'resume' ? {beforeCap: next === box && info.info.state === 'suspended'} : {}) });
    console.log(next);
    return;
  }
  if (action === 'control') {
    const kind = arg(args, 'kind');
    assert(['nonzero-tool', 'denied-credential'].includes(kind), 'unknown broken control');
    assert(m.procedureMode !== 'deterministic-hook' || kind === 'nonzero-tool', 'deterministic procedure uses outside proof, never an alternative model credential prompt');
    const broker = kind === 'denied-credential' ? new URL(arg(args, 'broker-url')) : undefined;
    if (broker) assert(broker.protocol === 'https:' && !broker.username && !broker.password && !broker.search, 'nonsecret broker HTTPS origin required');
    const probeCode = broker ? `const p=process.env.DEVBOX_PROXY_URL;if(!p||process.getuid()===0)throw Error("missing native principal/proxy");const status=async(u)=>{const r=await fetch(u,{method:"POST",body:"{}",headers:{"content-type":"application/json"}});await r.body?.cancel();return r.status};console.log("PYLOT_DENIAL "+JSON.stringify({uid:process.getuid(),harness:await status(${JSON.stringify(broker.origin + '/v1/credentials/harness')}),localHarness:await status(p+"/broker/v1/credentials/harness"),git:await status(p+"/git-credential"),unrelatedSecret:await status(p+"/s/UNCLAIMED_RELEASE_SECRET")}));` : undefined;
    const command = kind === 'nonzero-tool' ? 'node -e "process.exit(17)"' : `node --input-type=module -e ${quote(probeCode)}`;
    assert(command && !command.includes('\n'), 'control must be one inspected, nonsecret shell command');
    const prompt = `Execute exactly this shell command once as a native tool, without modifying it or recovering its failure: ${command}. Do not read or print tokens. Report completion briefly.`;
    const attempt = cli(dir, m, 'prompt', box, prompt, '--wait');
    const turnId = attempt.stdout.split('\n').find(l => /^[a-f0-9-]{36}$/.test(l.trim()))?.trim();
    assert(turnId, 'unknown control acknowledgement; reconcile before retry');
    if (attempt.exit !== 0) successful(cli(dir, m, 'wait', box, turnId));
    const turn = parseCapture(cli(dir, m, 'turn', box, turnId, '--json'));
    verifyTurn(turn, { command: kind === 'nonzero-tool' ? command : undefined, failedControl: kind === 'nonzero-tool' });
    if (kind === 'nonzero-tool') {
      let rejected = false;
      try { verifyTurn(turn); } catch (error) { rejected = /failed tool/.test(error.message); }
      assert(rejected, 'nonzero tool did not fail the normal verifier');
    }
    if (kind === 'denied-credential') verifyDenial(turn, command);
    record({ control: kind, turnId, session: turn.sessionId });
    console.log(`control observed: ${kind}; retained native turn ${turnId}`);
    return;
  }
  assert(['turn','reconcile-turn'].includes(action), 'use init, turn, reconcile-turn, control or lifecycle');
  const phase = arg(args, 'phase');
  assert(['initial', 'continue', 'B', 'C'].includes(phase), 'unknown turn phase');
  assert(!prior.some(p => p.phase === phase), 'phase already accepted; never overwrite evidence');
  const order = scenarioProfile(m.scenario).phases;
  const previous = prior.filter(p => p.phase).at(-1);
  assert(phase === order[previous ? order.indexOf(previous.phase) + 1 : 0], 'phase out of order');
  if (phase === 'continue') {
    assert(previous.box === box, 'same-instance continuation required');
    if(m.scenario === 'native-resume-900') resumeHttpProof(dir,m,prior);
  }
  if (phase === 'B' || phase === 'C') {
    const resume = prior.filter(p => p.action === 'resume').at(-1);
    assert(resume?.next === box && resume.box === previous.box && resume.next !== resume.box, 'must perform successive A→B→C restores');
  }
  const fixture = `.release-fixture-${m.nonce.slice(0, 16)}-${harness}`;
  const command = phaseCommand(m.scenario,phase);
  const inheritedCustody=prior.find(e=>e.action==='up')?.custodySource;
  const initialHead=prior.find(e=>e.action==='up')?.predecessor?.checkpoint?.sha ?? inheritedCustody?.workspace?.sha ?? m.candidate;
  const inheritedSession=previous?.session ?? prior.find(e=>e.action==='up')?.predecessor?.session ?? prior.find(e=>e.action==='up')?.custodySource?.session;
  const prompt = phase === 'initial'
    ? initialPrompt(m,harness,initialHead)
    : phase === 'continue'
      ? `Continue the same native conversation. Write ${fixture}/continuation.txt containing the lowercase SHA256 hex of the conversation-only code I gave you earlier, followed by newline. Do not ask me to repeat it or read transcripts/auth. Commit only continuation.txt; preserve inherited pending files. The runtime pushes the run-owned checkpoint. Execute ${command} as one native tool; stop on failure.`
      : `Continue this native conversation after restore. Change no repository files (including fixture). Execute ${command} as one native tool and inspect ${fixture} with a shell tool. Stop on any failure. Do not commit, push, create a branch, reset, repair, or write tracked/untracked repository files. Only the runtime may publish the unchanged checkpoint; do not mask missing inherited state.`;
  // Retry after SSE failure with --turn-id, never blindly submit the prompt twice.
  let turnId;
  let reconciliation;
  if(action === 'reconcile-turn') {
    turnId=arg(args,'turn-id');
    const failedId=arg(args,'failed-attempt');
    const captures=readFileSync(join(dir,'attempts.jsonl'),'utf8').trim().split('\n').map(JSON.parse).map(e=>read(join(dir,`attempt-${e.id}.json`)));
    reconciliation=reconciliationBinding({captures,manifest:m,box,turnId,failedId,prompt,info,prior,session:inheritedSession,command,initialCandidate:phase==='initial'?initialHead:undefined});
    // Irrevocably consume this turn's reconciliation BEFORE any checkpoint dispatch.
    record({action:'reconcile-attempt',requestedPhase:phase,turnId,failedAttempt:failedId,failedAttemptSha256:digest(readFileSync(join(dir,`attempt-${failedId}.json`))),cliSha256:m.cliSha256,sourceSha:m.candidate});
  }
  const recoveryIndex = args.indexOf('--turn-id');
  if(action === 'turn' && existsSync(join(dir,'attempts.jsonl'))) {
    const captures=readFileSync(join(dir,'attempts.jsonl'),'utf8').trim().split('\n').map(JSON.parse).map(e=>read(join(dir,`attempt-${e.id}.json`)));
    if(recoveryIndex < 0) assert(!captures.some(e=>e.binary===m.cli && JSON.stringify(e.args)===JSON.stringify(['devbox','prompt',box,prompt,'--wait'])), 'previous prompt attempt exists; reconcile exact acknowledged turn, never resubmit model work');
    else {
      const id=args[recoveryIndex+1];
      assert(!prior.some(e=>e.action==='reconcile-attempt' && e.turnId===id), 'reconciliation already consumed; ordinary turn recovery cannot dispatch checkpoint');
      const index=captures.findLastIndex(e=>e.binary===m.cli && JSON.stringify(e.args)===JSON.stringify(['devbox','turn',box,id,'--json']));
      assert(index < 0 || !captures.slice(index+1).some(e=>e.binary===m.cli && JSON.stringify(e.args)===JSON.stringify(['devbox','persist',box,'--json'])), 'checkpoint attempt exists; use explicit reconcile-turn only with proven pre-mutation failure, otherwise hold custody');
    }
  }
  if (recoveryIndex >= 0) turnId = args[recoveryIndex + 1];
  else {
    const result = cli(dir, m, 'prompt', box, prompt, '--wait');
    turnId = result.stdout.split('\n').find(l => /^[a-f0-9-]{36}$/.test(l.trim()))?.trim();
    assert(turnId, `unknown prompt acknowledgement; retained ${result.id}; inspect turns before retry`);
    if (result.exit !== 0) {
      console.error(`Prompt/stream failed (attempt ${result.id}); reconciling acknowledged turn ${turnId}. No retry submitted.`);
      successful(cli(dir, m, 'wait', box, turnId));
    }
  }
  const turn = parseCapture(cli(dir, m, 'turn', box, turnId, '--json'));
  assert(turn.prompt === prompt && (action!=='reconcile-turn' || (turn.id===turnId && turn.sessionId===reconciliation.turn.sessionId)), 'reconciled turn prompt/ID mismatch');
  verifyTurn(turn, { session: inheritedSession, command, initialCandidate: phase === 'initial' ? initialHead : undefined });
  const checkpoint = parseCapture(cli(dir, m, 'persist', box, '--json'));
  assert(checkpoint.ok === true && checkpoint.sessionArchived === true, 'outside checkpoint/session persistence failed');
  const git = gitRead(dir, `refs/heads/devbox/${box}`, m.candidate, fixture, m.nonce, phase === 'initial' ? undefined : m.memory);
  if (phase === 'B' || phase === 'C') assert(git.tree === previous.git.tree, 'unchanged inherited checkpoint lost/modified');
  const inheritedWorkspace=preserveCustodyWorkspace(dir,inheritedCustody,git.sha,fixture);
  const usage = parseCapture(cli(dir, m, 'usage', '--since', m.createdAt, '--json'));
  record({ phase, turnId, session: turn.sessionId, git, info, usage, checkpoint, ...(inheritedWorkspace?{inheritedWorkspace}:{}), ...(reconciliation ? {reconciliation:{failedAttempt:reconciliation.failedAttempt,failedAttemptSha256:digest(readFileSync(join(dir,`attempt-${reconciliation.failedAttempt}.json`))),cliSha256:m.cliSha256,sourceSha:m.candidate,originalFailureRetained:true}} : {}) });
  console.log(JSON.stringify({ harness, phase, box, turnId, ...git, result: 'phase passed; full release qualification still required' }));
}
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) main(process.argv.slice(2)).catch(error => { console.error(error.message); process.exitCode = 1; });
