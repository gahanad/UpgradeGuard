import assert from 'node:assert/strict';
import { test } from 'node:test';
import { hasFile } from './index.js';

test('hasFile works on package.json', () => {
  assert.equal(hasFile(new URL('./package.json', import.meta.url)), true);
});
