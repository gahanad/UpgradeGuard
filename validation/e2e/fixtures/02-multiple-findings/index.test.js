import assert from 'node:assert/strict';
import { test } from 'node:test';
import { canRead } from './index.js';

test('canRead returns true for package.json', () => {
  assert.equal(canRead(new URL('./package.json', import.meta.url)), true);
});
