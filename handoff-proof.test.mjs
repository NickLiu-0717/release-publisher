import assert from 'node:assert/strict';
import {generateKeyPairSync, sign} from 'node:crypto';
import test from 'node:test';
import {audience, verifyProof} from './handoff-proof.mjs';

const {privateKey, publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
const jwk = {...publicKey.export({format: 'jwk'}), kid: 'github-fixture', alg: 'RS256', use: 'sig'};
const expected = {
  repository: 'example/private', repositoryId: 100, branch: 'main', project: 'fitness', mode: 'production',
  artifactId: 42, digest: 'sha256:' + 'f'.repeat(64), runId: '111', attempt: 2,
  startedAt: '2026-12-02T08:00:00Z', completedAt: '2026-12-02T08:03:00Z',
};
const now = Date.parse('2026-12-02T08:10:00Z') / 1000;
const iat = Date.parse('2026-12-02T08:01:00Z') / 1000;
const claims = {
  iss: 'https://token.actions.githubusercontent.com',
  aud: audience(expected.project, expected.mode, expected.artifactId, expected.digest),
  repository: expected.repository, repository_id: String(expected.repositoryId), ref: 'refs/heads/main',
  event_name: 'workflow_dispatch', run_id: expected.runId, run_attempt: String(expected.attempt),
  job_workflow_ref: 'NickLiu-0717/release-publisher/.github/workflows/verified-handoff.yml@refs/heads/main',
  iat, nbf: iat, exp: iat + 300,
};
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url');
function token(overrides = {}, header = {}) {
  const input = encode({alg: 'RS256', kid: jwk.kid, ...header}) + '.' + encode({...claims, ...overrides});
  return input + '.' + sign('RSA-SHA256', Buffer.from(input), privateKey).toString('base64url');
}

test('signed proof accepts different controller commits without changing release policy', () => {
  for (const sourceSha of ['a'.repeat(40), 'b'.repeat(40)]) {
    verifyProof(token({sha: sourceSha}), [jwk], expected, now);
  }
});

test('signed proof is bound to the protected workflow, source, attempt, mode and exact archive', () => {
  const rejected = [
    token({iss: 'https://example.test'}),
    token({repository_id: '999'}),
    token({repository: 'example/other'}),
    token({ref: 'refs/heads/feature'}),
    token({event_name: 'push'}),
    token({run_id: '112'}),
    token({run_attempt: '1'}),
    token({job_workflow_ref: claims.job_workflow_ref.replace('/main', '/feature')}),
    token({job_workflow_ref: claims.job_workflow_ref.replace('refs/heads', 'refs/tags')}),
    token({aud: audience('calendar', 'production', 42, expected.digest)}),
    token({aud: audience('fitness', 'fixture', 42, expected.digest)}),
    token({aud: audience('fitness', 'production', 43, expected.digest)}),
    token({aud: audience('fitness', 'production', 42, 'sha256:' + '0'.repeat(64))}),
    token({iat: iat - 3600, nbf: iat - 3600, exp: iat - 3300}),
    token({}, {alg: 'none'}),
  ];
  for (const value of rejected) assert.throws(() => verifyProof(value, [jwk], expected, now));
  assert.throws(() => verifyProof(token(), [jwk], expected, now + 49 * 3600));
  const [header, body] = token().split('.');
  assert.throws(() => verifyProof(`${header}.${body}.${Buffer.alloc(256).toString('base64url')}`, [jwk], expected, now));
});
