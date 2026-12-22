import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

test('docs-site dependencies resolve from public npm', () => {
  const { packages } = JSON.parse(readFileSync(new URL('../docs-site/package-lock.json', import.meta.url), 'utf8'));
  assert.ok(packages['node_modules/@syntax-syllogism/docs-theme']?.resolved);

  for (const [name, { resolved }] of Object.entries(packages)) {
    if (resolved) {
      assert.ok(resolved.startsWith('https://registry.npmjs.org/'), `${name} resolves from ${resolved}`);
    }
  }
});
