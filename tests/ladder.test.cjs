'use strict';

const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { createLadder } = require('../ladder.cjs');

const { execFileSync } = require('node:child_process');

test('accounts and standings persist, stay separate, and save each match once', () => {
  const dir = mkdtempSync(join(tmpdir(), 'snake-ladder-'));
  try {
    execFileSync(process.execPath, [join(__dirname, 'fixtures', 'ladder-lifecycle.cjs'), join(dir, 'accounts.sqlite')], {stdio:'pipe'});
  } finally {
    rmSync(dir, {recursive:true, force:true});
  }
});

test('ranked storage requires a configured persistent file', () => {
  assert.equal(createLadder(), null);
  assert.throws(() => createLadder({ path: ':memory:' }), /SQLite file path/);
});
