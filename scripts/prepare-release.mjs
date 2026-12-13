import {cp, mkdir, access} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
const target=path.resolve(root,process.argv[2]||'dist/model-route-pool-0.1.0-source');
if(target===root||!target.startsWith(root+path.sep))throw new Error('Release target must stay inside the project directory.');
try{await access(target);throw new Error(`Release target already exists: ${target}`);}catch(error){if(error.code!=='ENOENT')throw error;}
const files=[
 '.gitignore','LICENSE','README.md','package.json','package-lock.json','config.example.json','start.cmd',
 'server.mjs','retry.mjs','retry.test.mjs','adaptive.mjs','turn-routing.mjs','turn-routing.test.mjs','continuation.mjs','dsh-import.mjs','metrics.mjs',
 'public/index.html','public/app.js','public/style.css','scripts/prepare-release.mjs',
 'adaptive-route.test.mjs','adaptive.test.mjs','continuation.test.mjs','first-output-timeout.test.mjs','gateway.test.mjs','metrics.test.mjs',
];
await mkdir(target,{recursive:true});
for(const file of files)await cp(path.join(root,file),path.join(target,file),{recursive:true,errorOnExist:true,force:false});
console.log(`Prepared clean source release at ${target}`);
