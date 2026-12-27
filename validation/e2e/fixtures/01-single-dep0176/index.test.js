import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileExists } from './index.js';

test('fileExists detects existing and missing files', () => {
  assert.equal(fileExists(new URL('./package.json', import.meta.url)), true);
  assert.equal(fileExists(new URL('./does-not-exist.txt', import.meta.url)), false);
});
