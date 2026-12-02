import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

const fixtureDatabase = '00000000-0000-4000-8000-000000000000';
const releaseHarness = JSON.parse(await readFile(new URL('./dtr-release-checks.json', import.meta.url), 'utf8'));
const assetSettings = {
  'drive-save.js': [['fixture-dtr-folder', 'folder', 2], ['dtr-owner@example.test', 'owner', 1]],
  'dtr-import.js': [['dtr-ci.apps.googleusercontent.com', 'client', 1], ['fixture-picker-key', 'picker', 1]],
  'gmail-send.js': [['dtr-owner@example.test', 'owner', 1]],
  'index.html': [['dtr-owner@example.test', 'owner', 1]],
};

function isolatedEnv(scratch) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:(?:CLOUDFLARE|CF)_|DTR_RELEASE_SETTINGS$|GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY)$)/i.test(key)));
  return { ...env, CI: 'true', WRANGLER_SEND_METRICS: 'false', XDG_CONFIG_HOME: scratch };
}

export function productionSettings(raw = process.env.DTR_RELEASE_SETTINGS) {
  let settings;
  try { settings = JSON.parse(raw); } catch { throw Error('Missing or malformed protected DTR production settings'); }
  const patterns = {
    database: /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/,
    client: /^[a-z0-9-]+\.apps\.googleusercontent\.com$/,
    owner: /^[a-z0-9_.+-]+@[a-z0-9.-]+\.[a-z]{2,}$/i,
    folder: /^[A-Za-z0-9_-]{10,}$/,
    picker: /^AIza[A-Za-z0-9_-]{30,}$/,
  };
  for (const [key, pattern] of Object.entries(patterns)) {
    assert.ok(typeof settings?.[key] === 'string' && pattern.test(settings[key]), 'Invalid protected DTR setting: ' + key);
  }
  assert.ok(settings.database !== fixtureDatabase && settings.owner !== 'dtr-owner@example.test' &&
    settings.client !== 'dtr-ci.apps.googleusercontent.com' && settings.folder !== 'fixture-dtr-folder',
  'DTR production settings must not use fixtures');
  return settings;
}

export function configFor(project, settings) {
  assert.equal(project.target, 'dtr-mobile');
  assert.equal(project.dryRunTarget, 'dtr-mobile-ci');
  const config = {
    name: project.dryRunTarget,
    main: 'worker.js',
    compatibility_date: '2026-11-03',
    compatibility_flags: ['nodejs_compat'],
    workers_dev: true,
    preview_urls: false,
    assets: {
      directory: './dist',
      binding: 'ASSETS',
      run_worker_first: true,
      not_found_handling: '404-page',
    },
    vars: {
      APP_ORIGIN: 'https://dtr-ci.example.test',
      GOOGLE_CLIENT_ID: 'dtr-ci.apps.googleusercontent.com',
      GOOGLE_ALLOWED_EMAIL: 'dtr-owner@example.test',
    },
    d1_databases: [{ binding: 'SYNC_DB', database_name: 'dtr-ci', database_id: fixtureDatabase }],
  };
  if (!project.exportProduction) return config;
  settings ??= productionSettings();
  delete config.vars;
  return {
    ...config, name: project.target, keep_vars: true,
    d1_databases: [{ binding: 'SYNC_DB', database_name: 'dtr-mobile-sync', database_id: settings.database }],
  };
}

export function configuredAsset(path, bytes, settings) {
  const replacements = assetSettings[path];
  if (!replacements) return bytes;
  let text = bytes.toString('utf8');
  for (const [marker, key, count] of replacements) {
    assert.equal(text.split(marker).length - 1, count, 'DTR configuration marker changed: ' + path + '/' + key);
    text = text.replaceAll(marker, settings[key]);
  }
  return Buffer.from(text);
}

async function wranglerDryRun(cwd, args, collect) {
  const scratch = await mkdtemp(join(tmpdir(), 'dtr-release-'));
  try {
    const wrangler = process.env.DTR_WRANGLER_BIN ??
      join(process.env.RUNNER_TEMP, 'wrangler/node_modules/wrangler/bin/wrangler.js');
    const out = join(scratch, 'bundle');
    execFileSync(process.execPath, [wrangler, 'deploy', '--dry-run', '--outdir', out, ...args], {
      cwd, env: isolatedEnv(scratch), stdio: 'inherit',
    });
    await collect?.(out);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function nodeCheck(source, ...args) {
  execFileSync(process.execPath, args, {
    cwd: source, env: isolatedEnv(tmpdir()), stdio: 'inherit',
  });
}

export async function checkReleaseHarness(source) {
  for (const [path, digest] of Object.entries(releaseHarness)) {
    const bytes = await readFile(join(source, path));
    const normalized = /\.(?:mjs|js|sql)$/.test(path) ? bytes.toString('utf8').replaceAll('\r\n', '\n') : bytes;
    assert.ok(createHash('sha256').update(normalized).digest('hex') === digest,
      'DTR release check differs from the protected version: ' + path);
  }
}

async function setupFixtures(source) {
  await checkReleaseHarness(source);
  await mkdir(join(source, '.sites-runtime'), { recursive: true });
  nodeCheck(source, 'qa/make-fixtures.mjs');
}

async function assetPaths(directory) {
  const entries = await readdir(directory, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    assert.ok(entry.isDirectory() || entry.isFile(), 'Expected a regular DTR asset: ' + entry.name);
  }
  return entries.filter(entry => entry.isFile())
    .map(entry => relative(directory, join(entry.parentPath, entry.name))).sort();
}

export async function prepare({ project, source, directory }) {
  const settings = project.exportProduction ? productionSettings() : null;
  const config = configFor(project, settings);
  await checkReleaseHarness(source);
  const buildConfig = join(source, 'wrangler-ci.json');
  // The independent verify job runs the full source regression before approving the package.
  await writeFile(buildConfig, JSON.stringify({
    ...configFor({ ...project, exportProduction: false }), main: 'worker/index.js',
  }), { flag: 'wx' });
  try {
    await wranglerDryRun(source, ['--config', buildConfig], async out => {
      assert.deepEqual((await readdir(out)).sort(), ['README.md', 'index.js', 'index.js.map']);
      await mkdir(directory);
      await copyFile(join(out, 'index.js'), join(directory, 'worker.js'));
      await cp(join(source, 'dist'), join(directory, 'dist'), { recursive: true });
      if (settings) {
        for (const path of Object.keys(assetSettings)) {
          const asset = join(directory, 'dist', path);
          await writeFile(asset, configuredAsset(path, await readFile(asset), settings));
        }
      }
      await writeFile(join(directory, 'wrangler.json'), JSON.stringify(config, null, 2) + '\n');
    });
  } finally {
    await rm(buildConfig);
  }
}

export const checks = {
  async 'release-regression'({ source }) {
    await setupFixtures(source);
    nodeCheck(source, '--test', 'release-checks.test.mjs');
    nodeCheck(source, 'release-checks.mjs');
  },
  async 'dtr-assets'({ directory, source, project }) {
    assert.deepEqual((await readdir(directory)).sort(), ['dist', 'worker.js', 'wrangler.json']);
    const dist = join(directory, 'dist');
    const sourceDist = join(source, 'dist');
    const paths = await assetPaths(dist);
    assert.deepEqual(paths, await assetPaths(sourceDist));
    const settings = project.exportProduction ? productionSettings() : null;
    for (const path of paths) {
      const original = await readFile(join(sourceDist, path));
      const expected = settings ? configuredAsset(path, original, settings) : original;
      assert.ok((await readFile(join(dist, path))).equals(expected), 'DTR asset differs from approved bytes: ' + path);
    }
    const html = await readFile(join(dist, 'index.html'), 'utf8');
    assert.match(html, /name="apple-mobile-web-app-title" content="DTR"/);
    assert.match(html, /rel="apple-touch-icon" href="\/apple-touch-icon\.png\?/);
    const icon = await readFile(join(dist, 'apple-touch-icon.png'));
    assert.equal(icon.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    await readFile(join(dist, 'boot.js'));
    await readFile(join(dist, 'app.js'));
  },
  async 'dtr-bindings'({ project, directory }) {
    assert.ok(isDeepStrictEqual(JSON.parse(await readFile(join(directory, 'wrangler.json'), 'utf8')), configFor(project)),
      'DTR bindings differ from approved settings');
    const worker = (await import(pathToFileURL(join(directory, 'worker.js')))).default;
    const env = {
      ...configFor({ ...project, exportProduction: false }).vars,
      ...(project.exportProduction ? { APP_ORIGIN: project.origin } : {}),
      SESSION_SECRET: 'synthetic-session-secret-for-release-checks',
      ASSETS: { fetch: () => new Response('synthetic asset') },
    };
    const request = path => worker.fetch(new Request(env.APP_ORIGIN + path), env);
    const home = await request('/');
    assert.equal(home.status, 302);
    assert.equal(home.headers.get('location'), env.APP_ORIGIN + '/auth/login');
    assert.equal((await request('/apple-touch-icon.png')).status, 200);
    assert.equal((await request('/app.js')).status, 401);
    assert.equal((await request('/api/sync')).status, 401);
  },
  'wrangler-dry-run'({ directory }) {
    return wranglerDryRun(directory, ['--config', 'wrangler.json', '--no-bundle']);
  },
};
