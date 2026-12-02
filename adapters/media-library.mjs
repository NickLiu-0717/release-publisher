import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, copyFile, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { hashDirectory } from '../scripts/artifact.mjs';

const fixture = '00000000-0000-4000-8000-000000000000';

function sourceConfig(project) {
  return {
    name:project.dryRunTarget, main:'worker.mjs', compatibility_date:'2026-10-30', compatibility_flags:['nodejs_compat'],
    workers_dev:false, preview_urls:false, vars:{ APP_ORIGIN:'https://preview.media-library.test' },
    assets:{ directory:'dist', binding:'ASSETS', run_worker_first:true },
    d1_databases:[{ binding:'DB', database_name:project.dryRunTarget, database_id:fixture }]
  };
}

export function candidateConfig(project, database = process.env.MEDIA_LIBRARY_D1_DATABASE_ID) {
  const config = sourceConfig(project);
  const candidate = { ...config, main:'worker.js', assets:{ ...config.assets, directory:'./public' } };
  if (!project.exportProduction) return candidate;
  assert.match(database ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(database,fixture);
  return { ...candidate, name:project.target, workers_dev:true, keep_vars:true, vars:{ APP_ORIGIN:project.origin },
    d1_databases:[{ binding:'DB',database_name:project.target,database_id:database }] };
}

async function scratch(action) {
  const parent = await realpath(tmpdir());
  const directory = await realpath(await mkdtemp(join(parent,'media-library-release-')));
  assert.equal(dirname(directory),parent);
  try { return await action(directory); }
  finally { await rm(directory,{ recursive:true,force:true }); }
}

function run(args, cwd, scratchDirectory) {
  const env = { ...process.env, CI:'true', WRANGLER_SEND_METRICS:'false', XDG_CONFIG_HOME:join(scratchDirectory,'config') };
  for (const key of Object.keys(env)) {
    if (/^(CLOUDFLARE|CF|GOOGLE)_|^MEDIA_LIBRARY_D1_DATABASE_ID$|^GITHUB_(ENV|OUTPUT|PATH|STATE|STEP_SUMMARY|TOKEN)$|^ACTIONS_RUNTIME_TOKEN$/i.test(key)) delete env[key];
  }
  const result = spawnSync(process.execPath,args,{ cwd,env,stdio:'inherit',windowsHide:true });
  if (result.error) throw result.error;
  assert.equal(result.status,0,'Media library check failed: ' + args[0]);
}

function dryRun(cwd, config, temporary, extra = []) {
  const executable = process.env.MEDIA_LIBRARY_WRANGLER_BIN || '';
  assert.ok(isAbsolute(executable),'Use Wrangler installed by release-control');
  run([executable,'deploy','--config',config,'--dry-run','--outdir',join(temporary,'bundle'),...extra],cwd,temporary);
}

export async function prepare({ project,source,directory }) {
  assert.deepEqual(JSON.parse(await readFile(join(source,'wrangler.jsonc'),'utf8')),sourceConfig(project));
  const config = candidateConfig(project);
  await scratch(async temporary => {
    run(['scripts/build.mjs'],source,temporary);
    dryRun(source,'wrangler.jsonc',temporary);
    await mkdir(directory);
    await copyFile(join(temporary,'bundle','worker.js'),join(directory,'worker.js'));
    await cp(join(source,'dist'),join(directory,'public'),{ recursive:true });
    await writeFile(join(directory,'wrangler.json'),JSON.stringify(config,null,2)+'\n');
  });
}

export const checks = {
  async 'release-regression'({ source }) {
    await scratch(temporary => run(['--test'],source,temporary));
  },
  async 'media-library-package'({ source,project,directory }) {
    assert.deepEqual(JSON.parse(await readFile(join(directory,'wrangler.json'),'utf8')),candidateConfig(project));
    await scratch(temporary => {
      run(['scripts/build.mjs'],source,temporary);
      run(['scripts/check-pwa-top.mjs',join(directory,'public'),project.origin],source,temporary);
    });
    assert.equal(await hashDirectory(join(directory,'public')),await hashDirectory(join(source,'dist')));
  },
  async 'wrangler-dry-run'({ directory }) {
    await scratch(temporary => dryRun(directory,'wrangler.json',temporary,['--no-bundle']));
  }
};
