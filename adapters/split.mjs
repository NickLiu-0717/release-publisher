import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const fixture = {
  name: 'together-split-ci',
  main: 'server/bridge.mjs',
  compatibility_date: '2026-11-03',
  workers_dev: false,
  preview_urls: false,
  services: [{ binding: 'LEDGER', service: 'ledger-ci', entrypoint: 'LedgerBridge' }],
  assets: {
    directory: './dist', binding: 'ASSETS', run_worker_first: ['/', '/api/*', '/auth/*'],
    html_handling: 'none', not_found_handling: 'none'
  },
  vars: {
    APP_ORIGIN: 'https://split.example.test', OWNER_EMAIL: 'owner@example.test',
    GOOGLE_CLIENT_ID: 'example-inactive-client'
  },
  d1_databases: [{
    binding: 'DB', database_name: 'together-split-ci',
    database_id: '00000000-0000-4000-8000-000000000000', migrations_dir: 'migrations'
  }]
};

const packaged = { ...fixture, main: 'worker.js', assets: { ...fixture.assets, directory: './public' } };
function candidateConfig(project) {
  if (!project.exportProduction) return packaged;
  const database = process.env.SPLIT_D1_DATABASE_ID ?? '';
  assert.match(database, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(database, fixture.d1_databases[0].database_id);
  const { vars, ...config } = packaged;
  return {
    ...config, name: project.target, workers_dev: true, keep_vars: true,
    services: [{ ...config.services[0], service: 'ledger' }],
    d1_databases: [{ ...config.d1_databases[0], database_name: project.target, database_id: database }]
  };
}
const readJson = async path => JSON.parse(await readFile(path, 'utf8'));

function run(args, cwd, scratch) {
  const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', WRANGLER_LOG_PATH: join(scratch, 'wrangler.log') };
  for (const key of Object.keys(env)) {
    if (/^(?:CLOUDFLARE|CF)_|^SPLIT_D1_DATABASE_ID$|^GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY|TOKEN)$|^ACTIONS_RUNTIME_TOKEN$/i.test(key)) delete env[key];
  }
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Split check failed: ' + args[0]);
}

async function withScratch(task) {
  const scratch = await mkdtemp(join(tmpdir(), 'split-release-'));
  try {
    await task(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function dryRun(source, cwd, config, scratch, extra = []) {
  run([
    join(source, 'node_modules/wrangler/bin/wrangler.js'), 'deploy', '--config', config,
    '--dry-run', '--outdir', join(scratch, 'bundle'), ...extra
  ], cwd, scratch);
}

export async function prepare({ project, source, directory }) {
  assert.equal(project.dryRunTarget, fixture.name);
  assert.notEqual(project.target, fixture.name);
  assert.deepEqual(await readJson(join(source, 'wrangler.example.jsonc')), fixture);
  await withScratch(async scratch => {
    run(['scripts/check-release.mjs'], source, scratch);
    dryRun(source, source, 'wrangler.example.jsonc', scratch);
    await mkdir(directory);
    await copyFile(join(scratch, 'bundle', 'bridge.js'), join(directory, 'worker.js'));
    await cp(join(source, 'dist'), join(directory, 'public'), { recursive: true });
    await writeFile(join(directory, 'wrangler.json'), JSON.stringify(candidateConfig(project), null, 2) + '\n');
  });
}

export const checks = {
  async 'release-regression'({ source }) {
    await withScratch(scratch => run(['scripts/check-release.mjs'], source, scratch));
  },
  async 'split-package'({ project, directory, source, hashDirectory }) {
    assert.deepEqual(await readJson(join(directory, 'wrangler.json')), candidateConfig(project));
    const assets = join(directory, 'public');
    assert.equal(await hashDirectory(assets), await hashDirectory(join(source, 'dist')));
    const manifest = await readJson(join(assets, 'manifest.webmanifest'));
    assert.deepEqual([manifest.id, manifest.start_url, manifest.scope, manifest.display], ['/', '/', '/', 'standalone']);
  },
  async 'wrangler-dry-run'({ directory, source }) {
    await withScratch(scratch => dryRun(source, directory, 'wrangler.json', scratch, ['--no-bundle']));
  }
};
