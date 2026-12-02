import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const regression = 'node --test tests/*.test.mjs && node node_modules/typescript/bin/tsc --noEmit';
const build = regression + ' && node build.mjs --cloudflare';
const fixtureDatabase = '00000000-0000-4000-8000-000000000000';

function isolatedEnv(scratch) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:(?:CLOUDFLARE|CF|LEDGER)_|GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY)$)/i.test(key)));
  return { ...env, CI: 'true', WRANGLER_SEND_METRICS: 'false', XDG_CONFIG_HOME: scratch };
}

async function dryRun(cwd, args, collect) {
  const scratch = await mkdtemp(join(tmpdir(), 'ledger-release-'));
  try {
    const out = join(scratch, 'bundle');
    assert.ok(process.env.RUNNER_TEMP, 'Wrangler installation directory is missing');
    const wrangler = join(process.env.RUNNER_TEMP, 'wrangler/node_modules/wrangler/bin/wrangler.js');
    execFileSync(process.execPath, [wrangler, 'deploy', '--dry-run', '--outdir', out, ...args], {
      cwd, env: isolatedEnv(scratch), stdio: 'inherit'
    });
    await collect?.(out);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export function configFor(project, database = process.env.LEDGER_D1_DATABASE_ID) {
  const config = {
    name: project.dryRunTarget, main: 'worker.js', compatibility_date: '2026-11-03',
    workers_dev: true, preview_urls: false,
    assets: {
      directory: './dist', binding: 'ASSETS', run_worker_first: true,
      not_found_handling: 'single-page-application', html_handling: 'none'
    },
    vars: {
      APP_ORIGIN: 'https://ledger-ci.example.test', OWNER_EMAIL: 'ledger@example.test',
      GOOGLE_CLIENT_ID: 'ledger-ci.apps.googleusercontent.com', AI_DAILY_LIMIT: '50'
    },
    d1_databases: [{
      binding: 'AI_USAGE', database_name: 'ledger-ci', database_id: fixtureDatabase
    }],
    services: [{ binding: 'SPLIT', service: 'split-ci', entrypoint: 'SplitBridge' }],
    triggers: { crons: ['*/5 * * * *'] }
  };
  if (!project.exportProduction) return config;
  assert.equal(project.target, 'ledger');
  assert.match(database ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(database, fixtureDatabase);
  delete config.vars;
  return {
    ...config, name: project.target, keep_vars: true,
    d1_databases: [{ binding: 'AI_USAGE', database_name: 'daily-ledger-db', database_id: database }],
    services: [{ binding: 'SPLIT', service: 'together-split', entrypoint: 'SplitBridge' }]
  };
}

export async function prepare({ project, source, directory }) {
  const config = await readFile(join(source, 'wrangler.toml'), 'utf8');
  assert.ok(config.split(/\r?\n/).includes('command = "' + build + '"'), 'Ledger release command changed');
  assert.match(config, /^name = "ledger-ci"$/m);
  const buildConfig = join(source, 'wrangler-ci.json');
  const packaged = configFor(project);
  const isolated = configFor({ ...project, exportProduction: false });
  await writeFile(buildConfig, JSON.stringify({ ...isolated, main: 'worker/bridge.mjs', build: { command: build } }), { flag: 'wx' });
  try {
    await dryRun(source, ['--config', buildConfig], async out => {
      assert.deepEqual((await readdir(out)).sort(), ['README.md', 'bridge.js', 'bridge.js.map']);
      await mkdir(directory);
      await copyFile(join(out, 'bridge.js'), join(directory, 'worker.js'));
      await cp(join(source, 'dist'), join(directory, 'dist'), { recursive: true });
      await writeFile(join(directory, 'wrangler.json'), JSON.stringify(packaged, null, 2) + '\n');
    });
  } finally {
    await rm(buildConfig);
  }
}

export const checks = {
  'release-regression'({ source }) {
    execFileSync(process.execPath, ['--test', 'tests/*.test.mjs'], {
      cwd: source, env: isolatedEnv(tmpdir()), stdio: 'inherit'
    });
    execFileSync(process.execPath, ['node_modules/typescript/bin/tsc', '--noEmit'], {
      cwd: source, env: isolatedEnv(tmpdir()), stdio: 'inherit'
    });
  },
  async 'ledger-assets'({ source, directory }) {
    const dist = join(directory, 'dist');
    const manifest = JSON.parse(await readFile(join(dist, 'manifest.webmanifest'), 'utf8'));
    assert.deepEqual(manifest, JSON.parse(await readFile(join(source, 'public/manifest.webmanifest'), 'utf8')));
    assert.deepEqual([manifest.id, manifest.start_url, manifest.scope, manifest.display], [undefined, '/', '/', 'standalone']);
    const sw = await readFile(join(dist, 'sw.js'), 'utf8');
    const precache = JSON.parse(sw.match(/^const CACHE="daily-ledger-\d+",ASSETS=(\[.*\]);/)[1]);
    const assets = await readdir(join(dist, 'assets'));
    assert.ok(assets.some(name => name.endsWith('.js')) && assets.some(name => name.endsWith('.css')));
    for (const path of ['/', '/index.html', '/manifest.webmanifest', ...assets.map(name => '/assets/' + name)]) {
      assert.ok(precache.includes(path), 'Missing offline asset: ' + path);
    }
    for (const path of ['apple-touch-icon.png', ...manifest.icons.map(icon => icon.src.slice(1))]) {
      assert.deepEqual(await readFile(join(dist, path)), await readFile(join(source, 'public', path)));
    }
  },
  async 'ledger-bindings'({ project, directory }) {
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'wrangler.json'), 'utf8')), configFor(project));
    const worker = await readFile(join(directory, 'worker.js'), 'utf8');
    assert.match(worker, /LedgerBridge as LedgerBridge|\bLedgerBridge,/);
  },
  'wrangler-dry-run'({ directory }) {
    return dryRun(directory, ['--config', 'wrangler.json', '--no-bundle']);
  }
};
