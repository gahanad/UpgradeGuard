import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fileExists } from './index.js';

test('clean project fileExists works', () => {
  assert.equal(fileExists(new URL('./package.json', import.meta.url)), true);
});
