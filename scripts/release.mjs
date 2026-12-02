import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFile, lstat, readdir, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { hashDirectory, safePath } from './artifact.mjs';

export { hashDirectory } from './artifact.mjs';

const sha = /^[a-f0-9]{40}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const keyPattern = /^[a-z0-9][a-z0-9-]*$/;
const repoPattern = /^[A-Za-z0-9][A-Za-z0-9-]*\/[A-Za-z0-9_.-]+$/;
const json = async path => JSON.parse(await readFile(path, 'utf8'));
const registry = resolve('controller-data/projects.json');
const approvedRegistry = new URL('../approved-projects.json', import.meta.url);

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (!value || typeof value !== 'object') return value;
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])]));
}

export function checkRegistryEntry(projects, approved, key) {
  assert.ok(Object.hasOwn(projects, key) && Object.hasOwn(approved, key), 'Project is absent from protected release policy');
  const fingerprint = createHash('sha256').update(JSON.stringify(canonical(projects[key]))).digest('hex');
  assert.equal(fingerprint, approved[key], 'Private project settings differ from protected release policy');
}

export function selectProject(projects, key, revision) {
  assert.match(key ?? '', keyPattern, 'Use an approved project key');
  assert.match(revision ?? '', sha, 'Use the full source commit SHA');
  assert.ok(Object.hasOwn(projects, key), 'Unknown production project');
  const config = projects[key];
  assert.match(config.repository ?? '', repoPattern, 'Project has not been connected to an approved source repository');
  assert.match(config.adapter ?? '', keyPattern, 'Project has no approved release adapter');
  assert.match(config.branch ?? '', /^[A-Za-z0-9][A-Za-z0-9/_-]*$/, 'Project has no approved source branch');
  assert.ok(Array.isArray(config.requiredChecks) && config.requiredChecks.length &&
    config.requiredChecks.every(name => keyPattern.test(name)), 'Missing approved checks');
  assert.match(config.target, keyPattern, 'Invalid approved Cloudflare target');
  assert.ok(['pages', 'worker'].includes(config.kind), 'Unknown Cloudflare product');
  if (Object.hasOwn(config, 'dryRunTarget')) {
    assert.equal(config.kind, 'worker', 'Dry-run target overrides require a Worker');
    assert.match(config.dryRunTarget, keyPattern, 'Invalid isolated dry-run target');
    assert.notEqual(config.dryRunTarget, config.target, 'Dry-run target must differ from production');
  }
  assert.ok(['windows-latest', 'ubuntu-latest'].includes(config.runner), 'Unsupported build runner');
  const origin = new URL(config.origin);
  assert.equal(origin.protocol, 'https:');
  assert.equal(origin.href, origin.origin + '/', 'Expected a production origin, without a path');
  return { ...config, key, revision, environment: 'production-' + key };
}

function configPath(path) {
  assert.equal(typeof path, 'string', 'Expected a staged relative path');
  return safePath(path.replace(/^\.\//, ''));
}

export function selectExport(project, exportRequested, publishRequested) {
  if (!exportRequested) return project;
  assert.ok(['fitness', 'calendar', 'split', 'fridge', 'ledger', 'dtr', 'password', 'media-library', 'poe2'].includes(project.key), 'Production handoff is not enabled for this project');
  assert.ok(project.dryRunTarget && !publishRequested, 'Production handoff cannot publish from the private controller');
  return { ...project, exportProduction: true };
}

async function checkPackage(project, directory) {
  if (project.kind === 'pages') {
    assert.deepEqual(await readdir(directory), ['public'], 'Pages expects a prebuilt public directory only');
    assert.ok((await lstat(join(directory, 'public', 'index.html'))).isFile(), 'Missing Pages entry');
    return ['pages', 'deploy', 'public', '--project-name', project.target, '--branch', 'main', '--no-bundle'];
  }
  const config = await json(join(directory, 'wrangler.json'));
  const target = project.exportProduction ? project.target : project.dryRunTarget ?? project.target;
  assert.equal(config.name, target, 'Worker target differs from the approved target');
  assert.equal(config.build, undefined, 'A deployment package cannot run a build hook');
  assert.equal(config.env, undefined, 'A deployment package must freeze the production environment');
  assert.equal(config.account_id, undefined, 'Use the account configured in the protected deployment environment');
  assert.ok(!Object.hasOwn(config, 'containers'), 'Containers need a separate approved publishing adapter');
  const main = configPath(config.main);
  assert.ok((await lstat(join(directory, main))).isFile(), 'Missing prebuilt Worker entry');
  if (config.assets) {
    const assets = configPath(config.assets.directory);
    assert.ok((await lstat(join(directory, assets))).isDirectory(), 'Missing verified Worker assets');
  }
  return ['deploy', '--config', 'wrangler.json', '--name', project.target, '--no-bundle'];
}

export async function verifyPackage(project, directory, checks, source, preparedDigest) {
  assert.ok(project.requiredChecks.length > 0, 'No approved validation configured for this project');
  const before = await hashDirectory(directory);
  if (project.dryRunTarget) {
    assert.match(preparedDigest ?? '', digestPattern, 'Missing prepared artifact digest');
    assert.equal(before, preparedDigest, 'The downloaded artifact differs from the prepared artifact');
  }
  await checkPackage(project, directory);
  for (const name of project.requiredChecks) {
    assert.ok(Object.hasOwn(checks, name) && typeof checks[name] === 'function', 'Missing approved check: ' + name);
    await checks[name]({ project, directory, source, hashDirectory });
  }
  assert.equal(await hashDirectory(directory), before, 'The deployment package changed during verification');
  return before;
}

async function output(name, value) {
  await appendFile(process.env.GITHUB_OUTPUT, name + '=' + value + '\n');
}

async function run() {
  const [mode, key, revision, input] = process.argv.slice(2);
  assert.ok(['plan', 'prepare', 'verify'].includes(mode), 'Protected validation cannot upload');
  const projects = await json(registry);
  checkRegistryEntry(projects, await json(approvedRegistry), key);
  const project = selectExport(selectProject(projects, key, revision),
    process.env.RELEASE_EXPORT === 'true', process.env.RELEASE_PUBLISH === 'true');
  if (mode === 'plan') {
    assert.ok(!project.dryRunTarget || input !== 'true', 'A dry-run-only project cannot publish');
    for (const name of ['repository', 'runner', 'environment', 'branch']) await output(name, project[name]);
    const [sourceOwner, sourceName] = project.repository.split('/');
    await output('source_owner', sourceOwner);
    await output('source_name', sourceName);
    await output('dry_run_target', project.dryRunTarget ?? '');
    return;
  }
  const directory = resolve('candidate');
  if (mode === 'prepare' || mode === 'verify') {
    const adapter = await import(new URL('../adapters/' + project.adapter + '.mjs', import.meta.url));
    const source = resolve('source');
    if (mode === 'prepare' || project.dryRunTarget) {
      const result = spawnSync('git', ['rev-parse', 'HEAD'], { cwd: source, encoding: 'utf8' });
      assert.equal(result.status, 0, 'Cannot verify the approved source revision');
      assert.equal(result.stdout.trim(), project.revision, 'Approved branch has changed; request the current revision');
    }
    if (mode === 'prepare') {
      await adapter.prepare({ project, source, directory });
      const digest = await hashDirectory(directory);
      await checkPackage(project, directory);
      if (project.dryRunTarget) await output('prepared_digest', digest);
    } else {
      await output('digest', await verifyPackage(project, directory, adapter.checks, source, process.env.PREPARED_DIGEST));
    }
    return;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await run();
