import * as vscode from 'vscode';
import type { AtlasMindContext } from '../extension.js';
import { defaultWorkspaceFolder } from '../utils/workspaceRoots.js';
import {
  isToolGrantScope,
  isValidToolGrantSessionId,
  mcpServerIdOfSkill,
  parseToolGrantKey,
  TOOL_GRANT_SCOPE_LABELS,
  toolGrantKey,
  type ToolGrantScope,
} from '../core/toolGrants.js';

/**
 * The host half of chat tool grants: what a key refers to *now*, the dialog
 * for anything wider than one conversation, and the command every surface
 * routes through (chat chips, native chat buttons, the MCP tree and panel).
 *
 * A key from a webview or a command argument is a name, never a description:
 * it is resolved against the live MCP registry and skills registry here, and a
 * key that no longer resolves grants nothing.
 */

/** Just the parts of the context these actions read, so they can be tested without activating. */
export type ToolGrantHost = Pick<AtlasMindContext, 'toolGrants' | 'mcpServerRegistry' | 'skillsRegistry'>;

export interface ToolGrantSubjectView {
  key: string;
  kind: 'mcp-server' | 'skill';
  label: string;
  toolNames: string[];
  /** A server not connected right now: the grant applies when it reconnects. */
  connected: boolean;
  switchedOff: boolean;
}

/** What a key refers to now, or `undefined` when it no longer refers to anything. */
export function resolveToolGrantSubject(host: ToolGrantHost, key: unknown): ToolGrantSubjectView | undefined {
  const subject = parseToolGrantKey(key);
  if (!subject) {
    return undefined;
  }
  if (subject.kind === 'mcp-server') {
    const state = host.mcpServerRegistry.listServers().find(server => server.config.id === subject.serverId);
    if (!state) {
      return undefined;
    }
    return {
      key: key as string,
      kind: 'mcp-server',
      label: state.config.name,
      toolNames: state.tools.map(tool => tool.name),
      connected: state.status === 'connected',
      switchedOff: false,
    };
  }
  const skill = host.skillsRegistry.get(subject.skillId);
  if (!skill || mcpServerIdOfSkill(skill)) {
    // One MCP tool is granted through its server, never on its own.
    return undefined;
  }
  return {
    key: key as string,
    kind: 'skill',
    label: skill.name ?? skill.id,
    toolNames: [skill.id],
    connected: !host.skillsRegistry.isSuspended(skill.id),
    switchedOff: host.skillsRegistry.isDisabledByUser(skill.id),
  };
}

/** Where this subject is granted, as one phrase: "off", "this chat", "this project, all projects". */
export function describeChatAccess(scopes: readonly ToolGrantScope[]): string {
  return scopes.length === 0
    ? 'off'
    : scopes.map(scope => TOOL_GRANT_SCOPE_LABELS[scope].toLowerCase()).join(', ');
}

/** The confirmation for a grant wider than one conversation. Composed here so it can be read in a test. */
export function describeToolGrantConfirmation(subject: ToolGrantSubjectView, scope: Exclude<ToolGrantScope, 'session'>): {
  message: string;
  detail: string;
  confirmLabel: string;
} {
  const where = scope === 'project' ? 'in this project' : 'in every project';
  const tools = subject.kind === 'mcp-server'
    ? `Its ${subject.toolNames.length} tool${subject.toolNames.length === 1 ? '' : 's'}`
      + (subject.toolNames.length > 0 ? ` (${subject.toolNames.slice(0, 6).join(', ')}${subject.toolNames.length > 6 ? ', …' : ''})` : '')
    : `"${subject.label}"`;
  return {
    message: `Let AtlasMind chat use ${subject.label} ${where}?`,
    detail: [
      `${tools} will join every AtlasMind agent's choices ${where}.`,
      subject.switchedOff ? 'You switched this skill off in the Skills view; this re-admits it for chat at this scope only.' : '',
      'Every call still goes through tool approval as usual'
        + (subject.kind === 'mcp-server' ? ', and a tool that changes is held for review again.' : '.'),
      `Stored for you on this machine${scope === 'project' ? ' for this workspace' : ''}, not in the repository. `
        + 'Undo any time with "AtlasMind: Manage Chat Tool Access" or the MCP Servers panel.',
    ].filter(Boolean).join('\n\n'),
    confirmLabel: scope === 'project' ? 'Allow in this project' : 'Allow in all projects',
  };
}

export interface ToolGrantOutcome {
  ok: boolean;
  message: string;
}

/**
 * Grant one subject at one scope. A conversation-scoped grant needs no dialog
 * — pressing the chip was the decision, and it ends with the window — while a
 * project or global one is confirmed, because it outlives the moment.
 */
export async function applyToolGrant(
  host: ToolGrantHost,
  request: { key: unknown; scope: unknown; sessionId?: unknown; skipConfirmation?: boolean },
): Promise<ToolGrantOutcome> {
  if (!isToolGrantScope(request.scope)) {
    return { ok: false, message: 'Choose this chat, this project, or all projects.' };
  }
  const subject = resolveToolGrantSubject(host, request.key);
  if (!subject) {
    return { ok: false, message: 'That tool is no longer installed, so nothing was enabled.' };
  }
  const scope = request.scope;
  if (scope === 'session' && !isValidToolGrantSessionId(request.sessionId)) {
    return { ok: false, message: 'There is no conversation to scope this to. Choose this project or all projects instead.' };
  }
  if (scope === 'project' && !defaultWorkspaceFolder()) {
    return { ok: false, message: 'Open a folder first: "this project" is stored per workspace.' };
  }
  if (scope !== 'session' && !request.skipConfirmation) {
    const confirmation = describeToolGrantConfirmation(subject, scope);
    const choice = await vscode.window.showWarningMessage(
      confirmation.message,
      { modal: true, detail: confirmation.detail },
      confirmation.confirmLabel,
    );
    if (choice !== confirmation.confirmLabel) {
      return { ok: false, message: `${subject.label} was not enabled.` };
    }
  }
  const result = await host.toolGrants.grant(subject.key, scope, {
    ...(typeof request.sessionId === 'string' ? { sessionId: request.sessionId } : {}),
    label: subject.label,
  });
  if (!result.ok) {
    return { ok: false, message: result.reason };
  }
  const where = scope === 'session' ? 'for this chat' : scope === 'project' ? 'in this project' : 'in all projects';
  const notConnected = subject.kind === 'mcp-server' && !subject.connected
    ? ` It is not connected right now, so its tools appear once it reconnects.`
    : '';
  return {
    ok: true,
    message: `${subject.label} is now available to AtlasMind chat ${where}. Ask again to use it.${notConnected}`,
  };
}

export async function revokeToolGrant(
  host: ToolGrantHost,
  request: { key: unknown; scope: ToolGrantScope; sessionId?: string },
): Promise<ToolGrantOutcome> {
  const subject = parseToolGrantKey(request.key);
  if (!subject) {
    return { ok: false, message: 'That grant cannot be named.' };
  }
  const result = await host.toolGrants.revoke(request.key as string, request.scope, request.sessionId ? { sessionId: request.sessionId } : {});
  if (!result.ok) {
    return { ok: false, message: result.reason };
  }
  const label = resolveToolGrantSubject(host, request.key)?.label ?? 'That tool';
  return {
    ok: true,
    message: result.changed
      ? `${label} is no longer available to chat ${request.scope === 'session' ? 'in this chat' : request.scope === 'project' ? 'in this project' : 'in all projects'}.`
      : `${label} was not enabled there.`,
  };
}

interface ScopeAction extends vscode.QuickPickItem {
  action: 'grant' | 'revoke';
  scope: ToolGrantScope;
}

/**
 * `atlasmind.manageChatToolAccess`. Accepts a grant key (chat buttons), an MCP
 * server tree item, or nothing (the palette). `options.scope` skips the scope
 * picker; `options.sessionId` makes "this chat" available.
 */
export async function runManageChatToolAccess(host: ToolGrantHost, target?: unknown, options?: unknown): Promise<void> {
  const opts = typeof options === 'object' && options !== null ? options as Record<string, unknown> : {};
  const sessionId = isValidToolGrantSessionId(opts['sessionId']) ? opts['sessionId'] : undefined;

  let key = typeof target === 'string' ? target : keyFromTreeItem(target);
  if (!key) {
    key = await pickSubject(host, sessionId);
    if (!key) {
      return;
    }
  }
  const subject = resolveToolGrantSubject(host, key);
  const current = host.toolGrants.scopesFor(key, sessionId);
  if (!subject && current.length === 0) {
    void vscode.window.showWarningMessage('That tool is no longer installed, so there is nothing to enable.');
    return;
  }

  if (subject && isToolGrantScope(opts['scope'])) {
    const outcome = await applyToolGrant(host, { key, scope: opts['scope'], sessionId });
    void (outcome.ok ? vscode.window.showInformationMessage(outcome.message) : vscode.window.showWarningMessage(outcome.message));
    return;
  }

  const actions: ScopeAction[] = [];
  // A grant whose subject was uninstalled can still be removed, never added to.
  const add = (scope: ToolGrantScope, detail: string): void => {
    if (subject && !current.includes(scope)) {
      actions.push({ label: `$(check) ${TOOL_GRANT_SCOPE_LABELS[scope]}`, detail, action: 'grant', scope });
    }
  };
  if (sessionId) {
    add('session', 'Only this conversation, until VS Code reloads. No dialog.');
  }
  add('project', 'This workspace, stored for you on this machine — not in the repository.');
  add('global', 'Every workspace you open.');
  for (const scope of current) {
    actions.push({ label: `$(close) Remove from ${TOOL_GRANT_SCOPE_LABELS[scope].toLowerCase()}`, action: 'revoke', scope });
  }

  const picked = await vscode.window.showQuickPick(actions, {
    title: `Chat access: ${subject?.label ?? key}`,
    placeHolder: `Currently: ${describeChatAccess(current)}. Every call still goes through tool approval.`,
  });
  if (!picked) {
    return;
  }
  const outcome = picked.action === 'grant'
    ? await applyToolGrant(host, { key, scope: picked.scope, sessionId })
    : await revokeToolGrant(host, { key, scope: picked.scope, ...(sessionId ? { sessionId } : {}) });
  void (outcome.ok ? vscode.window.showInformationMessage(outcome.message) : vscode.window.showWarningMessage(outcome.message));
}

function keyFromTreeItem(item: unknown): string | undefined {
  const serverId = typeof item === 'object' && item !== null
    ? (item as { state?: { config?: { id?: unknown } } }).state?.config?.id
    : undefined;
  return typeof serverId === 'string' ? toolGrantKey({ kind: 'mcp-server', serverId }) : undefined;
}

async function pickSubject(host: ToolGrantHost, sessionId: string | undefined): Promise<string | undefined> {
  const items: Array<vscode.QuickPickItem & { key: string }> = [];
  for (const state of host.mcpServerRegistry.listServers()) {
    const key = toolGrantKey({ kind: 'mcp-server', serverId: state.config.id });
    if (!key) {
      continue;
    }
    items.push({
      key,
      label: `$(plug) ${state.config.name}`,
      description: `${state.status} • ${state.tools.length} tool${state.tools.length === 1 ? '' : 's'} • chat: ${describeChatAccess(host.toolGrants.scopesFor(key, sessionId))}`,
    });
  }
  // Skills granted on their own, so they can be found again to remove.
  const grantedSkillKeys = new Set<string>();
  for (const scope of ['session', 'project', 'global'] as const) {
    for (const record of host.toolGrants.list(scope, sessionId)) {
      if (parseToolGrantKey(record.key)?.kind === 'skill') {
        grantedSkillKeys.add(record.key);
      }
    }
  }
  for (const key of grantedSkillKeys) {
    const subject = resolveToolGrantSubject(host, key);
    items.push({
      key,
      label: `$(tools) ${subject?.label ?? key}`,
      description: `${subject ? 'skill' : 'no longer installed'} • chat: ${describeChatAccess(host.toolGrants.scopesFor(key, sessionId))}`,
    });
  }
  if (items.length === 0) {
    void vscode.window.showInformationMessage('No MCP servers are configured, and no skills have been granted to chat.');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick(items, {
    title: 'Manage chat tool access',
    placeHolder: 'Which tools may AtlasMind chat use beyond each agent’s own skills?',
  });
  return picked?.key;
}
