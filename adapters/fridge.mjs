import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const fixtureDatabase = '00000000-0000-4000-8000-000000000000';

function buildEnvironment() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:CLOUDFLARE_|CF_|FRIDGE_D1_DATABASE_ID$|GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY)$)/i.test(key)));
}

export function productionConfig(config, target, database) {
  assert.match(database ?? '', /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
  assert.notEqual(database, fixtureDatabase, 'Production handoff requires the existing fridge D1 binding');
  return {
    name: target,
    main: 'worker.js',
    compatibility_date: config.compatibility_date,
    compatibility_flags: ['nodejs_compat'],
    workers_dev: true,
    preview_urls: false,
    keep_vars: true,
    assets: {
      directory: './dist', binding: 'ASSETS', run_worker_first: ['/api/*', '/auth/*'],
      html_handling: 'none', not_found_handling: 'single-page-application'
    },
    triggers: { crons: ['*/15 * * * *'] },
    d1_databases: [{ binding: 'DB', database_name: 'fridge-daily', database_id: database }]
  };
}

async function dryRun(source, cwd, args, collect) {
  const root = await realpath(source);
  const scratch = await realpath(await mkdtemp(join(root, '.fridge-release-')));
  assert.equal(dirname(scratch), root);
  try {
    const out = join(scratch, 'bundle');
    execFileSync(process.execPath, [
      join(root, 'node_modules/wrangler/bin/wrangler.js'), 'deploy', '--dry-run', '--outdir', out, ...args
    ], { cwd, env: { ...buildEnvironment(), XDG_CONFIG_HOME: scratch, WRANGLER_SEND_METRICS: 'false' }, stdio: 'inherit' });
    await collect?.(out);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function prepare({ project, source, directory }) {
  const config = JSON.parse(await readFile(join(source, 'wrangler.jsonc'), 'utf8'));
  assert.equal(config.name, project.dryRunTarget);
  assert.equal(config.main, 'server/worker.mjs');
  assert.deepEqual(config.build, { command: 'node scripts/build.mjs' });
  assert.equal(config.assets.directory, './dist');
  assert.deepEqual(config.d1_databases, [{
    binding: 'DB', database_name: project.dryRunTarget,
    database_id: fixtureDatabase, migrations_dir: 'migrations'
  }]);
  await dryRun(source, source, [], async out => {
    const names = (await readdir(out)).sort();
    assert.deepEqual(names, ['README.md', 'worker.js', 'worker.js.map']);
    await mkdir(directory);
    await copyFile(join(out, 'worker.js'), join(directory, 'worker.js'));
    await cp(join(source, 'dist'), join(directory, 'dist'), { recursive: true });
    delete config.build;
    config.main = 'worker.js';
    delete config.d1_databases[0].migrations_dir;
    const packaged = project.exportProduction
      ? productionConfig(config, project.target, process.env.FRIDGE_D1_DATABASE_ID)
      : config;
    await writeFile(join(directory, 'wrangler.json'), JSON.stringify(packaged, null, 2) + '\n');
  });
}

export const checks = {
  'release-regression'({ source }) {
    execFileSync(process.execPath, ['scripts/build.mjs'], { cwd: source, env: buildEnvironment(), stdio: 'inherit' });
  },
  async 'fridge-assets'({ source, directory }) {
    const dist = join(directory, 'dist');
    const expected = join(source, 'dist');
    const files = (await readdir(expected, { recursive: true })).sort();
    assert.deepEqual((await readdir(dist, { recursive: true })).sort(), files);
    for (const name of files.filter(name => name !== 'shared')) {
      assert.deepEqual(await readFile(join(dist, name)), await readFile(join(expected, name)), name);
    }
    const manifest = JSON.parse(await readFile(join(dist, 'manifest.webmanifest'), 'utf8'));
    assert.deepEqual([manifest.id, manifest.start_url, manifest.scope, manifest.display], ['/', '/', '/', 'standalone']);
    assert.match(await readFile(join(dist, 'sw.js'), 'utf8'), /const CACHE='fridge-[a-f0-9]{16}'/);
  },
  async 'fridge-bindings'({ project, source, directory }) {
    if (!project.exportProduction) return;
    const config = JSON.parse(await readFile(join(source, 'wrangler.jsonc'), 'utf8'));
    const actual = JSON.parse(await readFile(join(directory, 'wrangler.json'), 'utf8'));
    assert.ok(JSON.stringify(actual) === JSON.stringify(productionConfig(
      config, project.target, process.env.FRIDGE_D1_DATABASE_ID
    )), 'The fridge deployment configuration differs from the approved settings');
  },
  'wrangler-dry-run'({ source, directory }) {
    return dryRun(source, directory, ['--config', 'wrangler.json', '--no-bundle']);
  }
};
