import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cp, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';

const expectedHarness = JSON.parse(await readFile(new URL('./password-checks.json', import.meta.url)));
const assets = {
  directory: './dist-worker', binding: 'ASSETS', run_worker_first: true,
  html_handling: 'none', not_found_handling: 'none',
};
function configFor(project) {
  return {
    name: project.exportProduction ? project.target : project.dryRunTarget,
    main: 'worker.js',
    compatibility_date: '2026-11-20',
    workers_dev: Boolean(project.exportProduction),
    preview_urls: false,
    keep_vars: true,
    assets,
    vars: { VAULT_HOST: project.exportProduction ? new URL(project.origin).hostname : 'password-ci.example.test' },
  };
}

async function checkHarness(source) {
  for (const [path, expected] of Object.entries(expectedHarness)) {
    const text = (await readFile(join(source, path), 'utf8')).replaceAll('\r\n', '\n');
    assert.equal(createHash('sha256').update(text).digest('hex'), expected, 'Protected vault source differs: ' + path);
  }
}

async function isolatedRun(cwd, task) {
  const root = await realpath(tmpdir());
  const scratch = await realpath(await mkdtemp(join(root, 'password-release-')));
  assert.equal(dirname(scratch), root);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(?:(?:CLOUDFLARE|CF)_|GITHUB_(?:ENV|OUTPUT|PATH|STATE|STEP_SUMMARY)$)/i.test(key)));
  Object.assign(env, { CI: 'true', WRANGLER_SEND_METRICS: 'false', XDG_CONFIG_HOME: scratch, WRANGLER_LOG_PATH: join(scratch, 'wrangler.log') });
  try {
    await task(scratch, args => execFileSync(process.execPath, args, { cwd, env, stdio: 'inherit' }));
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

function wrangler() {
  return process.env.PASSWORD_WRANGLER_BIN ?? join(process.env.RUNNER_TEMP, 'wrangler/node_modules/wrangler/bin/wrangler.js');
}

export async function prepare({ project, source, directory }) {
  await checkHarness(source);
  await isolatedRun(source, async (scratch, run) => {
    const bundle = join(scratch, 'bundle');
    run([wrangler(), 'deploy', '--dry-run', '--outdir', bundle]);
    assert.deepEqual((await readdir(bundle)).sort(), ['README.md', 'worker.js', 'worker.js.map']);
    await mkdir(directory);
    await copyFile(join(bundle, 'worker.js'), join(directory, 'worker.js'));
    await cp(join(source, 'dist-worker'), join(directory, 'dist-worker'), { recursive: true });
    await writeFile(join(directory, 'wrangler.json'), JSON.stringify(configFor(project), null, 2) + '\n');
  });
}

async function compareAssets(source, candidate) {
  const paths = async directory => (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter(entry => !entry.isDirectory()).map(entry => relative(directory, join(entry.parentPath, entry.name))).sort();
  const expected = await paths(source);
  assert.deepEqual(await paths(candidate), expected);
  for (const path of expected) assert.deepEqual(await readFile(join(candidate, path)), await readFile(join(source, path)), path);
}

export const checks = {
  async 'release-regression'({ source, directory }) {
    await checkHarness(source);
    await isolatedRun(source, async (scratch, run) => {
      const bundle = join(scratch, 'bundle');
      run([wrangler(), 'deploy', '--dry-run', '--outdir', bundle]);
      assert.deepEqual(await readFile(join(directory, 'worker.js')), await readFile(join(bundle, 'worker.js')));
      await compareAssets(join(source, 'dist-worker'), join(directory, 'dist-worker'));
    });
  },
  async 'password-settings'({ project, directory }) {
    assert.deepEqual(JSON.parse(await readFile(join(directory, 'wrangler.json'), 'utf8')), configFor(project));
  },
  async 'wrangler-dry-run'({ directory }) {
    await isolatedRun(directory, async (scratch, run) => {
      run([wrangler(), 'deploy', '--config', 'wrangler.json', '--no-bundle', '--dry-run', '--outdir', join(scratch, 'bundle')]);
    });
  },
};
