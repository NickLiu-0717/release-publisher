import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import test from 'node:test';
import {checkRegistryEntry} from './release.mjs';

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
