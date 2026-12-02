import type { ToolApprovalMode, ToolInvocationPolicy, ToolRiskCategory } from '../types.js';
import { parseGhInvocation } from '../skills/terminalRun.js';
import { isProtectedBranch } from '../skills/gitPush.js';

export function getToolApprovalMode(value: string | undefined): ToolApprovalMode {
  switch (value) {
    case 'always-ask':
    case 'ask-on-write':
    case 'ask-on-external':
    case 'allow-safe-readonly':
      return value;
    default:
      return 'ask-on-write';
  }
}

export function classifyToolInvocation(
  toolName: string,
  args: Record<string, unknown>,
): ToolInvocationPolicy {
  return classifyBuiltinToolInvocation(toolName, args) ?? classifyUnknownToolName(toolName);
}

/**
 * The classification of a tool AtlasMind ships, or `undefined` for any other
 * name — which then goes to the name-based fallback.
 *
 * Split out so the fallback can be *asserted unreachable* for a built-in. Its
 * answer for a name with no read verb is `network`/`high`, the one pair no
 * bypass may waive, and that is the right answer for an MCP tool nobody can
 * identify and the wrong one for a skill whose source is in this repository.
 * Twenty-two built-ins reached it — `diagnostics`, `npm-scripts`,
 * `framework-detect` and `log-file-tail` among them — so a single "fix this"
 * turn raised about twenty approval cards that Autopilot and Bypass could not
 * answer, each worded as though the agent were calling an unidentified
 * external service. `tests/core/toolPolicy.test.ts` walks every registered
 * built-in through this function and fails on `undefined`.
 */
export function classifyBuiltinToolInvocation(
  toolName: string,
  args: Record<string, unknown>,
): ToolInvocationPolicy | undefined {
  switch (toolName) {
    case 'file-read':
    case 'file-search':
    case 'text-search':
    case 'directory-list':
    case 'memory-query':
    case 'git-status':
    case 'git-diff':
    case 'git-log':
    case 'git-blame':
    case 'diff-preview':
    case 'specialist-guidance':
    // Local reads. Each reaches only read members of the skill context, which
    // is also why `dryRun.ts` lets them run during a dry run (`local-read`).
    case 'diagnostics':
    case 'code-symbols':
    case 'framework-detect':
    case 'log-file-tail':
    case 'terminal-read':
    case 'vscode-extensions':
    case 'workspace-observability':
      return { category: toolName.startsWith('git-') ? 'git-read' : 'read', risk: 'low', summary: `run ${toolName}` };

    // Workspace edits made through the editor rather than through a file write:
    // the same answer as `file-edit`, and the same checkpoint before them.
    case 'memory-delete':
      return { category: 'workspace-write', risk: 'high', summary: 'delete an SSOT memory entry and its file' };
    case 'rename-symbol':
      return { category: 'workspace-write', risk: 'high', summary: 'rename a symbol in every file that references it' };
    case 'code-action':
      return args['action'] === 'list'
        ? { category: 'read', risk: 'low', summary: 'list the code actions available at a position' }
        : { category: 'workspace-write', risk: 'high', summary: 'apply a code action (a quick-fix or refactoring) to workspace files' };

    // A dedicated skill grades exactly as the raw command it replaces — the
    // rule `git-push` established. `npm-scripts run test` and `terminal-run npm
    // run test` are one action and must ask one question; anything other than
    // a listing is the run, matching the skill's own default.
    case 'npm-scripts': {
      const action = typeof args['action'] === 'string' ? args['action'] : 'list';
      if (action === 'list') {
        return { category: 'read', risk: 'low', summary: 'list the scripts in package.json' };
      }
      const script = typeof args['script'] === 'string' ? args['script'].trim() : '';
      return classifyTerminalInvocation({ command: 'npm', args: script ? ['run', script] : ['run'] });
    }
    // A test runner, as `npm test` is: it runs the repository's test code and
    // reports. `terminal-read` is that category's name for it.
    case 'test-run':
      return { category: 'terminal-read', risk: 'medium', summary: 'run the test suite (this runs the repository\'s own test code)' };
    // Runs a formatter process over files, and `npx` fetches one that is not
    // installed — `npx prettier --write` through `terminal-run` grades the same.
    case 'code-format':
      return { category: 'terminal-write', risk: 'high', summary: 'run a formatter over workspace files (npx may download it first)' };

    // Starting a debug configuration runs the program; evaluating in a live
    // session can call its functions. Both are running code, so both answer
    // to `allowTerminalWrite` like every other way of running it.
    case 'debug-launch':
      return (typeof args['action'] === 'string' ? args['action'] : 'list') === 'list'
        ? { category: 'read', risk: 'low', summary: 'list debug configurations' }
        : { category: 'terminal-write', risk: 'high', summary: `start the debug configuration "${clipForSummary(args['name'])}" (this runs the program)` };
    case 'debug-session':
      return (typeof args['action'] === 'string' ? args['action'] : 'list') === 'list'
        ? { category: 'read', risk: 'low', summary: 'list debug sessions' }
        : { category: 'terminal-write', risk: 'high', summary: 'evaluate an expression in the live debug session (it can call the program\'s functions)' };
    // Editor state, not files, and removed as easily as added.
    case 'debug-breakpoint': {
      const action = typeof args['action'] === 'string' ? args['action'] : 'list';
      return action === 'list'
        ? { category: 'read', risk: 'low', summary: 'list breakpoints' }
        : { category: 'workspace-write', risk: 'low', summary: `${action} breakpoints` };
    }

    // Reads that leave the machine. `network-read`, not `network`: they change
    // nothing elsewhere, so they are below the ceiling — but they carry
    // model-chosen text off the machine, so they still ask under the default
    // policy and still need a fresh approval once the turn has read untrusted
    // content (`contextProvenance.ts`). Destinations are screened by
    // `egressDestinationPolicy` whatever the approval says.
    case 'web-fetch':
      return { category: 'network-read', risk: 'medium', summary: `fetch ${clipForSummary(args['url'])}` };
    case 'simple-browser':
      return { category: 'network-read', risk: 'medium', summary: `open ${clipForSummary(args['url'])} in the editor's browser` };
    case 'exa-search':
      return { category: 'network-read', risk: 'medium', summary: 'search the web through Exa (the query leaves the machine)' };
    case 'discover-resources':
      return { category: 'network-read', risk: 'medium', summary: 'search Resource Discovery registries (the query leaves the machine)' };
    // The method decides, with the skill's own default: GET unless a body is
    // given. Anything that can change the other end stays at the ceiling.
    case 'http-request': {
      const method = typeof args['method'] === 'string'
        ? args['method'].toUpperCase()
        : typeof args['body'] === 'string' && args['body'] ? 'POST' : 'GET';
      return ['GET', 'HEAD', 'OPTIONS'].includes(method)
        ? { category: 'network-read', risk: 'medium', summary: `send an HTTP ${method} request to ${clipForSummary(args['url'])}` }
        : { category: 'network', risk: 'high', summary: `send an HTTP ${method} request to ${clipForSummary(args['url'])}, which can change something on that server` };
    }

    // Downloads refs from the configured remote and changes nothing in the
    // working tree — the same two answers as an MCP read: *will this change
    // something* (nothing a person is editing) and *does this leave the machine*
    // (yes), which is what `network-read` exists to say.
    case 'git-fetch':
      return { category: 'network-read', risk: 'medium', summary: 'fetch new commits and refs from the remote' };

    // Args decide, exactly as terminal-run's git grading does: listing branches
    // is a read, deleting one is not, and deleting one *on the remote* leaves
    // the machine. The permissive default when args are unreadable is refused —
    // an unknown action grades as the write.
    case 'git-branch': {
      if (args['action'] === 'list') {
        return { category: 'git-read', risk: 'low', summary: 'list git branches' };
      }
      if (args['action'] === 'delete' && args['remote'] === true) {
        return { category: 'network', risk: 'high', summary: 'delete a branch on the remote repository' };
      }
      const branchAction = typeof args['action'] === 'string' ? args['action'] : 'modify';
      return {
        category: 'git-write',
        risk: branchAction === 'delete' ? 'high' : 'medium',
        summary: `${branchAction} a git branch`,
      };
    }

    case 'git-worktree': {
      if (args['action'] === 'list') {
        return { category: 'git-read', risk: 'low', summary: 'list git worktrees' };
      }
      // Removal deletes a directory tree from disk; prune only drops stale
      // registrations of directories already gone.
      return args['action'] === 'prune'
        ? { category: 'git-write', risk: 'medium', summary: 'prune stale git worktree registrations' }
        : { category: 'workspace-write', risk: 'high', summary: 'remove a git worktree directory' };
    }

    case 'git-stash': {
      if (args['action'] === 'list' || args['action'] === 'show') {
        return { category: 'git-read', risk: 'low', summary: `run git stash ${args['action']}` };
      }
      const stashAction = typeof args['action'] === 'string' ? args['action'] : 'modify';
      // pop and drop both discard the stash entry; push and apply are recoverable.
      return {
        category: 'git-write',
        risk: stashAction === 'drop' || stashAction === 'pop' ? 'high' : 'medium',
        summary: `run git stash ${stashAction}`,
      };
    }

    case 'git-pull':
    case 'git-merge':
      return { category: 'git-write', risk: 'high', summary: `integrate changes using ${toolName}` };

    case 'git-push':
      return classifyGitPushInvocation(args);

    // Opening one of AtlasMind's own panels changes nothing. Gating it would be
    // friction with no risk behind it, and a navigation tool that prompts is one
    // the model learns not to reach for — which puts the operator back to being
    // told a menu path and finding it themselves. The destination is chosen from
    // a declared page list inside the skill, so this is not a command bridge.
    case 'atlasmind-open':
      return {
        category: 'read',
        risk: 'low',
        summary: `open the ${typeof args['page'] === 'string' ? args['page'] : 'requested'} page in AtlasMind`,
      };

    // Reading a setting is a read; changing one is a write to a file the project
    // usually commits, and it changes how the operator's tools behave from then
    // on. The skill additionally puts a modal naming the key and both values in
    // front of every write — this classification is the approval gate, not the
    // consent, and both have to hold.
    case 'atlasmind-settings':
      return args['action'] === 'set'
        ? {
            category: 'workspace-write',
            risk: 'high',
            summary: `change the AtlasMind setting ${typeof args['key'] === 'string' ? args['key'] : ''} (you will be asked to confirm the exact values)`.trim(),
          }
        : {
            category: 'read',
            risk: 'low',
            summary: `read the AtlasMind setting ${typeof args['key'] === 'string' ? args['key'] : ''}`.trim(),
          };

    case 'file-write':
    case 'file-edit':
    case 'file-move':
    case 'file-delete':
    case 'memory-write':
    case 'git-apply-patch':
      return { category: 'workspace-write', risk: 'high', summary: `modify workspace files using ${toolName}` };

    case 'git-commit': {
      const pathCount = Array.isArray(args['paths'])
        ? args['paths'].filter(path => typeof path === 'string').length
        : 0;
      return {
        category: 'git-write',
        risk: 'high',
        summary: pathCount > 0
          ? `stage ${pathCount} exact path${pathCount === 1 ? '' : 's'} and create a git commit containing only those paths in the workspace repository`
          : 'create a git commit in the workspace repository',
      };
    }

    case 'rollback-checkpoint':
      return { category: 'workspace-write', risk: 'high', summary: 'restore the most recent automatic checkpoint' };

    // A handoff performs nothing itself — it runs another model, and every tool
    // that model reaches for goes through this same gate on its own account. So
    // the risk being approved here is *spend*, not action, and the summary says
    // so: somebody deciding whether to allow it needs to know that saying yes
    // does not pre-approve whatever the delegate goes on to do.
    //
    // Classified explicitly rather than left to the unknown-tool fallback, which
    // would call it `network` — safe, but a label that would tell a user their
    // assistant was about to reach the internet, which it is not.
    case 'agent-handoff':
      return {
        category: 'read',
        risk: 'medium',
        summary: `ask ${typeof args['agent_id'] === 'string' ? args['agent_id'] : 'another agent'} a question`
          + ' (it runs with your permissions; its own tool use is approved separately)',
      };

    // Releases the full text of a quarantined third-party result into the task.
    // It reads nothing new from anywhere, so it is a read — but the orchestrator
    // never lets it through on the approval mode alone: it always reaches the
    // gate as a fresh approval (`quarantine.raw-release`), because releasing that
    // text is exactly the decision the quarantined reader exists to put in front
    // of a person. See `quarantinedReader.ts`.
    case 'quarantine-read':
      return {
        category: 'read',
        risk: 'medium',
        summary: `show the agent the full text of quarantined third-party result ${typeof args['handle'] === 'string' ? args['handle'].slice(0, 12) : ''}`.trim()
          + ' (it was withheld from the agent; it is still somebody else\'s text)',
      };

    case 'terminal-run':
      return classifyTerminalInvocation(args);

    case 'docker-cli':
      return classifyDockerInvocation(args);

    default:
      return undefined;
  }
}

/** A model-chosen value shown in an approval summary: one line, bounded. */
function clipForSummary(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    return '(not given)';
  }
  const line = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim();
  return line.length > 120 ? `${line.slice(0, 117)}…` : line;
}

/**
 * What no bypass may waive.
 *
 * Autopilot and per-task bypass answer *stop asking me about this*, which is a
 * reasonable thing to want and the reason the modes exist. What they should not
 * be able to answer is *and never ask me again about anything*, because
 * `shouldBypass` returned `true` for every category once autopilot was on — and
 * autopilot is offered as an answer to any approval dialog, so a single click
 * on a low-risk tool bought unattended approval for the rest of the session.
 *
 * The ceiling is deliberately **narrow**: one pair, reached by a handful of
 * argument shapes and by the unknown-tool fallback — and, by test, by no
 * built-in skill classified by name except the push shapes below. A ceiling
 * over every `high` would prompt on
 * ordinary file writes, and the friction that gets a gate switched off wholesale
 * is a worse outcome than the gate being slightly permissive — the same
 * reasoning that gave `network-read` its own category.
 *
 * The pair it does cover is the one where all three are true at once: it leaves
 * this machine, it changes something there, and it cannot be taken back. That
 * is a `git push` to a protected branch, of a tag, with force, or to a branch
 * the call does not name (an ordinary push to a named working branch grades
 * `medium` — see {@link classifyGitPushInvocation}), deleting a remote branch,
 * an `http-request` with a method that can change the other end, and — the
 * case that matters most —
 * **any external tool AtlasMind could not identify**, since an unrecognised MCP
 * tool falls here by name and was previously auto-approved under autopilot.
 *
 * `terminal-write` is deliberately absent. It has a ceiling already
 * (`atlasmind.allowTerminalWrite`, default off, checked before any bypass), and
 * that setting is the product's stated decision about model-run commands;
 * adding a second per-invocation one would make autopilot useless for the
 * autonomous runs it exists to serve.
 */
export const NEVER_BYPASSABLE_TOOLS: ReadonlyArray<{
  category: ToolRiskCategory;
  risk: ToolInvocationPolicy['risk'];
  reason: string;
}> = [
  {
    category: 'network',
    risk: 'high',
    reason: 'It changes something on another machine and cannot be undone from here.',
  },
];

/**
 * Why this invocation cannot be bypassed, or `undefined` if it can.
 *
 * Returns the reason rather than a boolean so a surface can say *why* it is
 * still asking after the operator switched autopilot on — a dialog that
 * reappears with no explanation reads as a bug in the bypass.
 */
export function toolBypassCeiling(policy: ToolInvocationPolicy): string | undefined {
  return NEVER_BYPASSABLE_TOOLS
    .find(rule => rule.category === policy.category && rule.risk === policy.risk)
    ?.reason;
}

export function isToolBypassable(policy: ToolInvocationPolicy): boolean {
  return toolBypassCeiling(policy) === undefined;
}

export function requiresToolApproval(mode: ToolApprovalMode, policy: ToolInvocationPolicy): boolean {
  switch (mode) {
    case 'always-ask':
      return true;
    case 'ask-on-write':
      // `network-read` is gated, and the reasoning that once exempted it was
      // half an answer. It is true that it mutates nothing locally; it is also
      // true that it is the only read category that carries the operator's data
      // *off the machine*. A connected MCP server's `get_customer_data`
      // classifies here on its name alone, so under the default mode it ran and
      // shipped whatever it was asked for with no prompt at all.
      //
      // The dialog volume this creates is carried by the card's "Allow all …
      // for this task" (`allow-category` → `ToolApprovalManager.bypassCategory`):
      // the first prompt of a kind approves that kind for the rest of the task,
      // below the ceiling. One dialog per kind per task, never zero. The
      // session levels above Ask (`approvalModes.ts`) reduce it further.
      return policy.category !== 'read' && policy.category !== 'git-read';
    case 'ask-on-external':
      return policy.category === 'terminal-read' || policy.category === 'terminal-write' ||
        policy.category === 'network' || policy.category === 'network-read' ||
        policy.category === 'audio-input' || policy.category === 'audio-output';
    case 'allow-safe-readonly':
      return policy.category !== 'read' && policy.category !== 'git-read' && policy.category !== 'terminal-read';
  }
}

// READ_LIKE_PREFIXES: tool names that start with these words are likely read-only.
// Err on the side of inclusion to avoid false positives — mis-classifying a write as
// read is worse than showing an approval prompt for a safe read.
const READ_LIKE_PREFIXES = ['get', 'list', 'read', 'search', 'find', 'query', 'fetch',
  'check', 'show', 'view', 'inspect', 'describe', 'status', 'info', 'lookup', 'count'] as const;

const WRITE_LIKE_SUBSTRINGS = ['write', 'create', 'update', 'delete', 'remove', 'set',
  'post', 'put', 'patch', 'insert', 'upsert', 'push', 'send', 'publish', 'execute',
  'exec', 'run', 'invoke', 'deploy', 'drop', 'truncate'] as const;

/**
 * Strip the `mcp:<server>:` namespace before judging a tool by its name.
 *
 * `READ_LIKE_PREFIXES` matches with `startsWith`, and **every** MCP tool arrives
 * here as `mcp:<server>:<tool>` — so the read list was unreachable for exactly
 * the tools it was written for, and `mcp:supabase:list_tables` graded `network`
 * / high, identically to a delete. With a couple of servers connected, a single
 * question became a wall of dialogs, which is how an approval mode stops meaning
 * anything.
 */
function toolNameForClassification(toolName: string): string {
  const mcp = /^mcp:[^:]+:(.+)$/.exec(toolName);
  return (mcp?.[1] ?? toolName).toLowerCase().replace(/[-_]/g, '-');
}

function classifyUnknownToolName(toolName: string): ToolInvocationPolicy {
  const n = toolNameForClassification(toolName);
  const remote = toolName.startsWith('mcp:');

  // Anything with a write-like token wins over read-like prefix to stay safe.
  if (WRITE_LIKE_SUBSTRINGS.some(sub => n.includes(sub))) {
    return { category: 'network', risk: 'high', summary: `invoke external tool ${toolName}` };
  }

  // A read verb anywhere in the name counts — but only for a namespaced MCP
  // tool, and only into `network-read`.
  //
  // MCP servers put the verb wherever it reads best (`microsoft_docs_search`,
  // `outlook_email_search`, `hub_repo_details`), so a prefix test misses most of
  // them. Local tools keep the prefix rule, because widening it there promotes
  // things that genuinely reach out: `web-fetch` contains "fetch" and would
  // become a plain local read, which is how a CLI gate that permits only
  // read-only tooling would start permitting network calls.
  const segments = n.split('-');
  const namedAsRead = remote
    ? READ_LIKE_PREFIXES.some(prefix => n.startsWith(prefix) || segments.includes(prefix))
    : READ_LIKE_PREFIXES.some(prefix => n.startsWith(prefix));

  if (namedAsRead) {
    // A remote read is `network-read`, never plain `read`: it mutates nothing,
    // but it always leaves the machine, and often carries the operator's data
    // out with it.
    return remote
      ? { category: 'network-read', risk: 'low', summary: `read from external tool ${toolName}` }
      : { category: 'read', risk: 'low', summary: `run ${toolName}` };
  }

  return { category: 'network', risk: 'high', summary: `invoke external tool ${toolName}` };
}

/**
 * Branches a push to which is never pre-approvable, beyond the protected set.
 *
 * `staging` and `development` are not protected against deletion or force by
 * `isProtectedBranch`, but a push to either is commonly a deployment — the
 * branch *is* the environment — so it stays behind the ceiling.
 */
const PUSH_GATED_BRANCHES: ReadonlySet<string> = new Set(['staging', 'development']);

/** A remote given by name. A URL or a path would push the code somewhere nobody configured. */
const PLAIN_REMOTE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLAIN_BRANCH_NAME = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;

function isPushGatedBranch(branch: string): boolean {
  return isProtectedBranch(branch) || PUSH_GATED_BRANCHES.has(branch.toLowerCase().trim());
}

const HIGH_RISK_PUSH = (summary: string): ToolInvocationPolicy => ({ category: 'network', risk: 'high', summary });

/**
 * Grade a `git-push` by what it will actually do on the remote.
 *
 * Every push used to grade `network`/`high`, which is the one pair no bypass may
 * waive — so under autopilot an ordinary push to `develop` asked every time,
 * while the same push typed as `terminal-run git push` was a bypassable
 * terminal write. The prompt landed on the wrong tool: the dedicated skill was
 * stricter than the raw command it exists to replace.
 *
 * A push drops to `medium` — gated, but waivable by autopilot — only when all of
 * it is readable from the arguments and none of it is irreversible elsewhere: a
 * named, unprotected branch, a remote given by name, no force, no tags. Anything
 * the arguments leave open stays at the ceiling. An unnamed branch is the
 * important case: this function is pure and cannot ask git which branch is
 * checked out, and "the current branch" is exactly `main` in the run that
 * prompted this. The skill's own description tells the model to name the branch.
 *
 * A tag push stays at the ceiling however it is spelled, because pushing a tag
 * is how most release workflows are started, and a publish cannot be recalled.
 */
function classifyGitPushInvocation(args: Record<string, unknown>): ToolInvocationPolicy {
  const remote = typeof args['remote'] === 'string' && args['remote'].trim() ? args['remote'].trim() : 'origin';
  const branch = typeof args['branch'] === 'string' ? args['branch'].trim() : '';
  const tag = typeof args['tag'] === 'string' ? args['tag'].trim() : '';

  if (!PLAIN_REMOTE_NAME.test(remote)) {
    return HIGH_RISK_PUSH(`push to "${remote}", which is not a configured remote name`);
  }
  if (tag) {
    return HIGH_RISK_PUSH(`push tag "${tag}" to ${remote} — a tag push can start a release workflow and cannot be recalled`);
  }
  if (args['tags'] === true) {
    return HIGH_RISK_PUSH(`push every local tag to ${remote} — a tag push can start a release workflow and cannot be recalled`);
  }
  if (!branch) {
    return HIGH_RISK_PUSH(`push the current branch to ${remote} (the branch is not named, so it cannot be pre-approved)`);
  }
  if (!PLAIN_BRANCH_NAME.test(branch) || branch.includes('..')) {
    return HIGH_RISK_PUSH(`push "${branch}" to ${remote}`);
  }
  if (args['force'] === true) {
    return HIGH_RISK_PUSH(`force-push "${branch}" to ${remote}, replacing the remote history`);
  }
  if (isPushGatedBranch(branch)) {
    return HIGH_RISK_PUSH(`push to the protected branch "${branch}" on ${remote}`);
  }
  return { category: 'network', risk: 'medium', summary: `push the branch "${branch}" to ${remote}` };
}

function classifyTerminalInvocation(args: Record<string, unknown>): ToolInvocationPolicy {
  const command = typeof args['command'] === 'string' ? args['command'].toLowerCase().trim() : '';
  const rawArgs = Array.isArray(args['args'])
    ? args['args'].filter((value): value is string => typeof value === 'string').map(value => value.toLowerCase())
    : [];

  if (command === 'git') {
    const gitSubcommand = rawArgs[0] ?? '';
    if (['status', 'diff', 'show', 'log', 'rev-parse', 'branch'].includes(gitSubcommand)) {
      return { category: 'terminal-read', risk: 'medium', summary: `run git ${gitSubcommand}` };
    }
    return { category: 'terminal-write', risk: 'high', summary: `run git ${gitSubcommand || 'command'}` };
  }

  if (command === 'gh') {
    return classifyGhInvocation(rawArgs);
  }

  if (['npm', 'npm.cmd', 'pnpm', 'pnpm.cmd', 'yarn', 'yarn.cmd', 'npx', 'npx.cmd'].includes(command)) {
    const script = rawArgs[0] ?? '';
    const action = rawArgs[1] ?? '';
    if ((script === 'run' && ['test', 'lint', 'build', 'check', 'typecheck'].includes(action)) ||
      (script === 'test') ||
      (script === 'exec' && rawArgs.includes('vitest'))) {
      return { category: 'terminal-read', risk: 'medium', summary: `run ${command.replace('.cmd', '')} ${rawArgs.join(' ')}` };
    }
    return { category: 'terminal-write', risk: 'high', summary: `run ${command.replace('.cmd', '')} ${rawArgs.join(' ')}` };
  }

  if (command === 'node') {
    const safeNodeArgs = rawArgs.every(arg => ['--version', '-v', '--help', '-h'].includes(arg));
    if (safeNodeArgs) {
      return { category: 'terminal-read', risk: 'medium', summary: `run ${command} ${rawArgs.join(' ')}`.trim() };
    }
    return { category: 'terminal-write', risk: 'high', summary: `run ${command} ${rawArgs.join(' ')}`.trim() };
  }

  if (['node', 'tsc', 'tsc.cmd', 'eslint', 'eslint.cmd', 'vitest', 'vitest.cmd'].includes(command)) {
    return { category: 'terminal-read', risk: 'medium', summary: `run ${command.replace('.cmd', '')} ${rawArgs.join(' ')}`.trim() };
  }

  return { category: 'terminal-write', risk: 'high', summary: `run ${command || 'a subprocess'}` };
}

/**
 * `gh <namespace> <verb>` graded read or write, as `git` is.
 *
 * The verb decides, not the namespace: `gh pr list` and `gh pr merge` differ by
 * everything that matters. Grading by namespace would have put reading a pull
 * request behind the same gate as merging one, which is the kind of friction
 * that gets a gate switched off wholesale.
 *
 * **Unrecognised is write.** A `gh` release adds subcommands regularly, and an
 * unknown verb is exactly the case where guessing "probably a read" is the
 * expensive mistake. `gh api` is always a write for the same reason — it is
 * arbitrary, and `gh api -X DELETE …` is a perfectly ordinary invocation of it.
 *
 * Note this only decides *friction*, never permission: the genuinely dangerous
 * subcommands never reach here, having been refused outright in `terminalRun`.
 */
const GH_READ_VERBS: ReadonlyArray<string> = ['list', 'view', 'status', 'diff', 'checks', 'download'];

/** Namespaces whose bare form (`gh <namespace>`, no verb) is a listing. */
const GH_BARE_READ_NAMESPACES: ReadonlyArray<string> = ['status', 'browse'];

function classifyGhInvocation(rawArgs: ReadonlyArray<string>): ToolInvocationPolicy {
  // Located by namespace rather than by index, for the reason given on
  // `parseGhInvocation`: a global flag taking a value shifts every positional
  // along, and reading the namespace out of slot 0 would then grade the wrong
  // thing — in the permissive direction, which is the direction that matters.
  const { namespace, verb } = parseGhInvocation(rawArgs);
  const label = [namespace, verb].filter(Boolean).join(' ') || 'command';

  if (namespace === 'api') {
    return { category: 'terminal-write', risk: 'high', summary: `run gh api (arbitrary request)` };
  }

  if (!verb && GH_BARE_READ_NAMESPACES.includes(namespace)) {
    return { category: 'terminal-read', risk: 'medium', summary: `run gh ${namespace}` };
  }

  if (GH_READ_VERBS.includes(verb)) {
    return { category: 'terminal-read', risk: 'medium', summary: `run gh ${label}` };
  }

  return { category: 'terminal-write', risk: 'high', summary: `run gh ${label}` };
}

function classifyDockerInvocation(args: Record<string, unknown>): ToolInvocationPolicy {
  const rawArgs = Array.isArray(args['args'])
    ? args['args'].filter((value): value is string => typeof value === 'string').map(value => value.toLowerCase().trim())
    : [];

  const command = rawArgs[0] ?? '';
  const composeSubcommand = rawArgs[1] ?? '';

  if (['version', 'info', 'ps', 'images', 'inspect', 'logs'].includes(command)) {
    return { category: 'terminal-read', risk: 'medium', summary: `run docker ${command}` };
  }

  if (['start', 'stop', 'restart'].includes(command)) {
    return { category: 'terminal-write', risk: 'high', summary: `run docker ${command}` };
  }

  if (command === 'compose') {
    if (['ps', 'config', 'logs'].includes(composeSubcommand)) {
      return { category: 'terminal-read', risk: 'medium', summary: `run docker compose ${composeSubcommand}` };
    }
    if (['up', 'down', 'build', 'pull', 'start', 'stop', 'restart'].includes(composeSubcommand)) {
      return { category: 'terminal-write', risk: 'high', summary: `run docker compose ${composeSubcommand}` };
    }
  }

  return { category: 'terminal-write', risk: 'high', summary: 'run docker command' };
}
