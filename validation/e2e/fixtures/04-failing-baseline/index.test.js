import assert from 'node:assert/strict';
import { test } from 'node:test';

test('deliberately failing baseline test', () => {
  assert.equal(1, 2);
});
