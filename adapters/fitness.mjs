import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

const fixtureDatabase = '00000000-0000-4000-8000-000000000000';
const wranglerPath = 'node_modules/wrangler/bin/wrangler.js';

export function productionConfig(config, project, databaseId) {
  assert.match(databaseId ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(databaseId, fixtureDatabase, 'Production handoff requires the existing D1 binding');
  return {
    ...config, name: project.target, keep_vars: true,
    d1_databases: [{ binding: 'DB', database_name: 'everyday-move', database_id: databaseId }]
  };
}

function run(args, cwd, configHome) {
  const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', XDG_CONFIG_HOME: configHome };
  for (const key of Object.keys(env)) {
    if (/^(?:CLOUDFLARE|CF)_/i.test(key) || key === 'FITNESS_D1_DATABASE_ID' || /^GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY)$/i.test(key)) delete env[key];
  }
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Fitness check failed: ' + args[0]);
}

async function withScratch(task, parent = tmpdir()) {
  const root = await realpath(parent);
  const scratch = await realpath(await mkdtemp(join(root, 'fitness-release-')));
  assert.equal(dirname(scratch), root);
  try {
    return await task(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

async function buildCandidate({ project, source, directory }, scratch) {
  assert.ok(project.dryRunTarget, 'The fitness adapter requires an isolated target');
  const config = JSON.parse(await readFile(join(source, 'wrangler.jsonc'), 'utf8'));
  assert.equal(config.name, project.dryRunTarget, 'Unexpected fitness dry-run target');
  assert.equal(config.main, 'server/worker.js');
  assert.deepEqual(config.build, { command: 'node scripts/check-release.mjs' });
  assert.deepEqual(config.assets, { directory: './public', binding: 'ASSETS', run_worker_first: ['/api/*'] });
  assert.deepEqual(config.d1_databases, [{ binding: 'DB', database_name: project.dryRunTarget, database_id: fixtureDatabase }]);
  const approvedFields = ['assets', 'build', 'compatibility_date', 'compatibility_flags', 'd1_databases', 'main', 'name', 'triggers'];
  assert.deepEqual(Object.keys(config).sort(), approvedFields, 'Unexpected fitness dry-run settings');

  const bundle = join(scratch, 'bundle');
  run([wranglerPath, 'deploy', '--dry-run', '--outdir', bundle], source, join(scratch, 'config'));
  const names = await readdir(bundle);
  assert.ok(names.includes('worker.js'), 'Wrangler did not produce the expected Worker bundle');
  assert.ok(names.every(name => ['worker.js', 'worker.js.map', 'README.md'].includes(name)), 'Unexpected files in the Wrangler bundle');

  await mkdir(directory);
  for (const name of names.filter(name => name !== 'README.md')) {
    await copyFile(join(bundle, name), join(directory, name));
  }
  await cp(join(source, 'public'), join(directory, 'public'), { recursive: true });
  const { build, ...bundleConfig } = config;
  const packaged = { ...bundleConfig, main: 'worker.js' };
  const configToWrite = project.exportProduction ? productionConfig(packaged, project, process.env.FITNESS_D1_DATABASE_ID) : packaged;
  await writeFile(join(directory, 'wrangler.json'), JSON.stringify(configToWrite, null, 2) + '\n');
}

export async function prepare(context) {
  await withScratch(scratch => buildCandidate(context, scratch), context.source);
}

export const checks = {
  async 'release-regression'({ source }) {
    await withScratch(async scratch => {
      run(['scripts/check-release.mjs'], source, join(scratch, 'config'));
    });
  },
  async 'wrangler-dry-run'({ source, directory }) {
    await withScratch(async scratch => {
      run([join(source, wranglerPath), 'deploy', '--config', 'wrangler.json', '--no-bundle', '--dry-run', '--outdir', join(scratch, 'bundle')], directory, join(scratch, 'config'));
    });
  },
  async 'release-failure'({ source }) {
    await withScratch(async scratch => {
      run(['scripts/check-release-failure.mjs'], source, join(scratch, 'config'));
    });
  }
};
