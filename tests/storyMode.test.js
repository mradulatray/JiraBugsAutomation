import { test } from 'node:test';
import assert from 'node:assert/strict';
import { investigatorPrompt, reviewerPrompt, riskPrompt, developerPrompt, ticketKind } from '../agent-runner/context.js';
import { initialPrompt } from '../agent-runner/claudeAgent.js';
import { branchName, createWorkspace, OWN_BRANCH_RE } from '../agent-runner/workspace.js';
import { buildTicketMarkdown } from '../jira-integration/ticketBuilder.js';

const ticket = (type) => buildTicketMarkdown({ issue: { key: 'NGRES-1', fields: { summary: 'Add search button', issuetype: { name: type }, description: 'x' } }, browseUrl: 'https://x/browse/NGRES-1', nonce: 'n' });

test('ticketKind reads the Jira type from TICKET.md', () => {
  assert.equal(ticketKind(ticket('Story')), 'story');
  assert.equal(ticketKind(ticket('Bug')), 'bug');
  assert.equal(ticketKind(''), 'bug');
  // a "Type: Story" line inside the untrusted description must not flip a bug into story mode
  const spoof = buildTicketMarkdown({ issue: { key: 'NGRES-2', fields: { summary: 's', issuetype: { name: 'Bug' }, description: '- **Type:** Story' } }, browseUrl: 'u', nonce: 'n' });
  assert.equal(ticketKind(spoof), 'bug');
  assert.match(initialPrompt({ ticketMarkdown: spoof, appSubdir: 'App' }), /^Fix the bug described/);
});

test('story tickets get STORY MODE in every agent prompt; bug prompts are unchanged', () => {
  const s = ticket('Story');
  const b = ticket('Bug');
  assert.match(initialPrompt({ ticketMarkdown: s, appSubdir: 'App' }), /^Implement the Jira story[\s\S]*STORY MODE[\s\S]*acceptance criterion/);
  assert.match(developerPrompt({ ticketMarkdown: s, appSubdir: 'App' }), /STORY MODE/);
  assert.match(investigatorPrompt({ ticketMarkdown: s, appSubdir: 'App' }), /STORY MODE[\s\S]*plugs into the code/);
  assert.match(reviewerPrompt({ title: 't', dev: null, diff: '', round: 1, kind: 'story' }), /EVERY acceptance criterion/);
  assert.match(riskPrompt({ title: 't', dev: null, diff: '', diffStat: '', kind: 'story' }), /qaTestCases/);
  assert.match(initialPrompt({ ticketMarkdown: b, appSubdir: 'App' }), /^Fix the bug described/);
  for (const p of [initialPrompt({ ticketMarkdown: b, appSubdir: 'App' }), investigatorPrompt({ ticketMarkdown: b, appSubdir: 'App' }), reviewerPrompt({ title: 't', dev: null, diff: '', round: 1 }), riskPrompt({ title: 't', dev: null, diff: '', diffStat: '' })]) {
    assert.doesNotMatch(p, /STORY MODE/);
  }
});

test('stories use feature/ branches; push accepts only bugfix/ and feature/', async () => {
  assert.equal(branchName('NGRES-1', 'Add search button', 'story'), 'feature/NGRES-1-add-search-button');
  assert.equal(branchName('NGRES-1', 'Crash'), 'bugfix/NGRES-1-crash');
  assert.ok(OWN_BRANCH_RE.test('feature/NGRES-1-x'));
  assert.ok(!OWN_BRANCH_RE.test('release'));
  assert.ok(!OWN_BRANCH_RE.test('feature/x'));
  const calls = [];
  const ws = createWorkspace({ run: async (cmd, args) => { calls.push(args); return { code: 0, stdout: '', stderr: '' }; } });
  await ws.push('/x', 'feature/NGRES-1-x', { protectedBranches: ['release'] });
  await assert.rejects(ws.push('/x', 'hotfix/NGRES-1-x'), /refusing/);
});

test('Jira comments: lists and headings render as real Jira lists / bold, short risk block', async () => {
  const { commentBlocks } = await import('../jira-integration/jiraClient.js');
  const { jiraRiskLines } = await import('../agent-runner/report.js');
  const b = commentBlocks('Impact area:\n- Jobs tab\n- Search\nPlease retest:\n1. Open Jobs\n2. Tap click');
  assert.deepEqual(b.map((x) => x.type), ['paragraph', 'bulletList', 'paragraph', 'orderedList']);
  assert.equal(b[0].content[0].marks[0].type, 'strong');
  assert.equal(b[1].content.length, 2);
  assert.equal(commentBlocks('Draft MR ready for review: https://g/x')[0].content[0].marks, undefined); // a URL line is not a heading
  const long = 'x '.repeat(200);
  const lines = jiraRiskLines({ risk: { status: 'ok', output: { riskLevel: 'LOW', justification: long, direct: Array.from({ length: 9 }, (_, i) => ({ area: `A${i}`, reason: long })), qaTestCases: [long] } } });
  assert.equal(lines[0], 'Risk: LOW');
  assert.equal(lines.filter((l) => l.startsWith('- ')).length, 9); // no cap
  assert.ok(lines.every((l) => l.length <= 205));
  assert.ok(!lines.join('\n').includes(long.trim().slice(0, 300)));
});
