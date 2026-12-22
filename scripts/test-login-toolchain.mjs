// Original-distro regression run by the ARM Linux CI job; requires Docker.
// Uses temporary local build tags/containers, no devbox, broker, or credentials.
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtempSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const {renderDockerfile}=await import(pathToFileURL(join(root,'packages/providers/lambda-microvm/dist/dockerfile.js')));
const {parseRecipe}=await import(pathToFileURL(join(root,'packages/core/dist/index.js')));
// ARM64 Node22.23.3 is the version observed in the failed native image.
const nodeImage='node:22.23.3-bookworm-slim@sha256:b20fe038d9592822dd534600a1ddf467e985178aa3fed60ec441a056c2cc45bd';
const df=renderDockerfile({recipe:parseRecipe({name:'probe',repos:[{repo:'test/probe'}]})},{nodeImage});
const lines=df.split('\n');
const toolchain=lines.filter(l=>l.startsWith('COPY --from='+nodeImage)||l.startsWith('ENV PATH='));
const npmLinks=lines.filter(l=>/ln -sf .*npm\/bin\/(npm|npx)-cli\.js/.test(l));
if(toolchain.length!==3||npmLinks.length!==2)throw Error('generated toolchain shape changed');
const profile=df.split('\n').find(l=>l.startsWith('RUN mkdir -p /etc/profile.d'));
if(!profile)throw Error('profile fix absent');
execFileSync('docker',['info'],{stdio:'ignore',timeout:10000});
const work=mkdtempSync(join(tmpdir(),'pylot-login-shell-'));
const baseline=`FROM --platform=linux/arm64 debian:12.12-slim@sha256:cb7b1727683aabf9d631a6a423091ed381058ec51be0f073974c69eaa48835cc
RUN apt-get update && apt-get install -y --no-install-recommends libstdc++6 && rm -rf /var/lib/apt/lists/*
${toolchain.join('\n')}
${npmLinks.join('\n').replace(/ \\$/, '')}
ENV HOME=/tmp
USER 1000:1000
`;
const id=Date.now();const tags=[];
for(const [name,body] of [['before',baseline],['after',baseline.replace('USER 1000:1000',profile+'\nUSER 1000:1000')]]){
 const file=join(work,name+'.Dockerfile');writeFileSync(file,body);const tag=`pylot-login-${id}-${name}`;tags.push(tag);
 execFileSync('docker',['build','--platform','linux/arm64','-f',file,'-t',tag,work],{stdio:'inherit'});
 const run=mode=>spawnSync('docker',['run','--rm','--network','none','--read-only','--cap-drop','ALL',tag,'/bin/sh',mode,'test "$(id -u)" = 1000 && node --version && npm --version && npx --version'],{encoding:'utf8',timeout:30000});
 const plain=run('-c'),login=run('-lc');
 if(plain.status!==0)throw Error(name+' nonlogin failed: '+plain.stderr);
 if(name==='before' && (login.status!==127 || !login.stderr.includes('node: not found')))throw Error('baseline did not reproduce exact node lookup failure');
 if(name==='after' && (login.status!==0 || login.stdout!==plain.stdout))throw Error('login toolchain mismatch after profile fix');
 console.log(JSON.stringify({name,nonloginExit:plain.status,loginExit:login.status,versions:plain.stdout.trim().split('\n')}));
}
console.log(JSON.stringify({passed:true,context:work,retainedLocalTags:tags}));
