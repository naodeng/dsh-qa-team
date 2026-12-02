import assert from 'node:assert/strict';
import test from 'node:test';

import { CUSTOM_TEAM_COLOR, namesBot, ownTeamView, teamIdFor, teamTiming, teamView } from '../lib/teams.mjs';

test('team views expose a template without optional lead, desk, and member fields', () => {
  const view = teamView({
    id: 'bare',
    name: { en: 'Bare', zh: '空团队' },
    tagline: { en: '', zh: '' },
    description: { en: '', zh: '' },
    color: '#123456',
    kickoff: { en: '', zh: '' },
    bots: [{
      key: 'reviewer',
      handle: 'reviewer',
      name: { en: 'Reviewer', zh: '审查员' },
      color: '#123456',
      bio: { en: '', zh: '' },
      dshSkills: ['qa-skill'],
      apps: ['github'],
    }],
  }, { dshSkillNames: new Set(['qa-skill']), appIds: new Set(['github']) });

  assert.equal('lead' in view, false);
  assert.deepEqual(view.desk, []);
  assert.deepEqual(view.bots[0].skills, [{ name: 'qa-skill', source: 'dsh', available: true }]);
  assert.deepEqual(view.bots[0].apps, [{ id: 'github', available: true }]);
  assert.deepEqual(view.bots[0].tasks, []);
});

test('custom team identity, name matching, and daily timing accept their empty-input paths', () => {
  assert.deepEqual(ownTeamView('qa-team', null, null), {
    id: 'qa-team',
    name: { en: 'qa-team', zh: 'qa-team' },
    tagline: { en: '', zh: '' },
    color: CUSTOM_TEAM_COLOR,
    custom: true,
    members: [],
    lead: null,
  });
  assert.equal(teamIdFor(null, new Set()), 'team');
  assert.equal(namesBot(null, null), false);
  assert.equal(namesBot('This is for @coder.', { handle: 'coder', name: 'Other' }), true);
  assert.equal(namesBot('Hello there', { handle: 'coder', name: 'AB' }), false);
  assert.equal(namesBot('Hello there', { name: 'AB' }), false);
  assert.equal(namesBot('中文名', { name: '中文名' }), false);
  assert.deepEqual(teamTiming('daily 9:05', 'Asia/Shanghai'), { kind: 'daily', daily: { time: '09:05:00', time_zone: 'Asia/Shanghai' } });
  assert.throws(() => teamTiming('not a schedule', 'UTC'), /bad team task time/);
});
