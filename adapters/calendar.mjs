import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { hashDirectory } from '../scripts/artifact.mjs';

const checkScript = 'scripts/check-release.mjs';
const sourceConfig = 'wrangler.example.jsonc';
const packageConfig = 'wrangler.json';
const fixtureDatabase = '00000000-0000-4000-8000-000000000000';

function fixtureConfig(project) {
  assert.ok(project.dryRunTarget && project.dryRunTarget !== project.target,
    'Calendar requires an isolated dry-run target');
  return {
    name: project.dryRunTarget,
    build: { command: 'node ' + checkScript },
    main: './server/worker.mjs',
    compatibility_date: '2026-11-17',
    assets: { directory: './dist', binding: 'ASSETS', run_worker_first: true },
    workers_dev: false,
    preview_urls: false,
    vars: { OWNER_EMAIL: 'owner@example.test', APP_ORIGIN: 'https://calendar.example.test', GOOGLE_CLIENT_ID: 'example-inactive-client' },
    d1_databases: [{
      binding: 'DB', database_name: project.dryRunTarget,
      database_id: fixtureDatabase, migrations_dir: 'migrations'
    }]
  };
}

export function candidateConfig(project, database = process.env.CALENDAR_D1_DATABASE_ID) {
  const { build, ...config } = fixtureConfig(project);
  const candidate = { ...config, main: 'worker.js', assets: { ...config.assets, directory: './public' } };
  if (!project.exportProduction) return candidate;
  assert.ok(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(database ?? '') && database !== fixtureDatabase,
    'Calendar production handoff requires the existing D1 binding');
  const { vars, ...production } = candidate;
  return {
    ...production, name: project.target, workers_dev: true, keep_vars: true,
    d1_databases: [{ ...production.d1_databases[0], database_name: project.target, database_id: database }]
  };
}

async function withScratch(task) {
  const parent = await realpath(tmpdir());
  const scratch = await realpath(await mkdtemp(join(parent, 'calendar-release-')));
  assert.equal(dirname(scratch), parent);
  try {
    return await task(scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function run(args, cwd, scratch) {
  const env = { ...process.env, CI: 'true', WRANGLER_SEND_METRICS: 'false', XDG_CONFIG_HOME: join(scratch, 'config') };
  for (const key of Object.keys(env)) {
    if (/^(?:CLOUDFLARE|CF)_|^CALENDAR_D1_DATABASE_ID$|^GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY|TOKEN)$|^ACTIONS_RUNTIME_TOKEN$/i.test(key)) delete env[key];
  }
  const result = spawnSync(process.execPath, args, { cwd, env, stdio: 'inherit', windowsHide: true });
  if (result.error) throw result.error;
  assert.equal(result.status, 0, 'Calendar check failed: ' + args[0]);
}

function dryRun(cwd, config, scratch, extra = []) {
  const wrangler = process.env.CALENDAR_WRANGLER_BIN ?? '';
  assert.ok(isAbsolute(wrangler), 'Use Wrangler installed by the controller');
  run([wrangler, 'deploy', '--config', config, '--dry-run', '--outdir', join(scratch, 'bundle'), ...extra], cwd, scratch);
}

export async function prepare({ project, source, directory }) {
  const template = await readFile(join(source, sourceConfig), 'utf8');
  assert.deepEqual(JSON.parse(template.replace(/^\s*\/\/[^\r\n]*$/gm, '')), fixtureConfig(project),
    'Unexpected Calendar dry-run settings');
  const config = candidateConfig(project);
  await withScratch(async scratch => {
    dryRun(source, sourceConfig, scratch);
    const bundle = join(scratch, 'bundle');
    const files = await readdir(bundle);
    const entries = files.filter(name => ['worker.js', 'worker.mjs'].includes(name));
    assert.equal(entries.length, 1, 'Expected a single Calendar Worker bundle');
    const entry = entries[0];
    const map = entry + '.map';
    assert.ok(files.every(name => [entry, map, 'README.md'].includes(name)), 'Unexpected Calendar bundle files');
    await mkdir(directory);
    await copyFile(join(bundle, entry), join(directory, 'worker.js'));
    if (files.includes(map)) await copyFile(join(bundle, map), join(directory, map));
    await cp(join(source, 'dist'), join(directory, 'public'), { recursive: true });
    await writeFile(join(directory, packageConfig), JSON.stringify(config, null, 2) + '\n');
  });
}

export const checks = {
  async 'release-regression'({ source }) {
    await withScratch(scratch => run([checkScript], source, scratch));
  },
  async 'calendar-package'({ project, source, directory }) {
    const actual = JSON.parse(await readFile(join(directory, packageConfig), 'utf8'));
    assert.deepEqual(actual, candidateConfig(project), 'Unexpected Calendar package settings');
    const assets = join(directory, 'public');
    assert.equal(await hashDirectory(assets), await hashDirectory(join(source, 'dist')), 'Calendar assets differ from the approved source');
    const manifest = JSON.parse(await readFile(join(assets, 'manifest.webmanifest'), 'utf8'));
    assert.deepEqual([manifest.id, manifest.start_url, manifest.scope], ['/', '/', '/'], 'Calendar installation identity changed');
  },
  async 'wrangler-dry-run'({ directory }) {
    await withScratch(scratch => dryRun(directory, packageConfig, scratch, ['--no-bundle']));
  }
};
