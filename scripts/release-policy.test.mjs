import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import {checkRegistryEntry, hashDirectory, verifyPackage} from './release.mjs';

test('private project metadata cannot select weaker verification or a different target', () => {
  const project = {requiredChecks: ['release-regression', 'wrangler-dry-run'], target: 'fixture'};
  const policy = {fitness: createHash('sha256').update(JSON.stringify(project)).digest('hex')};
  assert.doesNotThrow(() => checkRegistryEntry({fitness: {target: project.target, requiredChecks: project.requiredChecks}},
    policy, 'fitness'));
  for (const changed of [{...project, target: 'other'}, {...project, requiredChecks: ['wrangler-dry-run']}]) {
    assert.throws(() => checkRegistryEntry({fitness: changed}, policy, 'fitness'), /differ from protected release policy/);
  }
  assert.throws(() => checkRegistryEntry({unknown: project}, policy, 'unknown'), /absent from protected release policy/);
});

test('a build without the required checks or with replaced files cannot reach the proof job', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'release-policy-'));
  t.after(() => rm(dir, {recursive: true, force: true}));
  const worker = join(dir, 'worker.js');
  await writeFile(worker, 'export default {};');
  await writeFile(join(dir, 'wrangler.json'), JSON.stringify({name: 'fixture-ci', main: 'worker.js'}));
  const project = {kind: 'worker', target: 'fixture', dryRunTarget: 'fixture-ci', requiredChecks: ['required']};
  const digest = await hashDirectory(dir);
  assert.equal(await verifyPackage(project, dir, {required() {}}, '.', digest), digest);
  await assert.rejects(verifyPackage(project, dir, {}, '.', digest), /Missing approved check/);
  await assert.rejects(verifyPackage(project, dir, {required() { throw new Error('test failed'); }}, '.', digest), /test failed/);
  await assert.rejects(verifyPackage(project, dir, {required: () => writeFile(worker, 'replaced')}, '.', digest),
    /changed during verification/);
  await assert.rejects(verifyPackage(project, dir, {required() {}}, '.', digest), /differs from the prepared artifact/);
});
