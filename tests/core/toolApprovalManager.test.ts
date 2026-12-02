import { describe, expect, it, vi } from 'vitest';
import { ToolApprovalManager } from '../../src/core/toolApprovalManager.ts';

describe('ToolApprovalManager', () => {
  it('reviews an existing ordinary card when Auto is selected, but not an explicit-only card', async () => {
    const manager = new ToolApprovalManager();
    manager.setTaskIntent('task', 'Commit the fix');
    const reviewer = vi.fn().mockResolvedValue({ decision: 'allow', rule: 'auto/reviewer-approved' });
    manager.setAutomaticReviewer(reviewer);
    // A commit, because an edit is answered by the level itself (Auto includes
    // Accept edits) and never reaches the reviewer.
    const request = { taskId: 'task', toolName: 'git-commit', category: 'git-write' as const, risk: 'high' as const, summary: 'commit' };
    const reviewInput = { kind: 'tool' as const, name: 'git-commit', args: { paths: ['a.ts'] }, intent: 'Commit the fix', policy: { category: request.category, risk: request.risk, summary: request.summary } };
    const ordinary = manager.requestApproval(request, reviewInput);
    void manager.requestApproval({ ...request, allowedDecisions: ['allow-once', 'deny'] }, reviewInput);
    manager.setApprovalMode('auto');
    await expect(ordinary).resolves.toBe('allow-once');
    expect(reviewer).toHaveBeenCalledOnce();
    expect(manager.listPendingRequests()).toHaveLength(1);
    manager.clearTask('task');
    expect(manager.getTaskIntent('task')).toBe('');
  });

  it('does not grant a pending review after Auto was revoked', async () => {
    const manager = new ToolApprovalManager();
    let approve: () => void = () => undefined;
    manager.setAutomaticReviewer(() => new Promise(resolve => { approve = () => resolve({ decision: 'allow', rule: 'auto/reviewer-approved' }); }));
    const policy = { category: 'git-write' as const, risk: 'high' as const, summary: 'commit' };
    void manager.requestApproval({ taskId: 'task', toolName: 'git-commit', ...policy }, { kind: 'tool', name: 'git-commit', intent: 'commit', args: { paths: ['a.ts'] }, policy });
    manager.setApprovalMode('auto');
    manager.setApprovalMode('ask');
    approve();
    await Promise.resolve();
    expect(manager.listPendingRequests()).toHaveLength(1);
    manager.reset();
  });

  it('exposes Ask, Auto and Bypass as distinct revocable session modes', () => {
    const manager = new ToolApprovalManager();
    expect(manager.getApprovalMode()).toBe('ask');
    manager.setApprovalMode('auto');
    expect(manager.getApprovalMode()).toBe('auto');
    expect(manager.isAutopilot()).toBe(false);
    manager.setApprovalMode('bypass');
    expect(manager.getApprovalMode()).toBe('bypass');
    expect(manager.isAutopilot()).toBe(true);
    manager.bypassTask('active-task');
    manager.setApprovalMode('ask');
    expect(manager.shouldBypass('active-task', { category: 'workspace-write', risk: 'high', summary: 'edit' })).toBe(false);
    manager.setApprovalMode('auto');
    manager.reset();
    expect(manager.getApprovalMode()).toBe('ask');
  });

  it('queues pending approval requests until the chat UI resolves them', async () => {
    const manager = new ToolApprovalManager();

    const pendingDecision = manager.requestApproval({
      taskId: 'task-1',
      toolName: 'terminal-run',
      category: 'terminal-write',
      risk: 'high',
      summary: 'run npm install in the workspace',
    });

    const [request] = manager.listPendingRequests();
    expect(request).toMatchObject({
      taskId: 'task-1',
      toolName: 'terminal-run',
      category: 'terminal-write',
      risk: 'high',
    });

    expect(manager.resolvePendingRequest(request.id, 'bypass-task')).toBe(true);
    await expect(pendingDecision).resolves.toBe('bypass-task');
    expect(manager.listPendingRequests()).toHaveLength(0);
  });

  it('denies pending requests automatically when a task is cleared', async () => {
    const manager = new ToolApprovalManager();

    const pendingDecision = manager.requestApproval({
      taskId: 'task-2',
      toolName: 'file-write',
      category: 'workspace-write',
      risk: 'medium',
      summary: 'edit a workspace file',
    });

    manager.clearTask('task-2');

    await expect(pendingDecision).resolves.toBe('deny');
    expect(manager.listPendingRequests()).toHaveLength(0);
  });

  it('resolves already-pending requests when task-wide bypass is enabled', async () => {
    const manager = new ToolApprovalManager();

    const firstDecision = manager.requestApproval({
      taskId: 'task-4',
      toolName: 'file-write',
      category: 'workspace-write',
      risk: 'medium',
      summary: 'edit a workspace file',
    });
    const secondDecision = manager.requestApproval({
      taskId: 'task-4',
      toolName: 'terminal-run',
      category: 'terminal-write',
      risk: 'high',
      summary: 'run a workspace command',
    });

    manager.bypassTask('task-4');

    await expect(firstDecision).resolves.toBe('bypass-task');
    await expect(secondDecision).resolves.toBe('bypass-task');
    expect(manager.listPendingRequests()).toHaveLength(0);
  });

  it('preserves optional in-chat review metadata on pending requests', async () => {
    const manager = new ToolApprovalManager();

    void manager.requestApproval({
      taskId: 'task-5',
      toolName: 'generated-skill/demo',
      category: 'workspace-write',
      risk: 'medium',
      summary: 'Review this generated skill draft before one-time execution.',
      title: 'Generated skill review required',
      detail: 'Warning summary here',
      allowedDecisions: ['allow-once', 'deny'],
      decisionLabels: {
        'allow-once': 'Allow Once',
        deny: 'Keep Blocked',
      },
    });

    const [request] = manager.listPendingRequests();
    expect(request?.title).toBe('Generated skill review required');
    expect(request?.detail).toContain('Warning summary');
    expect(request?.allowedDecisions).toEqual(['allow-once', 'deny']);
    expect(request?.decisionLabels?.deny).toBe('Keep Blocked');
  });

  it('resolves pending requests when autopilot is enabled mid-approval', async () => {
    const manager = new ToolApprovalManager();

    const pendingDecision = manager.requestApproval({
      taskId: 'task-3',
      toolName: 'git-commit',
      category: 'git-write',
      risk: 'high',
      summary: 'create a git commit',
    });

    manager.enableAutopilot();

    await expect(pendingDecision).resolves.toBe('autopilot');
    expect(manager.isAutopilot()).toBe(true);
    expect(manager.listPendingRequests()).toHaveLength(0);
  });

  it('applies an in-card Autopilot choice before concurrent tool gates can ask again', async () => {
    const manager = new ToolApprovalManager();
    const firstDecision = manager.requestApproval({
      taskId: 'task-6',
      toolName: 'file-write',
      category: 'workspace-write',
      risk: 'medium',
      summary: 'edit one workspace file',
    });
    const secondDecision = manager.requestApproval({
      taskId: 'task-6',
      toolName: 'git-commit',
      category: 'git-write',
      risk: 'high',
      summary: 'commit the edit',
    });

    const [firstRequest] = manager.listPendingRequests();
    expect(manager.resolvePendingRequest(firstRequest!.id, 'autopilot')).toBe(true);

    expect(manager.isAutopilot()).toBe(true);
    expect(manager.listPendingRequests()).toHaveLength(0);
    await expect(firstDecision).resolves.toBe('autopilot');
    await expect(secondDecision).resolves.toBe('autopilot');
  });

  it('applies an in-card task bypass to every concurrent request for that task', async () => {
    const manager = new ToolApprovalManager();
    const firstDecision = manager.requestApproval({
      taskId: 'task-7',
      toolName: 'file-write',
      category: 'workspace-write',
      risk: 'medium',
      summary: 'edit one workspace file',
    });
    const secondDecision = manager.requestApproval({
      taskId: 'task-7',
      toolName: 'terminal-run',
      category: 'terminal-write',
      risk: 'high',
      summary: 'run the matching test',
    });

    const [firstRequest] = manager.listPendingRequests();
    expect(manager.resolvePendingRequest(firstRequest!.id, 'bypass-task')).toBe(true);

    expect(manager.shouldBypass('task-7', {
      category: 'workspace-write',
      risk: 'medium',
      summary: 'edit another workspace file',
    })).toBe(true);
    expect(manager.listPendingRequests()).toHaveLength(0);
    await expect(firstDecision).resolves.toBe('bypass-task');
    await expect(secondDecision).resolves.toBe('bypass-task');
  });

  it('registers the resolver before advertising a pending request', async () => {
    const manager = new ToolApprovalManager();
    let listenerResolvedRequest = false;
    manager.onPendingApprovalsChange(requests => {
      if (requests[0]) {
        listenerResolvedRequest = manager.resolvePendingRequest(requests[0].id, 'allow-once');
      }
    });

    const decision = manager.requestApproval({
      taskId: 'task-8',
      toolName: 'file-read',
      category: 'read',
      risk: 'low',
      summary: 'read one workspace file',
    });

    expect(listenerResolvedRequest).toBe(true);
    await expect(decision).resolves.toBe('allow-once');
  });

  it('rejects a forged decision that the pending card did not offer', async () => {
    const manager = new ToolApprovalManager();
    const decision = manager.requestApproval({
      taskId: 'task-9',
      toolName: 'generated-skill/demo',
      category: 'workspace-write',
      risk: 'medium',
      summary: 'review a generated skill',
      allowedDecisions: ['allow-once', 'deny'],
    });
    const [request] = manager.listPendingRequests();

    expect(manager.resolvePendingRequest(request!.id, 'autopilot')).toBe(false);
    expect(manager.isAutopilot()).toBe(false);
    expect(manager.listPendingRequests()).toHaveLength(1);

    expect(manager.resolvePendingRequest(request!.id, 'deny')).toBe(true);
    await expect(decision).resolves.toBe('deny');
  });
});

describe('ToolApprovalManager — the release valve after untrusted content', () => {
  const taintRequest = (taskId: string) => ({
    taskId,
    toolName: 'file-write',
    category: 'workspace-write' as const,
    risk: 'high' as const,
    summary: 'modify workspace files using file-write',
    allowedDecisions: ['allow-once', 'acknowledge-source', 'deny'] as Array<'allow-once' | 'acknowledge-source' | 'deny'>,
  });

  it('acknowledges the category for the task, and only that task and category', async () => {
    const manager = new ToolApprovalManager();
    const decision = manager.requestApproval(taintRequest('task-a'));
    const [request] = manager.listPendingRequests();

    expect(manager.resolvePendingRequest(request!.id, 'acknowledge-source')).toBe(true);
    await expect(decision).resolves.toBe('acknowledge-source');
    expect(manager.hasAcknowledgedTaint('task-a', 'workspace-write')).toBe(true);
    expect(manager.hasAcknowledgedTaint('task-a', 'network-read')).toBe(false);
    expect(manager.hasAcknowledgedTaint('task-b', 'workspace-write')).toBe(false);
    expect(manager.shouldBypass('task-a', { category: 'workspace-write', risk: 'high', summary: '' })).toBe(true);
  });

  it('refuses the acknowledgement on a card that did not offer it', () => {
    const manager = new ToolApprovalManager();
    void manager.requestApproval({
      taskId: 'task-c',
      toolName: 'file-write',
      category: 'workspace-write',
      risk: 'high',
      summary: 'modify workspace files',
    });
    const [request] = manager.listPendingRequests();

    expect(manager.resolvePendingRequest(request!.id, 'acknowledge-source')).toBe(false);
    expect(manager.hasAcknowledgedTaint('task-c', 'workspace-write')).toBe(false);
    expect(manager.listPendingRequests()).toHaveLength(1);
  });

  it('is not settled by switching autopilot on or bypassing the task', () => {
    const manager = new ToolApprovalManager();
    void manager.requestApproval(taintRequest('task-d'));

    manager.enableAutopilot();
    manager.bypassTask('task-d');

    expect(manager.listPendingRequests()).toHaveLength(1);
  });

  it('cannot reach past the non-bypassable ceiling', () => {
    const manager = new ToolApprovalManager();
    manager.acknowledgeTaint('task-e', 'network');
    expect(manager.shouldBypass('task-e', { category: 'network', risk: 'high', summary: '' })).toBe(false);
  });

  it('is cleared with the task and on reset', () => {
    const manager = new ToolApprovalManager();
    manager.acknowledgeTaint('task-f', 'workspace-write');
    manager.clearTask('task-f');
    expect(manager.hasAcknowledgedTaint('task-f', 'workspace-write')).toBe(false);

    manager.acknowledgeTaint('task-g', 'git-write');
    manager.reset();
    expect(manager.hasAcknowledgedTaint('task-g', 'git-write')).toBe(false);
  });
});

describe('ToolApprovalManager — levels and "Allow all … for this task"', () => {
  const edit = { taskId: 'task', toolName: 'file-edit', category: 'workspace-write' as const, risk: 'high' as const, summary: 'edit' };
  const check = { taskId: 'task', toolName: 'terminal-run', category: 'terminal-read' as const, risk: 'medium' as const, summary: 'npm test' };
  const commit = { taskId: 'task', toolName: 'git-commit', category: 'git-write' as const, risk: 'high' as const, summary: 'commit' };
  const push = { taskId: 'task', toolName: 'git-push', category: 'network' as const, risk: 'high' as const, summary: 'push main' };

  it('Accept edits lets edits and checks through and still asks about commits', () => {
    const manager = new ToolApprovalManager();
    manager.setApprovalMode('accept-edits');
    expect(manager.getApprovalMode()).toBe('accept-edits');
    expect(manager.shouldBypass('task', edit, 'file-edit')).toBe(true);
    expect(manager.shouldBypass('task', check, 'terminal-run')).toBe(true);
    expect(manager.shouldBypass('task', edit, 'file-delete')).toBe(false);
    expect(manager.shouldBypass('task', commit, 'git-commit')).toBe(false);
    manager.setApprovalMode('ask');
    expect(manager.shouldBypass('task', edit, 'file-edit')).toBe(false);
  });

  it('switching to Accept edits answers the ordinary cards it covers, and only those', async () => {
    const manager = new ToolApprovalManager();
    const editCard = manager.requestApproval(edit);
    void manager.requestApproval(commit);
    // A fresh approval after untrusted content lists its own decisions; no level may answer it.
    void manager.requestApproval({ ...edit, allowedDecisions: ['allow-once', 'acknowledge-source', 'deny'] });
    manager.setApprovalMode('accept-edits');
    await expect(editCard).resolves.toBe('allow-once');
    expect(manager.listPendingRequests().map(request => request.toolName).sort()).toEqual(['file-edit', 'git-commit']);
    manager.reset();
  });

  it('Bypass still asks at the ceiling', () => {
    const manager = new ToolApprovalManager();
    manager.setApprovalMode('bypass');
    expect(manager.shouldBypass('task', push, 'git-push')).toBe(false);
    expect(manager.shouldBypass('task', commit, 'git-commit')).toBe(true);
  });

  it('"Allow all … for this task" answers this card and the same kind for the same task, nothing else', async () => {
    const manager = new ToolApprovalManager();
    const first = manager.requestApproval(edit);
    const sibling = manager.requestApproval({ ...edit, summary: 'edit another' });
    void manager.requestApproval(commit);
    void manager.requestApproval({ ...edit, taskId: 'other-task' });
    const [clicked] = manager.listPendingRequests();
    expect(manager.resolvePendingRequest(clicked!.id, 'allow-category')).toBe(true);
    await expect(first).resolves.toBe('allow-category');
    await expect(sibling).resolves.toBe('allow-category');
    expect(manager.listPendingRequests().map(request => `${request.taskId}:${request.toolName}`).sort())
      .toEqual(['other-task:file-edit', 'task:git-commit']);
    expect(manager.shouldBypass('task', edit, 'file-edit')).toBe(true);
    expect(manager.shouldBypass('other-task', edit, 'file-edit')).toBe(false);
    manager.clearTask('task');
    expect(manager.shouldBypass('task', edit, 'file-edit')).toBe(false);
    manager.reset();
  });

  it('"Allow all … for this task" cannot reach past the ceiling or answer a card that did not offer it', () => {
    const manager = new ToolApprovalManager();
    void manager.requestApproval({ ...edit, allowedDecisions: ['allow-once', 'acknowledge-source', 'deny'] });
    const [taintCard] = manager.listPendingRequests();
    expect(manager.resolvePendingRequest(taintCard!.id, 'allow-category')).toBe(false);
    manager.bypassCategory('task', 'network');
    expect(manager.shouldBypass('task', push, 'git-push')).toBe(false);
    manager.reset();
  });
});
