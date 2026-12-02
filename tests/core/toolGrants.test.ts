import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  collectInactiveTools,
  describeInactiveToolMatches,
  EMPTY_TOOL_GRANT_SNAPSHOT,
  grantCoverage,
  grantKeyForSkill,
  isToolGrantScope,
  MAX_STORED_TOOL_GRANTS,
  mcpServerIdOfSkill,
  mergeToolGrantSuggestions,
  parseToolGrantKey,
  readStoredToolGrants,
  suggestToolGrants,
  TOOL_GRANT_STORAGE_KEYS,
  toolGrantKey,
  ToolGrantStore,
  type ToolGrantMemento,
} from '../../src/core/toolGrants.ts';
import { SkillsRegistry } from '../../src/core/skillsRegistry.ts';
import type { AgentDefinition, SkillDefinition } from '../../src/types.ts';

const GIT_SERVER = 'a842c0e0-1111-2222-3333-444455556666';
const AZURE_SERVER = '8736ee9d-1111-2222-3333-444455556666';

function memento(initial: Record<string, unknown> = {}): ToolGrantMemento & { data: Record<string, unknown> } {
  const data: Record<string, unknown> = { ...initial };
  return {
    data,
    get: <T>(key: string) => data[key] as T | undefined,
    update: async (key: string, value: unknown) => { data[key] = value; },
  };
}

function mcpSkill(serverId: string, serverName: string, tool: string, description = ''): SkillDefinition {
  return {
    id: `mcp:${serverId}:${tool}`,
    name: `[MCP] ${tool}`,
    description: `${serverName} › ${description || tool}`,
    parameters: { type: 'object', properties: {} },
    source: `mcp://${serverId}/${tool}`,
    builtIn: false,
    execute: async () => '',
  };
}

function builtIn(id: string, description = id): SkillDefinition {
  return { id, name: id, description, parameters: { type: 'object', properties: {} }, builtIn: true, execute: async () => '' };
}

function custom(id: string, description = id): SkillDefinition {
  return { id, name: id, description, parameters: { type: 'object', properties: {} }, builtIn: false, execute: async () => '' };
}

const gitServerSkills = ['git_status', 'git_add', 'git_commit', 'git_log', 'git_diff', 'git_branch']
  .map(tool => mcpSkill(GIT_SERVER, 'Git MCP Server', tool, `Runs ${tool.replace('_', ' ')}`));
const azureSkills = ['storage_account_list', 'deploy_app', 'keyvault_secret_get']
  .map(tool => mcpSkill(AZURE_SERVER, 'Azure MCP Server', tool));

const names: Record<string, string> = { [GIT_SERVER]: 'Git MCP Server', [AZURE_SERVER]: 'Azure MCP Server' };
const serverName = (id: string) => names[id];
const noAvailabilityIssues = { isDisabledByUser: () => false, isSuspended: () => false };
const gitServerKey = toolGrantKey({ kind: 'mcp-server', serverId: GIT_SERVER })!;

describe('toolGrants keys', () => {
  it('round-trips server and skill keys', () => {
    expect(parseToolGrantKey(toolGrantKey({ kind: 'mcp-server', serverId: GIT_SERVER }))).toEqual({ kind: 'mcp-server', serverId: GIT_SERVER });
    expect(parseToolGrantKey(toolGrantKey({ kind: 'skill', skillId: 'terminal-run' }))).toEqual({ kind: 'skill', skillId: 'terminal-run' });
  });

  it('refuses ids it cannot name rather than cleaning them', () => {
    expect(toolGrantKey({ kind: 'skill', skillId: 'has space' })).toBeUndefined();
    expect(toolGrantKey({ kind: 'mcp-server', serverId: '' })).toBeUndefined();
    expect(parseToolGrantKey('skill:../etc')).toBeUndefined();
    expect(parseToolGrantKey('server:x')).toBeUndefined();
    expect(parseToolGrantKey(42)).toBeUndefined();
  });

  it('reads the server id from an MCP skill id or source, and nothing from anything else', () => {
    expect(mcpServerIdOfSkill(gitServerSkills[0]!)).toBe(GIT_SERVER);
    expect(mcpServerIdOfSkill({ id: 'odd', source: `mcp://${GIT_SERVER}/git_add` })).toBe(GIT_SERVER);
    expect(mcpServerIdOfSkill(builtIn('git-commit'))).toBeUndefined();
    expect(grantKeyForSkill(gitServerSkills[0]!)).toBe(gitServerKey);
    expect(grantKeyForSkill(builtIn('terminal-run'))).toBe('skill:terminal-run');
  });

  it('only accepts the three scopes', () => {
    expect(['session', 'project', 'global'].every(isToolGrantScope)).toBe(true);
    expect(isToolGrantScope('workspace')).toBe(false);
  });
});

describe('grantCoverage', () => {
  it('names a skill grant before a server grant', () => {
    const skill = gitServerSkills[0]!;
    expect(grantCoverage({ keys: new Set([gitServerKey]) }, skill)).toBe('server');
    expect(grantCoverage({ keys: new Set([gitServerKey, `skill:${skill.id}`]) }, skill)).toBe('skill');
    expect(grantCoverage(EMPTY_TOOL_GRANT_SNAPSHOT, skill)).toBeUndefined();
    expect(grantCoverage(undefined, skill)).toBeUndefined();
  });
});

describe('readStoredToolGrants', () => {
  it('drops unreadable entries, duplicates, and anything past the cap', () => {
    const grants = [
      { key: gitServerKey, grantedAt: '2026-11-24T10:00:00.000Z', label: 'Git\u0007 MCP' },
      { key: gitServerKey, grantedAt: '2026-11-24T10:00:00.000Z' },
      { key: 'nonsense', grantedAt: '2026-11-24T10:00:00.000Z' },
      { key: 'skill:terminal-run', grantedAt: 'not a date' },
      'not an object',
    ];
    const read = readStoredToolGrants({ version: 1, grants });
    expect(read.refused).toBe(false);
    expect(read.grants).toEqual([{ key: gitServerKey, grantedAt: '2026-11-24T10:00:00.000Z', label: 'Git MCP' }]);

    const many = Array.from({ length: MAX_STORED_TOOL_GRANTS + 20 }, (_, index) => ({ key: `skill:s${index}`, grantedAt: '2026-01-01T00:00:00Z' }));
    expect(readStoredToolGrants({ version: 1, grants: many }).grants).toHaveLength(MAX_STORED_TOOL_GRANTS);
  });

  it('refuses a newer document rather than reading it as empty-and-writable', () => {
    expect(readStoredToolGrants({ version: 2, grants: [{ key: gitServerKey, grantedAt: '2026-01-01T00:00:00Z' }] })).toEqual({ grants: [], refused: true });
    expect(readStoredToolGrants('garbage')).toEqual({ grants: [], refused: false });
  });

  it('is idempotent on what it accepts (property)', () => {
    fc.assert(fc.property(fc.array(fc.record({
      key: fc.oneof(fc.constant(gitServerKey), fc.constant('skill:terminal-run'), fc.string()),
      grantedAt: fc.oneof(fc.constant('2026-11-24T00:00:00.000Z'), fc.string()),
      label: fc.option(fc.string(), { nil: undefined }),
    })), raw => {
      const once = readStoredToolGrants({ version: 1, grants: raw }).grants;
      const twice = readStoredToolGrants({ version: 1, grants: once }).grants;
      expect(twice).toEqual(once);
    }));
  });
});

describe('ToolGrantStore', () => {
  const fixedNow = () => new Date('2026-11-24T12:00:00.000Z');

  it('keeps "this chat" in memory, per conversation', async () => {
    const workspace = memento();
    const global = memento();
    const store = new ToolGrantStore({ workspaceState: workspace, globalState: global, now: fixedNow });
    expect(await store.grant(gitServerKey, 'session', { sessionId: 'chat-1' })).toEqual({ ok: true, changed: true });
    expect(store.scopesFor(gitServerKey, 'chat-1')).toEqual(['session']);
    expect(store.scopesFor(gitServerKey, 'chat-2')).toEqual([]);
    expect(store.snapshot('chat-2').keys.has(gitServerKey)).toBe(false);
    expect(workspace.data).toEqual({});
    expect(global.data).toEqual({});
    store.clearSession('chat-1');
    expect(store.scopesFor(gitServerKey, 'chat-1')).toEqual([]);
  });

  it('refuses a conversation grant with no conversation', async () => {
    const store = new ToolGrantStore({ workspaceState: memento(), globalState: memento() });
    const result = await store.grant(gitServerKey, 'session', {});
    expect(result.ok).toBe(false);
  });

  it('writes project grants to workspace state and global grants to global state', async () => {
    const workspace = memento();
    const global = memento();
    const store = new ToolGrantStore({ workspaceState: workspace, globalState: global, now: fixedNow });
    await store.grant(gitServerKey, 'project', { label: 'Git MCP Server' });
    await store.grant('skill:terminal-run', 'global');
    expect(workspace.data[TOOL_GRANT_STORAGE_KEYS.project]).toEqual({
      version: 1,
      grants: [{ key: gitServerKey, grantedAt: '2026-11-24T12:00:00.000Z', label: 'Git MCP Server' }],
    });
    expect((global.data[TOOL_GRANT_STORAGE_KEYS.global] as { grants: unknown[] }).grants).toHaveLength(1);
    expect(store.snapshot().keys).toEqual(new Set([gitServerKey, 'skill:terminal-run']));
    expect(await store.grant(gitServerKey, 'project')).toEqual({ ok: true, changed: false });
  });

  it('revokes from one scope without touching the others', async () => {
    const store = new ToolGrantStore({ workspaceState: memento(), globalState: memento() });
    await store.grant(gitServerKey, 'project');
    await store.grant(gitServerKey, 'global');
    expect(store.scopesFor(gitServerKey)).toEqual(['project', 'global']);
    expect(await store.revoke(gitServerKey, 'project')).toEqual({ ok: true, changed: true });
    expect(store.scopesFor(gitServerKey)).toEqual(['global']);
    expect(await store.revoke(gitServerKey, 'project')).toEqual({ ok: true, changed: false });
  });

  it('never overwrites a newer build’s grant list', async () => {
    const workspace = memento({ [TOOL_GRANT_STORAGE_KEYS.project]: { version: 9, grants: [] } });
    const store = new ToolGrantStore({ workspaceState: workspace, globalState: memento() });
    const result = await store.grant(gitServerKey, 'project');
    expect(result.ok).toBe(false);
    expect(workspace.data[TOOL_GRANT_STORAGE_KEYS.project]).toEqual({ version: 9, grants: [] });
  });

  it('tells listeners about real changes only', async () => {
    const store = new ToolGrantStore({ workspaceState: memento(), globalState: memento() });
    let changes = 0;
    store.onDidChange(() => { changes += 1; });
    await store.grant(gitServerKey, 'project');
    await store.grant(gitServerKey, 'project');
    await store.revoke(gitServerKey, 'global');
    expect(changes).toBe(1);
  });

  it('a revoked key never stays in the snapshot (property)', async () => {
    await fc.assert(fc.asyncProperty(
      fc.array(fc.record({ op: fc.constantFrom('grant', 'revoke'), scope: fc.constantFrom('session', 'project', 'global') as fc.Arbitrary<'session' | 'project' | 'global'> }), { maxLength: 20 }),
      async ops => {
        const store = new ToolGrantStore({ workspaceState: memento(), globalState: memento() });
        const held = new Set<string>();
        for (const { op, scope } of ops) {
          if (op === 'grant') {
            await store.grant(gitServerKey, scope, { sessionId: 'chat-1' });
            held.add(scope);
          } else {
            await store.revoke(gitServerKey, scope, { sessionId: 'chat-1' });
            held.delete(scope);
          }
        }
        expect(store.snapshot('chat-1').keys.has(gitServerKey)).toBe(held.size > 0);
        expect(new Set(store.scopesFor(gitServerKey, 'chat-1'))).toEqual(held);
      },
    ));
  });
});

describe('collectInactiveTools', () => {
  it('groups MCP tools under their server and skips eligible, suspended and switched-off ones', () => {
    const all = [...gitServerSkills, builtIn('git-commit'), custom('my-script')];
    const candidates = collectInactiveTools(all, new Set(['git-commit']), {
      isDisabledByUser: id => id === gitServerSkills[1]!.id,
      isSuspended: id => id === gitServerSkills[2]!.id,
    });
    expect(candidates.filter(entry => entry.kind === 'mcp').map(entry => entry.skill.id)).toEqual(
      gitServerSkills.filter((_, index) => index !== 1 && index !== 2).map(skill => skill.id),
    );
    expect(candidates.every(entry => entry.kind !== 'mcp' || entry.key === gitServerKey)).toBe(true);
    expect(candidates.find(entry => entry.skill.id === 'my-script')).toMatchObject({ kind: 'custom', key: 'skill:my-script' });
  });

  it('offers a switched-off built-in under its own key, and never an allowlist omission', () => {
    const candidates = collectInactiveTools([builtIn('terminal-run'), builtIn('git-push')], new Set(), {
      isDisabledByUser: id => id === 'terminal-run',
      isSuspended: () => false,
    });
    expect(candidates).toEqual([expect.objectContaining({ kind: 'switched-off', key: 'skill:terminal-run' })]);
  });

  it('leaves out anything already granted', () => {
    const candidates = collectInactiveTools(gitServerSkills, new Set(), noAvailabilityIssues, { keys: new Set([gitServerKey]) });
    expect(candidates).toEqual([]);
  });
});

describe('suggestToolGrants', () => {
  const candidates = collectInactiveTools([...gitServerSkills, ...azureSkills], new Set(), noAvailabilityIssues);

  it('always offers a server the request names', () => {
    const suggestions = suggestToolGrants({ query: 'what about the Git MCP server?', candidates, eligible: [builtIn('git-commit'), builtIn('git-status')], serverName });
    expect(suggestions[0]).toMatchObject({ key: gitServerKey, label: 'Git MCP Server', reason: 'named', toolCount: 6, kind: 'mcp-server' });
    expect(suggestions.some(entry => entry.label === 'Azure MCP Server')).toBe(false);
  });

  it('does not offer a server for words a built-in already covers', () => {
    // The case that started this: "commit and push" with git-commit in the pool.
    const suggestions = suggestToolGrants({ query: 'commit and push', candidates, eligible: [builtIn('git-commit'), builtIn('git-push')], serverName });
    expect(suggestions).toEqual([]);
  });

  it('offers a server whose tool matches what nothing eligible covers', () => {
    const suggestions = suggestToolGrants({ query: 'commit and push', candidates, eligible: [builtIn('file-read')], serverName });
    expect(suggestions).toEqual([expect.objectContaining({ key: gitServerKey, reason: 'matched', matchedTools: ['git_commit'] })]);
  });

  it('ignores one generic word on its own', () => {
    expect(suggestToolGrants({ query: 'show me the status', candidates, eligible: [], serverName })).toEqual([]);
    expect(suggestToolGrants({ query: 'list everything', candidates, eligible: [], serverName })).toEqual([]);
  });

  it('matches a distinctive tool word', () => {
    const suggestions = suggestToolGrants({ query: 'deploy the app to staging', candidates, eligible: [], serverName });
    expect(suggestions[0]).toMatchObject({ label: 'Azure MCP Server', matchedTools: ['deploy_app'] });
  });

  it('does not count the server name in a tool description as a match for every tool', () => {
    const suggestions = suggestToolGrants({ query: 'tell me about azure pricing', candidates, eligible: [], serverName });
    // "azure" names the server, so it is offered — once, as named — and not via descriptions.
    expect(suggestions).toEqual([expect.objectContaining({ label: 'Azure MCP Server', reason: 'named' })]);
  });

  it('names a switched-off skill by its id', () => {
    const switchedOff = collectInactiveTools([builtIn('terminal-run', 'Run a shell command')], new Set(), {
      isDisabledByUser: () => true,
      isSuspended: () => false,
    });
    const suggestions = suggestToolGrants({ query: 'run it in the terminal', candidates: switchedOff, eligible: [], serverName });
    expect(suggestions).toEqual([expect.objectContaining({ key: 'skill:terminal-run', reason: 'named', switchedOff: true })]);
  });

  it('caps the chips and ranks named first', () => {
    const words = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot'];
    const many = words.map(word => mcpSkill(`server-${word}`, `Host ${word}`, 'deploy_site'));
    const manyNames = (id: string) => `Host ${id.slice('server-'.length)}`;
    const suggestions = suggestToolGrants({ query: 'deploy with host echo', candidates: collectInactiveTools(many, new Set(), noAvailabilityIssues), eligible: [], serverName: manyNames });
    expect(suggestions).toHaveLength(3);
    expect(suggestions[0]).toMatchObject({ label: 'Host echo', reason: 'named' });
  });

  it('never suggests something that is not a candidate (property)', () => {
    fc.assert(fc.property(fc.string({ maxLength: 80 }), query => {
      const suggestions = suggestToolGrants({ query, candidates, eligible: [], serverName });
      const keys = new Set(candidates.map(candidate => candidate.key));
      expect(suggestions.length).toBeLessThanOrEqual(3);
      expect(suggestions.every(suggestion => keys.has(suggestion.key))).toBe(true);
    }));
  });

  it('is deterministic for the same input (property)', () => {
    fc.assert(fc.property(fc.string({ maxLength: 60 }), query => {
      const first = suggestToolGrants({ query, candidates, eligible: [], serverName });
      const second = suggestToolGrants({ query, candidates: [...candidates].reverse(), eligible: [], serverName });
      expect(second.map(entry => entry.key)).toEqual(first.map(entry => entry.key));
    }));
  });
});

describe('describeInactiveToolMatches', () => {
  it('tells the model the tool exists and must not be reported missing', () => {
    const text = describeInactiveToolMatches('git add', [{
      key: gitServerKey, kind: 'mcp-server', label: 'Git MCP Server', reason: 'matched', toolCount: 14, matchedTools: ['git_add'],
    }]);
    expect(text).toContain('Installed but not enabled for chat');
    expect(text).toContain('Git MCP Server (MCP server, 14 tools): git_add');
    expect(text).toMatch(/Do not tell the user the capability is missing/);
  });

  it('merges suggestions without duplicates and within the cap', () => {
    const one = { key: 'skill:a', kind: 'skill' as const, label: 'a', reason: 'matched' as const, toolCount: 1, matchedTools: [] };
    const two = { ...one, key: 'skill:b', label: 'b' };
    expect(mergeToolGrantSuggestions([one], [one, two]).map(entry => entry.key)).toEqual(['skill:a', 'skill:b']);
    expect(mergeToolGrantSuggestions([one, two, { ...one, key: 'skill:c' }], [{ ...one, key: 'skill:d' }])).toHaveLength(3);
  });
});

describe('SkillsRegistry with grants', () => {
  function registryWith(skills: SkillDefinition[]): SkillsRegistry {
    const registry = new SkillsRegistry();
    for (const skill of skills) {
      registry.register(skill);
    }
    return registry;
  }
  const agent = { id: 'github-operator', skills: [] } as unknown as AgentDefinition;

  it('admits a granted server’s registered tools to a task-scoped agent', () => {
    const registry = registryWith([builtIn('git-commit'), ...gitServerSkills]);
    expect(registry.getSkillsForAgent(agent).map(skill => skill.id)).toEqual(['git-commit']);
    const granted = registry.getSkillsForAgent(agent, { keys: new Set([gitServerKey]) }).map(skill => skill.id);
    expect(granted).toEqual(['git-commit', ...gitServerSkills.map(skill => skill.id)]);
  });

  it('never admits a suspended tool, and a server grant never re-admits one switched off', () => {
    const registry = registryWith(gitServerSkills);
    registry.suspend(gitServerSkills[0]!.id, 'disconnected');
    registry.disable(gitServerSkills[1]!.id);
    const ids = registry.getSkillsForAgent(agent, { keys: new Set([gitServerKey]) }).map(skill => skill.id);
    expect(ids).not.toContain(gitServerSkills[0]!.id);
    expect(ids).not.toContain(gitServerSkills[1]!.id);
    // Naming the one skill is the newer, narrower decision.
    const named = registry.getSkillsForAgent(agent, { keys: new Set([gitServerKey, `skill:${gitServerSkills[1]!.id}`]) }).map(skill => skill.id);
    expect(named).toContain(gitServerSkills[1]!.id);
    expect(named).not.toContain(gitServerSkills[0]!.id);
  });

  it('re-admits a switched-off built-in only through its own grant', () => {
    const registry = registryWith([builtIn('terminal-run')]);
    registry.disable('terminal-run');
    expect(registry.getSkillsForAgent(agent)).toEqual([]);
    expect(registry.getSkillsForAgent(agent, { keys: new Set(['skill:terminal-run']) }).map(skill => skill.id)).toEqual(['terminal-run']);
  });

  it('grants never remove anything (property)', () => {
    fc.assert(fc.property(fc.subarray([gitServerKey, 'skill:my-script', 'skill:terminal-run']), keys => {
      const registry = registryWith([builtIn('git-commit'), builtIn('terminal-run'), custom('my-script'), ...gitServerSkills]);
      const base = new Set(registry.getSkillsForAgent(agent).map(skill => skill.id));
      const withGrants = new Set(registry.getSkillsForAgent(agent, { keys: new Set(keys) }).map(skill => skill.id));
      for (const id of base) {
        expect(withGrants.has(id)).toBe(true);
      }
    }));
  });
});
