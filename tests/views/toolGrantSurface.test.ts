import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import * as vscode from 'vscode';
import { applyToolGrant, describeChatAccess, describeToolGrantConfirmation, resolveToolGrantSubject, revokeToolGrant, type ToolGrantHost } from '../../src/views/toolGrantActions.ts';
import { ToolGrantStore, toolGrantKey, type ToolGrantMemento } from '../../src/core/toolGrants.ts';
import { SkillsRegistry } from '../../src/core/skillsRegistry.ts';
import { isChatPanelMessage } from '../../src/views/chatProtocol.ts';
import { renderChatAccessRow, validatePanelMessage } from '../../src/views/mcpPanel.ts';
import { isSessionToolGrantSuggestion } from '../../src/chat/sessionConversation.ts';
import { describeMcpServerItem } from '../../src/views/treeViews.ts';
import { buildAssistantResponseMetadata } from '../../src/chat/participant.ts';
import type { McpServerState, SkillDefinition } from '../../src/types.ts';

/**
 * The surfaces of chat tool grants: the chip, the native button, the MCP tree
 * and panel. What they share is that a webview or command argument names a
 * grant and never describes one — the host resolves the name and confirms.
 */

const SERVER_ID = 'a842c0e0-1111-2222-3333-444455556666';
const serverKey = toolGrantKey({ kind: 'mcp-server', serverId: SERVER_ID })!;

function memento(): ToolGrantMemento {
  const data: Record<string, unknown> = {};
  return { get: <T>(key: string) => data[key] as T | undefined, update: async (key, value) => { data[key] = value; } };
}

function serverState(overrides: Partial<McpServerState> = {}): McpServerState {
  return {
    config: { id: SERVER_ID, name: 'Git MCP Server', transport: 'stdio', command: 'uvx', args: ['mcp-server-git'], enabled: true },
    status: 'connected',
    tools: [{ name: 'git_status', description: 'status' }, { name: 'git_commit', description: 'commit' }] as McpServerState['tools'],
    ...overrides,
  } as McpServerState;
}

function host(states: McpServerState[] = [serverState()], skills: SkillDefinition[] = []): ToolGrantHost {
  const registry = new SkillsRegistry();
  for (const skill of skills) {
    registry.register(skill);
  }
  return {
    toolGrants: new ToolGrantStore({ workspaceState: memento(), globalState: memento() }),
    mcpServerRegistry: { listServers: () => states } as unknown as ToolGrantHost['mcpServerRegistry'],
    skillsRegistry: registry,
  };
}

const workspace = vscode.workspace as unknown as { workspaceFolders: unknown };
const windowApi = vscode.window as unknown as { showWarningMessage: (...args: unknown[]) => Promise<unknown> };

afterEach(() => {
  workspace.workspaceFolders = undefined;
  vi.restoreAllMocks();
});

describe('applyToolGrant', () => {
  it('grants "this chat" straight away, with no dialog', async () => {
    const h = host();
    const warn = vi.spyOn(windowApi, 'showWarningMessage');
    const outcome = await applyToolGrant(h, { key: serverKey, scope: 'session', sessionId: 'chat-1' });
    expect(outcome.ok).toBe(true);
    expect(outcome.message).toContain('Git MCP Server is now available to AtlasMind chat for this chat');
    expect(warn).not.toHaveBeenCalled();
    expect(h.toolGrants.scopesFor(serverKey, 'chat-1')).toEqual(['session']);
  });

  it('confirms a project grant, and grants nothing when the dialog is dismissed', async () => {
    workspace.workspaceFolders = [{ uri: { fsPath: '/workspace' }, name: 'ws', index: 0 }];
    const h = host();
    const warn = vi.spyOn(windowApi, 'showWarningMessage').mockResolvedValueOnce(undefined);
    const dismissed = await applyToolGrant(h, { key: serverKey, scope: 'project' });
    expect(warn).toHaveBeenCalledWith('Let AtlasMind chat use Git MCP Server in this project?', expect.objectContaining({ modal: true }), 'Allow in this project');
    expect(dismissed.ok).toBe(false);
    expect(h.toolGrants.scopesFor(serverKey)).toEqual([]);

    warn.mockResolvedValueOnce('Allow in this project');
    const confirmed = await applyToolGrant(h, { key: serverKey, scope: 'project' });
    expect(confirmed.ok).toBe(true);
    expect(h.toolGrants.scopesFor(serverKey)).toEqual(['project']);
  });

  it('refuses a project grant with no folder open, before asking anything', async () => {
    const warn = vi.spyOn(windowApi, 'showWarningMessage');
    const outcome = await applyToolGrant(host(), { key: serverKey, scope: 'project' });
    expect(outcome.ok).toBe(false);
    expect(warn).not.toHaveBeenCalled();
  });

  it('grants nothing for a key that no longer resolves, or a scope it does not know', async () => {
    const h = host([]);
    expect((await applyToolGrant(h, { key: serverKey, scope: 'session', sessionId: 'chat-1' })).ok).toBe(false);
    expect((await applyToolGrant(host(), { key: serverKey, scope: 'workspace', sessionId: 'chat-1' })).ok).toBe(false);
    expect((await applyToolGrant(host(), { key: 'skill:../../etc', scope: 'session', sessionId: 'chat-1' })).ok).toBe(false);
    expect((await applyToolGrant(host(), { key: serverKey, scope: 'session' })).ok).toBe(false);
  });

  it('never grants one MCP tool on its own — only through its server', () => {
    const tool: SkillDefinition = {
      id: `mcp:${SERVER_ID}:git_commit`, name: '[MCP] git_commit', description: 'x', parameters: { type: 'object', properties: {} },
      source: `mcp://${SERVER_ID}/git_commit`, builtIn: false, execute: async () => '',
    };
    expect(resolveToolGrantSubject(host([serverState()], [tool]), `skill:${tool.id}`)).toBeUndefined();
  });

  it('says when a server is not connected that its tools arrive on reconnect', async () => {
    const outcome = await applyToolGrant(host([serverState({ status: 'disconnected' })]), { key: serverKey, scope: 'session', sessionId: 'chat-1' });
    expect(outcome.message).toMatch(/not connected right now/);
  });

  it('revokes one scope and reports when there was nothing to revoke', async () => {
    const h = host();
    await h.toolGrants.grant(serverKey, 'global');
    expect((await revokeToolGrant(h, { key: serverKey, scope: 'global' })).message).toMatch(/no longer available to chat in all projects/);
    expect((await revokeToolGrant(h, { key: serverKey, scope: 'global' })).message).toMatch(/was not enabled there/);
  });

  it('names what a wider grant admits, and that approval still applies', () => {
    const subject = resolveToolGrantSubject(host(), serverKey)!;
    const text = describeToolGrantConfirmation(subject, 'global');
    expect(text.detail).toContain('Its 2 tools (git_status, git_commit)');
    expect(text.detail).toContain('Every call still goes through tool approval');
    expect(text.detail).toContain('not in the repository');
    expect(text.confirmLabel).toBe('Allow in all projects');
  });

  it('describes access in one phrase', () => {
    expect(describeChatAccess([])).toBe('off');
    expect(describeChatAccess(['session', 'global'])).toBe('this chat, all projects');
  });
});

describe('message validation', () => {
  it('accepts a chip message carrying names only', () => {
    expect(isChatPanelMessage({ type: 'grantToolAccess', payload: { entryId: 'msg-1', key: serverKey, scope: 'project' } })).toBe(true);
  });

  it('refuses a chip message with an unknown scope, a missing key, or an oversized value', () => {
    expect(isChatPanelMessage({ type: 'grantToolAccess', payload: { entryId: 'msg-1', key: serverKey, scope: 'everywhere' } })).toBe(false);
    expect(isChatPanelMessage({ type: 'grantToolAccess', payload: { entryId: 'msg-1', scope: 'session' } })).toBe(false);
    expect(isChatPanelMessage({ type: 'grantToolAccess', payload: { entryId: 'x'.repeat(201), key: serverKey, scope: 'session' } })).toBe(false);
    expect(isChatPanelMessage({ type: 'grantToolAccess' })).toBe(false);
  });

  it('accepts a panel chat-access message for project, global or off, and nothing else', () => {
    expect(validatePanelMessage({ type: 'setChatAccess', payload: { serverId: SERVER_ID, scope: 'off' } })).toEqual({ type: 'setChatAccess', payload: { serverId: SERVER_ID, scope: 'off' } });
    expect(validatePanelMessage({ type: 'setChatAccess', payload: { serverId: SERVER_ID, scope: 'session' } })).toBeNull();
    expect(validatePanelMessage({ type: 'setChatAccess', payload: { serverId: '../x y', scope: 'project' } })).toBeNull();
  });
});

describe('surfaces say where chat may use a server', () => {
  it('the tree description says chat access, or nothing when unknown', () => {
    expect(describeMcpServerItem(serverState(), [])).toBe('connected • 2 tools • chat: off');
    expect(describeMcpServerItem(serverState(), ['project'])).toBe('connected • 2 tools • chat: this project');
    expect(describeMcpServerItem(serverState())).toBe('connected • 2 tools');
  });

  it('the panel row offers both scopes when off, and escapes the server name', () => {
    const off = renderChatAccessRow(SERVER_ID, 'Evil <img src=x>', []);
    expect(off).toContain('data-chat-access="off"');
    expect(off).toContain('data-scope="project"');
    expect(off).toContain('data-scope="global"');
    expect(off).not.toContain('<img');
    expect(off).not.toContain('data-scope="off"');
    const on = renderChatAccessRow(SERVER_ID, 'Git MCP Server', ['project']);
    expect(on).toContain('data-chat-access="on"');
    expect(on).not.toContain('data-scope="project"');
    expect(on).toContain('data-scope="off"');
    expect(renderChatAccessRow(SERVER_ID, 'Git', undefined)).toBe('');
  });

  it('reply metadata carries at most three suggestions, which the transcript validator accepts', () => {
    const suggestion = { key: serverKey, kind: 'mcp-server' as const, label: 'Git MCP Server', reason: 'named' as const, toolCount: 14, matchedTools: ['git_add'] };
    const meta = buildAssistantResponseMetadata('what about git?', {
      agentId: 'a', modelUsed: 'm', costUsd: 0, inputTokens: 1, outputTokens: 1,
      toolGrantSuggestions: [suggestion, { ...suggestion, key: 'skill:a' }, { ...suggestion, key: 'skill:b' }, { ...suggestion, key: 'skill:c' }],
    } as never);
    expect(meta.toolGrantSuggestions).toHaveLength(3);
    expect(meta.toolGrantSuggestions!.every(isSessionToolGrantSuggestion)).toBe(true);
    expect(isSessionToolGrantSuggestion({ ...suggestion, kind: 'anything' })).toBe(false);
  });

  it('the chat chip posts the reply id, the key and the scope — nothing else', () => {
    const script = readFileSync(new URL('../../media/chatPanel.js', import.meta.url), 'utf8');
    const start = script.indexOf('function renderToolGrantOffers');
    const body = script.slice(start, script.indexOf('function renderQuickReplyButtons', start));
    expect(body).toContain("vscode.postMessage({ type: 'grantToolAccess', payload: { entryId: entryId, key: key, scope: scope } })");
    expect(body.match(/vscode\.postMessage/g)).toHaveLength(1);
    expect(body).not.toMatch(/innerHTML/);
  });
});
