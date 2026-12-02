import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

export function safePath(path) {
  assert.equal(typeof path, 'string');
  const parts = path.split('/');
  for (const part of parts) {
    assert.match(part, /^[A-Za-z0-9_.-]+$/, 'Unsupported release path: ' + path);
    assert.ok(part !== '.' && part !== '..', 'Release path escapes the package: ' + path);
    assert.ok(!/^\.(?:env|dev\.vars|git|wrangler)(?:\.|$)/i.test(part), 'Private working file in package: ' + path);
    assert.ok(!/\.(?:vault|sqlite3?|db|pem|pfx|key)$/i.test(part), 'Data or credential file in package: ' + path);
  }
  return path;
}

export async function hashDirectory(directory) {
  assert.ok((await lstat(directory)).isDirectory(), 'Release package must be a directory');
  const files = [];
  async function visit(relative) {
    for (const entry of await readdir(join(directory, relative), { withFileTypes: true })) {
      const path = safePath(relative ? relative + '/' + entry.name : entry.name);
      if (entry.isDirectory()) await visit(path);
      else {
        assert.ok(entry.isFile(), 'Only regular release files may be published: ' + path);
        files.push(path);
      }
    }
  }
  await visit('');
  assert.ok(files.length, 'Release package is empty');
  const hash = createHash('sha256');
  for (const path of files.sort()) {
    const data = await readFile(join(directory, path));
    hash.update(JSON.stringify([path, createHash('sha256').update(data).digest('hex')]));
  }
  return hash.digest('hex');
}
