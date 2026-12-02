import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {copyFile,cp,mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';

const databaseFixture='00000000-0000-4000-8000-000000000001';
const readJson=async path=>JSON.parse(await readFile(path,'utf8'));

function run(command,args,cwd,scratch,extra={}) {
  const env={...process.env,CI:'true',WRANGLER_SEND_METRICS:'false',WRANGLER_LOG_PATH:join(scratch,'wrangler.log'),...extra};
  for(const key of Object.keys(env)){
    if(/^(?:CLOUDFLARE|CF)_|^POE2_D1_DATABASE_ID$|^GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY|TOKEN)$|^ACTIONS_RUNTIME_TOKEN$/i.test(key))delete env[key];
  }
  const result=spawnSync(command,args,{cwd,env,stdio:'inherit',windowsHide:true});
  if(result.error)throw result.error;
  assert.equal(result.status,0,'POE2 check failed: '+args[0]);
}

const node=(args,cwd,scratch,extra)=>run(process.execPath,args,cwd,scratch,extra);
const python=(args,cwd,scratch)=>run(process.env.POE2_PYTHON||'python3',args,cwd,scratch);
const dryRun=(source,cwd,config,scratch,args=[])=>node([
  process.env.POE2_WRANGLER_BIN,'deploy','--config',config,'--dry-run','--outdir',join(scratch,'bundle'),...args,
],cwd,scratch);

async function withScratch(action) {
  const scratch=await mkdtemp(join(tmpdir(),'poe2-release-'));
  try{return await action(scratch);}
  finally{await rm(scratch,{recursive:true,force:true});}
}

function candidateConfig(project) {
  const database=project.exportProduction?process.env.POE2_D1_DATABASE_ID:databaseFixture;
  assert.match(database??'',/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  if(project.exportProduction)assert.notEqual(database,databaseFixture);
  const name=project.exportProduction?project.target:project.dryRunTarget;
  return {
    name,main:'worker.js',compatibility_date:'2026-11-30',
    workers_dev:!!project.exportProduction,preview_urls:false,keep_vars:true,
    assets:{directory:'./public',binding:'ASSETS',run_worker_first:true,html_handling:'none',not_found_handling:'none'},
    vars:{APP_ORIGIN:project.exportProduction?project.origin:'https://poe2-planner-ci.example.invalid'},
    d1_databases:[{binding:'DB',database_name:name,database_id:database}],
  };
}

function domain(source,scratch) {
  node(['--experimental-strip-types','--test','tests/*.test.mjs'],source,scratch);
  python(['-B','tests/pob2_poc_test.py'],source,scratch);
}

export async function prepare({project,source,directory}) {
  await withScratch(async scratch=>{
    domain(source,scratch);
    node([join(source,'node_modules/typescript/bin/tsc'),'--noEmit'],source,scratch);
    node([join(source,'node_modules/vite/bin/vite.js'),'build','--mode','cloud','--outDir','dist/site-cloud'],source,scratch);
    python(['-B','scripts/package-rc.py','--verify-site','dist/site-cloud'],source,scratch);
    dryRun(source,source,'wrangler.jsonc',scratch);
    await mkdir(directory);
    await copyFile(join(scratch,'bundle','worker.js'),join(directory,'worker.js'));
    await cp(join(source,'dist/site-cloud'),join(directory,'public'),{recursive:true});
    await writeFile(join(directory,'wrangler.json'),JSON.stringify(candidateConfig(project),null,2)+'\n');
  });
}

export const checks={
  async 'ios-pwa-top'({source,directory}) {
    const check=fileURLToPath(new URL('./poe2-ios-pwa-top.mjs',import.meta.url));
    await withScratch(async scratch=>node([check,resolve(directory,'public')],source,scratch));
  },
  async 'release-regression'({source,directory}) {
    await withScratch(async scratch=>{
      domain(source,scratch);
      node(['--experimental-strip-types','tests/cloud-browser.mjs'],source,scratch,
        {POE2_TEST_SITE:resolve(directory,'public')});
    });
  },
  async 'poe2-package'({project,directory,source}) {
    assert.deepEqual(await readJson(join(directory,'wrangler.json')),candidateConfig(project));
    const assets=join(directory,'public');
    const manifest=await readJson(join(assets,'manifest.webmanifest'));
    assert.deepEqual([manifest.id,manifest.start_url,manifest.scope,manifest.display],['./','./','./','standalone']);
    await withScratch(scratch=>python(['-B','scripts/package-rc.py','--verify-site',assets],source,scratch));
  },
  async 'wrangler-dry-run'({directory,source}) {
    await withScratch(scratch=>dryRun(source,directory,'wrangler.json',scratch,['--no-bundle']));
  },
};
