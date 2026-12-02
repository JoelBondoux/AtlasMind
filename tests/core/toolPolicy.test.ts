import { describe, expect, it } from 'vitest';
import {
  classifyBuiltinToolInvocation,
  classifyToolInvocation,
  isToolBypassable,
  requiresToolApproval,
} from '../../src/core/toolPolicy.ts';
import { DRY_RUN_BUILTIN_TABLE } from '../../src/core/dryRun.ts';

describe('classifyToolInvocation terminal safety', () => {
  it('classifies node inline execution as terminal-write', () => {
    const policy = classifyToolInvocation('terminal-run', {
      command: 'node',
      args: ['-e', 'console.log(1)'],
    });

    expect(policy.category).toBe('terminal-write');
    expect(policy.risk).toBe('high');
  });

  it('classifies node version checks as terminal-read', () => {
    const policy = classifyToolInvocation('terminal-run', {
      command: 'node',
      args: ['--version'],
    });

    expect(policy.category).toBe('terminal-read');
  });

  it('keeps npm run test classified as terminal-read', () => {
    const policy = classifyToolInvocation('terminal-run', {
      command: 'npm',
      args: ['run', 'test'],
    });

    expect(policy.category).toBe('terminal-read');
  });

  it('classifies docker compose logs as terminal-read', () => {
    const policy = classifyToolInvocation('docker-cli', {
      args: ['compose', 'logs', 'api', '--tail', '100'],
    });

    expect(policy.category).toBe('terminal-read');
  });

  it('classifies docker compose up as terminal-write', () => {
    const policy = classifyToolInvocation('docker-cli', {
      args: ['compose', 'up', '-d'],
    });

    expect(policy.category).toBe('terminal-write');
    expect(policy.risk).toBe('high');
  });

  it('classifies in-memory specialist guidance as a low-risk read', () => {
    const policy = classifyToolInvocation('specialist-guidance', {
      topic: 'accessibility',
    });

    expect(policy.category).toBe('read');
    expect(policy.risk).toBe('low');
  });
});

describe('git skills are graded by what they do, not by the unknown-tool fallback', () => {
  it('grades git-log, git-blame, and diff-preview as reads', () => {
    // Before being named here they fell through to the unknown-tool rule and
    // graded `network`/high — which denied git-log in a read-only turn and put
    // "invoke external tool" in the approval dialog for a local history read.
    expect(classifyToolInvocation('git-log', {}).category).toBe('git-read');
    expect(classifyToolInvocation('git-blame', {}).category).toBe('git-read');
    expect(classifyToolInvocation('diff-preview', {}).category).toBe('read');
  });

  it('grades git-branch by action', () => {
    expect(classifyToolInvocation('git-branch', { action: 'list' }).category).toBe('git-read');
    expect(classifyToolInvocation('git-branch', { action: 'create' })).toMatchObject({ category: 'git-write', risk: 'medium' });
    expect(classifyToolInvocation('git-branch', { action: 'delete' })).toMatchObject({ category: 'git-write', risk: 'high' });
    expect(classifyToolInvocation('git-branch', { action: 'delete', remote: true })).toMatchObject({ category: 'network', risk: 'high' });
    // Unreadable args grade as the write, never the read.
    expect(classifyToolInvocation('git-branch', {}).category).toBe('git-write');
  });

  it('grades git-worktree removal as a workspace write', () => {
    expect(classifyToolInvocation('git-worktree', { action: 'list' }).category).toBe('git-read');
    expect(classifyToolInvocation('git-worktree', { action: 'prune' })).toMatchObject({ category: 'git-write', risk: 'medium' });
    expect(classifyToolInvocation('git-worktree', { action: 'remove' })).toMatchObject({ category: 'workspace-write', risk: 'high' });
    expect(classifyToolInvocation('git-worktree', {}).category).toBe('workspace-write');
  });

  it('grades git-stash by whether the entry survives', () => {
    expect(classifyToolInvocation('git-stash', { action: 'list' }).category).toBe('git-read');
    expect(classifyToolInvocation('git-stash', { action: 'show' }).category).toBe('git-read');
    expect(classifyToolInvocation('git-stash', { action: 'push' })).toMatchObject({ category: 'git-write', risk: 'medium' });
    expect(classifyToolInvocation('git-stash', { action: 'apply' })).toMatchObject({ category: 'git-write', risk: 'medium' });
    expect(classifyToolInvocation('git-stash', { action: 'pop' })).toMatchObject({ category: 'git-write', risk: 'high' });
    expect(classifyToolInvocation('git-stash', { action: 'drop' })).toMatchObject({ category: 'git-write', risk: 'high' });
  });

  it('grades fetch as a network read and pull, merge, and push as writes', () => {
    expect(classifyToolInvocation('git-fetch', {})).toMatchObject({ category: 'network-read', risk: 'medium' });
    expect(classifyToolInvocation('git-pull', {})).toMatchObject({ category: 'git-write', risk: 'high' });
    expect(classifyToolInvocation('git-merge', {})).toMatchObject({ category: 'git-write', risk: 'high' });
    expect(classifyToolInvocation('git-push', {})).toMatchObject({ category: 'network', risk: 'high' });
    expect(classifyToolInvocation('git-push', {}).summary).not.toContain('external tool');
  });

  it('grades a push by where it goes, and says why in the summary', () => {
    expect(classifyToolInvocation('git-push', { branch: 'develop' }))
      .toEqual({ category: 'network', risk: 'medium', summary: 'push the branch "develop" to origin' });
    expect(classifyToolInvocation('git-push', { remote: 'upstream', branch: 'feat/x' }).summary).toContain('upstream');
    // An unnamed branch cannot be graded: it is `main` exactly when it matters.
    expect(classifyToolInvocation('git-push', {}).summary).toMatch(/not named/);
    expect(classifyToolInvocation('git-push', { branch: 'main' }).summary).toMatch(/protected branch "main"/);
    expect(classifyToolInvocation('git-push', { tag: 'v1.2.3' }).summary).toMatch(/release workflow/);
    expect(classifyToolInvocation('git-push', { branch: 'develop', force: true }).summary).toMatch(/replacing the remote history/);
    // A blank branch is an unnamed one, not an ordinary one.
    expect(classifyToolInvocation('git-push', { branch: '   ' }).risk).toBe('high');
  });

  it('names exact-path staging in the commit approval summary', () => {
    const policy = classifyToolInvocation('git-commit', {
      message: 'fix: keep the tree scoped',
      paths: ['src/a.ts', 'tests/a.test.ts'],
    });

    expect(policy).toMatchObject({ category: 'git-write', risk: 'high' });
    expect(policy.summary).toContain('2 exact paths');
    expect(policy.summary).toContain('create a git commit containing only those paths');
  });

  it('keeps local read grades prompt-free under ask-on-write and gates the writes', () => {
    expect(requiresToolApproval('ask-on-write', classifyToolInvocation('git-log', {}))).toBe(false);
    // `git-fetch` reaches the remote, so it grades `network-read` and is gated
    // under every mode. See the remote-read test below for the reasoning.
    expect(requiresToolApproval('ask-on-write', classifyToolInvocation('git-fetch', {}))).toBe(true);
    expect(requiresToolApproval('ask-on-write', classifyToolInvocation('git-worktree', { action: 'remove' }))).toBe(true);
    expect(requiresToolApproval('ask-on-write', classifyToolInvocation('git-branch', { action: 'delete' }))).toBe(true);
    expect(requiresToolApproval('ask-on-external', classifyToolInvocation('git-fetch', {}))).toBe(true);
  });
});

describe('gh is graded by verb, as git is', () => {
  const gh = (...args: string[]) => classifyToolInvocation('terminal-run', { command: 'gh', args });

  it('treats reads as reads', () => {
    for (const args of [['pr', 'list'], ['pr', 'view', '42'], ['issue', 'list'], ['run', 'view'], ['pr', 'checks'], ['repo', 'view'], ['auth', 'status']]) {
      expect(gh(...args).category, args.join(' ')).toBe('terminal-read');
    }
  });

  it('treats writes as writes', () => {
    for (const args of [['pr', 'create'], ['pr', 'merge', '42'], ['pr', 'comment', '42'], ['issue', 'close', '7'], ['release', 'create'], ['pr', 'edit']]) {
      expect(gh(...args).category, args.join(' ')).toBe('terminal-write');
    }
  });

  it('grades an unrecognised verb as a write', () => {
    // gh adds subcommands regularly; guessing "probably a read" is the
    // expensive direction to be wrong in.
    expect(gh('pr', 'somethingnew').category).toBe('terminal-write');
    expect(gh('brandnewnamespace', 'list').category).toBe('terminal-write');
  });

  it('always grades gh api as a write', () => {
    // Arbitrary by design — `gh api -X DELETE …` is an ordinary invocation.
    expect(gh('api', 'repos/o/n').category).toBe('terminal-write');
    expect(gh('api', '--method', 'GET', 'repos/o/n').category).toBe('terminal-write');
  });

  it('is not fooled by a global flag that takes a value', () => {
    // `--hostname github.com` shifts every positional along, so index-based
    // parsing read the namespace as "github.com" and fell through — in the
    // permissive direction, which is the one that matters.
    expect(gh('--hostname', 'github.com', 'pr', 'merge', '1').category).toBe('terminal-write');
    expect(gh('--hostname', 'github.com', 'pr', 'list').category).toBe('terminal-read');
  });

  it('does not mistake a flag value for the namespace', () => {
    expect(gh('issue', 'create', '--title', 'pr', '--body', 'list').category).toBe('terminal-write');
  });

  it('names what will run, so an approval prompt can be read', () => {
    expect(gh('pr', 'merge', '42').summary).toContain('gh pr merge');
  });
});

describe('MCP tools are graded for what they do, not for their namespace', () => {
  // Every MCP tool arrives as `mcp:<server>:<tool>`, and READ_LIKE_PREFIXES
  // matches with startsWith — so the read list was unreachable for exactly the
  // tools it was written for, and `mcp:supabase:list_tables` graded network/high,
  // identically to a delete. With a couple of servers connected a single question
  // became a wall of dialogs, which is how an approval mode stops meaning
  // anything.
  it.each([
    'mcp:supabase:list_tables',
    'mcp:github:get_issue',
    'mcp:learn:microsoft_docs_search',
    'mcp:m365:outlook_email_search',
  ])('grades %s as network-read', name => {
    const policy = classifyToolInvocation(name, {});
    expect(policy.category).toBe('network-read');
    expect(policy.risk).toBe('low');
  });

  it('never grades a remote read as a plain local read', () => {
    // The distinction is the point: it mutates nothing, but it always leaves the
    // machine and may be carrying the operator's data out with it.
    expect(classifyToolInvocation('mcp:gmail:get_message', {}).category).not.toBe('read');
  });

  it.each([
    'mcp:gmail:send_message',
    'mcp:supabase:apply_migration',
    'mcp:shopify:create-product',
    'mcp:supabase:execute_sql',
  ])('keeps %s at high risk', name => {
    expect(classifyToolInvocation(name, {}).risk).toBe('high');
  });

  it('keeps the segment rule away from local tools', () => {
    // `web-fetch` contains "fetch". Matching a read verb anywhere in a *local*
    // tool name would make it a plain read — and the CLI gate, which permits
    // read-only tooling without opt-in, would start permitting network calls.
    // They are classified by name now, as remote reads — never as plain reads.
    expect(classifyToolInvocation('web-fetch', { url: 'https://example.com' }).category).toBe('network-read');
    expect(classifyToolInvocation('http-request', {}).category).toBe('network-read');
    expect(classifyToolInvocation('http-request', { method: 'POST' }).category).toBe('network');
  });

  it('gates a remote read under every mode that asks about anything', () => {
    // A remote read changes nothing *and* carries data off the machine, and
    // `ask-on-write` used to exempt it on the first half of that sentence
    // alone. Under the default mode a connected server's `get_customer_data`
    // then ran and shipped whatever it was asked for with no prompt at all.
    //
    // The dialog volume that exemption bought is handled by
    // `ToolApprovalManager.bypassCategory` instead: the first prompt of a task
    // can approve the category for the rest of it. One dialog per task, never
    // zero. `allow-safe-readonly` is the one mode that still lets it through,
    // because it asks *did this change something?* and the honest answer is no.
    const policy = classifyToolInvocation('mcp:github:get_issue', {});
    expect(policy.category).toBe('network-read');
    expect(requiresToolApproval('ask-on-write', policy)).toBe(true);
    expect(requiresToolApproval('ask-on-external', policy)).toBe(true);
    expect(requiresToolApproval('always-ask', policy)).toBe(true);
  });

  it('never lets a remote read pass under a mode that gates local writes', () => {
    // The property, rather than one tool name: no mode may treat reaching a
    // third-party service as quieter than editing a file locally.
    const remote = classifyToolInvocation('mcp:github:get_issue', {});
    const localWrite = classifyToolInvocation('file-write', { path: 'a.ts' });
    for (const mode of ['always-ask', 'ask-on-write', 'ask-on-external'] as const) {
      if (requiresToolApproval(mode, localWrite)) {
        expect(requiresToolApproval(mode, remote)).toBe(true);
      }
    }
  });
});

describe('every built-in skill is classified on purpose', () => {
  // `DRY_RUN_BUILTIN_TABLE`'s keys are asserted equal to the registered
  // built-in ids by tests/core/dryRun.orchestrator.test.ts, so walking them
  // walks the registry.
  const BUILTIN_IDS = Object.keys(DRY_RUN_BUILTIN_TABLE);
  const ARG_SHAPES: Array<Record<string, unknown>> = [
    {}, { action: 'list' }, { action: 'run', script: 'build' }, { action: 'start', name: 'x' }, { action: 'apply' },
  ];

  it.each(BUILTIN_IDS)('%s never reaches the unknown-tool fallback', id => {
    // The fallback grades a name with no read verb `network`/`high` — the pair
    // no bypass may waive — so a built-in that reached it prompted under
    // Autopilot as though it were an unidentified external tool.
    for (const args of ARG_SHAPES) {
      expect(classifyBuiltinToolInvocation(id, args), `${id} ${JSON.stringify(args)}`).toBeDefined();
    }
  });

  it('agrees with the dry run about which built-ins are local reads', () => {
    // Two surfaces, one fact: a skill the dry run trusts to run because every
    // context call it makes is a read must not be graded as anything else here.
    for (const [id, row] of Object.entries(DRY_RUN_BUILTIN_TABLE)) {
      if (row.class !== 'local-read') { continue; }
      expect(['read', 'git-read'], id).toContain(classifyToolInvocation(id, {}).category);
    }
  });

  it('puts only genuinely irreversible remote changes at the ceiling', () => {
    const atCeiling = BUILTIN_IDS.filter(id => !isToolBypassable(classifyToolInvocation(id, {})));
    // git-push with no branch named cannot be pre-approved (see classifyGitPushInvocation).
    expect(atCeiling).toEqual(['git-push']);
    expect(isToolBypassable(classifyToolInvocation('http-request', { method: 'DELETE', url: 'https://x' }))).toBe(false);
    expect(isToolBypassable(classifyToolInvocation('git-branch', { action: 'delete', remote: true }))).toBe(false);
  });

  it.each([
    ['diagnostics', {}, 'read'],
    ['framework-detect', {}, 'read'],
    ['log-file-tail', { action: 'read' }, 'read'],
    ['workspace-observability', {}, 'read'],
    ['code-symbols', {}, 'read'],
    ['memory-delete', { path: 'ideas/x.md' }, 'workspace-write'],
    ['rename-symbol', {}, 'workspace-write'],
    ['code-action', { action: 'list' }, 'read'],
    ['code-action', { action: 'apply' }, 'workspace-write'],
    ['test-run', {}, 'terminal-read'],
    ['code-format', {}, 'terminal-write'],
    ['npm-scripts', {}, 'read'],
    ['npm-scripts', { action: 'list' }, 'read'],
    ['debug-launch', {}, 'read'],
    ['debug-launch', { action: 'start', name: 'Run' }, 'terminal-write'],
    ['debug-session', { action: 'evaluate' }, 'terminal-write'],
    ['debug-breakpoint', { action: 'add' }, 'workspace-write'],
    ['web-fetch', { url: 'https://example.com' }, 'network-read'],
    ['simple-browser', { url: 'https://example.com' }, 'network-read'],
    ['exa-search', {}, 'network-read'],
    ['discover-resources', {}, 'network-read'],
    ['http-request', { url: 'https://x', body: '{}' }, 'network'],
  ] as const)('%s %j is %s', (id, args, category) => {
    expect(classifyToolInvocation(id, { ...args }).category).toBe(category);
  });

  it.each(['test', 'build', 'lint', 'compile', 'deploy', 'publish:release'])(
    'npm-scripts run %s grades exactly as terminal-run npm run %s',
    script => {
      const viaSkill = classifyToolInvocation('npm-scripts', { action: 'run', script });
      const viaCommand = classifyToolInvocation('terminal-run', { command: 'npm', args: ['run', script] });
      expect({ category: viaSkill.category, risk: viaSkill.risk }).toEqual({ category: viaCommand.category, risk: viaCommand.risk });
    },
  );

  it('an unrecognised npm-scripts action is the run, as the skill treats it', () => {
    expect(classifyToolInvocation('npm-scripts', { action: 'execute', script: 'deploy' }).category).toBe('terminal-write');
  });

  it('keeps model-chosen text in a summary to one bounded line', () => {
    const summary = classifyToolInvocation('web-fetch', { url: `https://example.com/\n${'a'.repeat(400)}` }).summary;
    expect(summary).not.toContain('\n');
    expect(summary.length).toBeLessThan(140);
  });

  it('leaves a name it does not ship to the fallback', () => {
    expect(classifyBuiltinToolInvocation('mcp:github:delete_repo', {})).toBeUndefined();
    expect(classifyToolInvocation('mcp:github:delete_repo', {})).toMatchObject({ category: 'network', risk: 'high' });
  });
});
