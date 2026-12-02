import assert from 'node:assert/strict';
import test from 'node:test';

import { ABILITIES, denyFor, disabledAbilities } from '../lib/abilities.mjs';

test('disabled ability ids require every associated tool to be denied', () => {
  assert.deepEqual(disabledAbilities([]), []);
  assert.deepEqual(disabledAbilities(['web_search']), []);
  assert.deepEqual(disabledAbilities(ABILITIES.flatMap((ability) => ability.tools)), ABILITIES.map((ability) => ability.id));
  assert.deepEqual(disabledAbilities(['web_search', 'web_fetch']), ['web']);
});

test('denyFor combines tools from selected abilities with extra tool names once', () => {
  const names = denyFor(['web', 'ask', 'missing', 'web'], ['plugin_manager', 'extra', 'web_search']);
  assert.deepEqual(names, ['plugin_manager', 'extra', 'web_search', 'web_fetch', 'ask_user_question']);
  assert.deepEqual(denyFor([]), []);
});
