import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  OUT_OF_SCOPE_RULES,
  SESSION_APPROVAL_LEVELS,
  SESSION_APPROVAL_MODES,
  describeCategoryForApproval,
  describeWhyStillAsking,
  readStartupApprovalMode,
  reviewApprovalRequest,
  sessionModeWaives,
} from '../../src/core/approvalModes.js';
import { classifyToolInvocation, isToolBypassable, requiresToolApproval } from '../../src/core/toolPolicy.js';
import { ToolApprovalManager } from '../../src/core/toolApprovalManager.js';
import type { SessionApprovalMode, ToolInvocationPolicy, ToolRiskCategory } from '../../src/types.js';

const CATEGORIES: ToolRiskCategory[] = [
  'read', 'workspace-write', 'terminal-read', 'terminal-write', 'git-read', 'git-write',
  'network', 'network-read', 'audio-input', 'audio-output',
];
const RISKS: Array<ToolInvocationPolicy['risk']> = ['low', 'medium', 'high'];
const TOOLS = [undefined, 'file-write', 'file-delete', 'memory-delete', 'git-worktree', 'terminal-run', 'npm-scripts'];
const arbitraryCall = fc.record({
  category: fc.constantFrom(...CATEGORIES),
  risk: fc.constantFrom(...RISKS),
  toolName: fc.constantFrom(...TOOLS),
});

describe('the approval ladder', () => {
  it('declares one level per mode, most careful first', () => {
    expect(SESSION_APPROVAL_LEVELS.map(level => level.mode)).toEqual([...SESSION_APPROVAL_MODES]);
    expect(SESSION_APPROVAL_MODES).toEqual(['ask', 'accept-edits', 'auto', 'bypass']);
  });

  it('never asks at a lower level about something a higher level let through', () => {
    fc.assert(fc.property(arbitraryCall, ({ category, risk, toolName }) => {
      const policy = { category, risk, summary: 'x' };
      const waived = SESSION_APPROVAL_MODES.map(mode => sessionModeWaives(mode, policy, toolName));
      for (let index = 1; index < waived.length; index += 1) {
        if (waived[index - 1]) { expect(waived[index]).toBe(true); }
      }
    }));
  });

  it('holds the ceiling at every level, Bypass included', () => {
    fc.assert(fc.property(arbitraryCall, fc.constantFrom(...SESSION_APPROVAL_MODES), ({ category, risk, toolName }, mode) => {
      const policy = { category, risk, summary: 'x' };
      if (!isToolBypassable(policy)) {
        expect(sessionModeWaives(mode, policy, toolName)).toBe(false);
      }
    }));
  });

  it('Ask waives nothing on its own; the configured policy decides', () => {
    for (const category of CATEGORIES) {
      expect(sessionModeWaives('ask', { category, risk: 'low', summary: 'x' }, 'file-read')).toBe(false);
    }
  });

  it('Accept edits lets through reads, workspace edits and checks, and nothing that leaves the machine', () => {
    const waives = (category: ToolRiskCategory) =>
      sessionModeWaives('accept-edits', { category, risk: 'high', summary: 'x' }, 'file-write');
    const through: ToolRiskCategory[] = ['read', 'git-read', 'workspace-write', 'terminal-read'];
    const asks: ToolRiskCategory[] = ['terminal-write', 'git-write', 'network', 'network-read', 'audio-input', 'audio-output'];
    expect(through.filter(waives)).toEqual(through);
    expect(asks.filter(waives)).toEqual([]);
  });

  it.each(['file-delete', 'memory-delete', 'git-worktree'])('Accept edits and Auto still ask before %s; Bypass does not', toolName => {
    const policy = { category: 'workspace-write' as const, risk: 'high' as const, summary: 'x' };
    expect(sessionModeWaives('accept-edits', policy, toolName)).toBe(false);
    expect(sessionModeWaives('auto', policy, toolName)).toBe(false);
    expect(sessionModeWaives('bypass', policy, toolName)).toBe(true);
  });

  it('does not guess that an unnamed workspace write is not a deletion', () => {
    expect(sessionModeWaives('accept-edits', { category: 'workspace-write', risk: 'high', summary: 'x' })).toBe(false);
    expect(sessionModeWaives('accept-edits', { category: 'terminal-read', risk: 'medium', summary: 'x' })).toBe(true);
  });

  it('declares what no level waives, and which of those are refusals rather than prompts', () => {
    expect(OUT_OF_SCOPE_RULES.map(rule => rule.id)).toEqual(expect.arrayContaining([
      'scope.outside-workspace', 'scope.irreversible-remote', 'scope.untrusted-instructions', 'scope.capability-off',
    ]));
    expect(OUT_OF_SCOPE_RULES.find(rule => rule.id === 'scope.outside-workspace')?.enforced).toBe('refuses');
    expect(OUT_OF_SCOPE_RULES.find(rule => rule.id === 'scope.irreversible-remote')?.enforced).toBe('asks');
  });

  it('explains why a level is still asking, and names the ceiling when that is the reason', () => {
    expect(describeWhyStillAsking('bypass', { category: 'network', risk: 'high', summary: 'push' })).toContain('even under Bypass');
    expect(describeWhyStillAsking('accept-edits', { category: 'git-write', risk: 'high', summary: 'commit' })).toContain('Accept edits');
    expect(describeWhyStillAsking('ask', { category: 'git-write', risk: 'high', summary: 'commit' })).toBeUndefined();
  });

  it('Accept edits never waives a Workflow write (docs/guided-github-workflow.md)', async () => {
    const reviewer = async () => '{"decision":"approve","reason":"ok"}';
    const workflow = {
      kind: 'workflow' as const, name: 'createIssue', intent: 'File the issue', args: {}, workflowLevel: 'auto',
      policy: { category: 'network' as const, risk: 'medium' as const, summary: 'create an issue' },
    };
    expect(await reviewApprovalRequest('accept-edits', workflow, reviewer)).toMatchObject({ decision: 'ask' });
  });

  it('names every category on the "Allow all … for this task" button', () => {
    for (const category of CATEGORIES) {
      expect(describeCategoryForApproval(category).length).toBeGreaterThan(3);
    }
  });
});

describe('the startup level', () => {
  it('starts at Ask when nothing is set', () => {
    expect(readStartupApprovalMode(undefined, true)).toEqual({ mode: 'ask' });
    expect(readStartupApprovalMode({}, true)).toEqual({ mode: 'ask' });
  });

  it.each(['accept-edits', 'auto', 'bypass'] as const)('starts at the user value %s', mode => {
    expect(readStartupApprovalMode({ globalValue: mode }, true)).toEqual({ mode });
  });

  it('ignores a workspace value in either direction, and says so', () => {
    const raised = readStartupApprovalMode({ workspaceValue: 'bypass' }, true);
    expect(raised.mode).toBe('ask');
    expect(raised.note).toContain('ignored');
    const lowered = readStartupApprovalMode({ globalValue: 'auto', workspaceFolderValue: 'ask' }, true);
    expect(lowered.mode).toBe('auto');
    expect(lowered.note).toContain('ignored');
  });

  it('starts an untrusted workspace at Ask whatever the user value', () => {
    const result = readStartupApprovalMode({ globalValue: 'bypass' }, false);
    expect(result.mode).toBe('ask');
    expect(result.note).toContain('not trusted');
  });

  it.each([true, 'BYPASS', 'autopilot', 3])('reads an unrecognised value %j as Ask', value => {
    const result = readStartupApprovalMode({ globalValue: value }, true);
    expect(result.mode).toBe('ask');
    expect(result.note).toContain('unrecognised');
  });
});

/**
 * The turn that prompted this: "Run a project-wide gap analysis", then "fix
 * this autonomously" twice, under the default policy. The calls are the ones
 * its "What Atlas did" summaries list; the summaries say only "ran commands",
 * so those are represented by the checks the replies say were run. Every one
 * of the 22 built-ins graded by
 * the unknown-tool fallback was at the ceiling, so `npm-scripts` (11 calls),
 * `diagnostics`, `log-file-tail` and `framework-detect` asked even after
 * Autopilot was switched on.
 */
const TURN_CALLS: Array<[string, Record<string, unknown>]> = [
  ...Array.from({ length: 17 }, () => ['directory-list', { path: '.' }] as [string, Record<string, unknown>]),
  ['framework-detect', {}],
  ...Array.from({ length: 50 }, () => ['file-read', { path: 'src/x.ts' }] as [string, Record<string, unknown>]),
  ...Array.from({ length: 5 }, () => ['text-search', { query: 'x' }] as [string, Record<string, unknown>]),
  ['log-file-tail', { action: 'read' }],
  ['diagnostics', {}],
  ['diff-preview', {}],
  ['file-write', { path: 'vitest.config.ts', content: 'x' }],
  ...Array.from({ length: 5 }, () => ['file-edit', { path: 'package.json' }] as [string, Record<string, unknown>]),
  ...Array.from({ length: 6 }, () => ['npm-scripts', { action: 'run', script: 'test' }] as [string, Record<string, unknown>]),
  ...Array.from({ length: 5 }, () => ['npm-scripts', { action: 'run', script: 'typecheck' }] as [string, Record<string, unknown>]),
  ...Array.from({ length: 8 }, () => ['terminal-run', { command: 'npm', args: ['run', 'test'] }] as [string, Record<string, unknown>]),
  ...Array.from({ length: 4 }, () => ['terminal-run', { command: 'git', args: ['status'] }] as [string, Record<string, unknown>]),
];

/**
 * How many cards the operator sees for those calls at a level, answering each
 * the way that level's own cards make cheapest: "Allow all … for this task" at
 * Ask, otherwise the card itself. Mirrors the gate's order — policy filter,
 * then the manager.
 */
function promptsFor(mode: SessionApprovalMode, answer: 'allow-once' | 'allow-category'): number {
  const manager = new ToolApprovalManager();
  manager.setApprovalMode(mode);
  let prompts = 0;
  for (const [toolName, args] of TURN_CALLS) {
    const policy = classifyToolInvocation(toolName, args);
    if (!requiresToolApproval('ask-on-write', policy) || manager.shouldBypass('task-1', policy, toolName)) {
      continue;
    }
    prompts += 1;
    if (answer === 'allow-category' && isToolBypassable(policy)) {
      manager.bypassCategory('task-1', policy.category);
    }
  }
  return prompts;
}

describe('the turn that raised about twenty approval cards', () => {
  it('no longer reaches the ceiling with any of its calls', () => {
    const atCeiling = TURN_CALLS.filter(([name, args]) => !isToolBypassable(classifyToolInvocation(name, args)));
    expect(atCeiling).toEqual([]);
  });

  it('asks nothing under Bypass', () => {
    expect(promptsFor('bypass', 'allow-once')).toBe(0);
  });

  it('asks nothing under Accept edits or Auto: it only reads, edits and runs checks', () => {
    expect(promptsFor('accept-edits', 'allow-once')).toBe(0);
    expect(promptsFor('auto', 'allow-once')).toBe(0);
  });

  it('asks once per kind of action under Ask when the card is answered "Allow all … for this task"', () => {
    // File changes and checks: two cards, where every call used to be one.
    expect(promptsFor('ask', 'allow-category')).toBe(2);
    expect(promptsFor('ask', 'allow-once')).toBeGreaterThan(20);
  });
});
