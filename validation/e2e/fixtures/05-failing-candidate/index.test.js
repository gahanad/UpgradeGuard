import assert from 'node:assert/strict';
import { test } from 'node:test';

test('passes on Node 22 baseline, fails on Node 24 candidate', () => {
  const major = Number(process.versions.node.split('.')[0]);
  assert.equal(major, 22, `Expected Node 22 for pass; running on Node ${process.versions.node}`);
});
