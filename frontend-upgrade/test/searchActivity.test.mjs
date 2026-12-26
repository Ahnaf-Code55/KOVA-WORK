import test from 'node:test';
import assert from 'node:assert/strict';
import { searchActivity } from '../src/components/outputLogic.ts';

test('search activity presents the query without command flags or paths', () => {
  assert.equal(searchActivity("rg -n 'agent engine|UI' frontend-upgrade/src"), 'agent engine and UI');
  assert.equal(searchActivity('rg --files src'), 'src');
  assert.equal(searchActivity('npm run build'), null);
  assert.equal(searchActivity('[redacted]'), null);
});
