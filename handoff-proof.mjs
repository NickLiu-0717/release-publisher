import assert from 'node:assert/strict';
import {createPublicKey, verify} from 'node:crypto';
import {readFileSync, writeFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

const issuer = 'https://token.actions.githubusercontent.com';
const verifier = 'NickLiu-0717/release-publisher/.github/workflows/verified-handoff.yml@refs/heads/main';
const lifetime = 48 * 60 * 60;
const skew = 60;

export function audience(project, mode, artifactId, digest) {
  assert.match(project, /^[a-z0-9][a-z0-9-]{0,39}$/);
  assert.ok(mode === 'production' || mode === 'fixture');
  assert.match(String(artifactId), /^[1-9][0-9]{0,19}$/);
  assert.match(digest, /^sha256:[a-f0-9]{64}$/);
  return `urn:release-handoff:${project}:${mode}:${artifactId}:${digest}`;
}

function tokenParts(token) {
  assert.ok(typeof token === 'string' && token.length <= 16384);
  assert.match(token, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
  const [head, body, signature] = token.split('.');
  const decode = part => JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
  return [decode(head), decode(body), Buffer.from(`${head}.${body}`), Buffer.from(signature, 'base64url')];
}

export function verifyProof(token, keys, expected, now = Math.floor(Date.now() / 1000)) {
  const [header, claims, message, signature] = tokenParts(token);
  assert.equal(header.alg, 'RS256');
  assert.equal(typeof header.kid, 'string');
  const matching = keys.filter(key => key.kid === header.kid && key.kty === 'RSA' &&
    (!key.use || key.use === 'sig') && (!key.alg || key.alg === 'RS256'));
  assert.equal(matching.length, 1);
  assert.ok(verify('RSA-SHA256', message, createPublicKey({key: matching[0], format: 'jwk'}), signature));
  const start = Date.parse(expected.startedAt) / 1000;
  const end = Date.parse(expected.completedAt) / 1000;
  assert.ok(end >= start);
  assert.equal(claims.iss, issuer);
  assert.equal(claims.aud, audience(expected.project, expected.mode, expected.artifactId, expected.digest));
  assert.equal(claims.repository, expected.repository);
  assert.equal(String(claims.repository_id), String(expected.repositoryId));
  assert.equal(claims.ref, `refs/heads/${expected.branch}`);
  assert.equal(claims.event_name, 'workflow_dispatch');
  assert.equal(claims.job_workflow_ref, verifier);
  assert.equal(String(claims.run_id), String(expected.runId));
  assert.equal(String(claims.run_attempt), String(expected.attempt));
  const {iat, nbf, exp} = claims;
  assert.ok([iat, nbf, exp].every(Number.isSafeInteger));
  assert.ok(iat >= start - skew && iat <= end + skew && iat <= now + skew && iat >= now - lifetime);
  assert.ok(nbf <= iat + skew && exp > iat && exp > nbf && exp - iat <= 900);
}

async function fetchJson(url, options) {
  const response = await fetch(url, {...options, redirect: 'error', signal: AbortSignal.timeout(10000)});
  assert.ok(response.ok);
  return response.json();
}

async function main() {
  const [mode, filename] = process.argv.slice(2);
  if (mode === 'verify') {
    const {token, expected} = JSON.parse(readFileSync(0, 'utf8'));
    const {keys} = await fetchJson(issuer + '/.well-known/jwks');
    verifyProof(token, keys, expected);
    return;
  }
  assert.equal(mode, 'issue');
  const {RELEASE_PROJECT, HANDOFF_MODE, HANDOFF_ID, HANDOFF_DIGEST, ACTIONS_ID_TOKEN_REQUEST_URL,
    ACTIONS_ID_TOKEN_REQUEST_TOKEN} = process.env;
  const endpoint = new URL(ACTIONS_ID_TOKEN_REQUEST_URL);
  assert.equal(endpoint.protocol, 'https:');
  endpoint.searchParams.set('audience', audience(RELEASE_PROJECT, HANDOFF_MODE, HANDOFF_ID, `sha256:${HANDOFF_DIGEST}`));
  const {value} = await fetchJson(endpoint, {headers: {Authorization: `Bearer ${ACTIONS_ID_TOKEN_REQUEST_TOKEN}`}});
  const [, claims] = tokenParts(value);
  assert.equal(claims.iss, issuer);
  assert.equal(claims.job_workflow_ref, verifier);
  writeFileSync(filename, value + '\n', {flag: 'wx', mode: 0o600});
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  try {
    await main();
  } catch {
    console.error('GitHub workflow proof could not be issued or verified.');
    process.exitCode = 1;
  }
}
