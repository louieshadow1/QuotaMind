import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';

// Also inspect comments and test inputs. Only report the location of a match.
const credential = /\b(?:oc_sk_[A-Za-z0-9_]{12,}|sk-[A-Za-z0-9_-]{24,}|gh[pousr]_[a-zA-Z0-9]{30,}|github_pat_[\w]{25,}|eyJ[\w-]{12,}\.[\w-]{12,}\.[\w-]{12,})\b|-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----/;

test('credential check detects literals in comments and test fixtures', () => {
  assert.ok(credential.test('// example: oc_sk_' + 'A'.repeat(20)));
  assert.ok(credential.test("const key = 'sk-" + 'b'.repeat(32) + "';"));
  assert.ok(!credential.test("const prefix = 'oc_sk_';"));
});

test('application source, tests and public documentation omit credential literals', async () => {
  const hits = [];
  for (const folder of ['', 'lib/', 'public/', 'test/', 'docs/', 'packaging/windows/']) {
    const dir = new URL('../' + folder, import.meta.url);
    for (const file of await readdir(dir, { withFileTypes: true })) {
      if (!file.isFile() || !/\.(?:m?js|md|ps1|cmd|html|css|sh|vbs|json)$/i.test(file.name)) continue;
      const lines = (await readFile(new URL(file.name, dir), 'utf8')).split('\n');
      lines.forEach((line, index) => {
        if (credential.test(line)) hits.push(folder + file.name + ':' + (index + 1));
      });
    }
  }
  assert.deepEqual(hits, [], 'Check these lines for credentials: ' + hits.join(', '));
});
