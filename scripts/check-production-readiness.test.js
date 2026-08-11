const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');

const repositoryRoot = path.resolve(__dirname, '..');

test('production-readiness contract covers deployable services, public pages, and safe release copy', () => {
  const result = spawnSync(process.execPath, ['scripts/check-production-readiness.js'], {
    cwd: repositoryRoot,
    encoding: 'utf8',
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Production readiness repository contracts passed/);
});
