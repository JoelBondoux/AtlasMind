import { describe, expect, it, vi } from 'vitest';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { AgentRegistry } from '../../src/core/agentRegistry.ts';
import { SkillsRegistry } from '../../src/core/skillsRegistry.ts';
import { ModelRouter } from '../../src/core/modelRouter.ts';
import { MemoryManager } from '../../src/memory/memoryManager.ts';
import { CostTracker } from '../../src/core/costTracker.ts';
import { ProviderRegistry } from '../../src/providers/index.ts';
import { TaskProfiler } from '../../src/core/taskProfiler.ts';
import { createBuiltinSkills } from '../../src/skills/index.ts';
import { toolGrantKey, type ToolGrantSnapshot } from '../../src/core/toolGrants.ts';
import type { AgentDefinition, SkillDefinition, SkillExecutionContext, TaskResult } from '../../src/types.ts';
import type { ChatMessage, CompletionRequest, CompletionResponse, ProviderAdapter } from '../../src/providers/adapter.ts';

/**
 * Chat tool grants through a real orchestrator turn: a connected MCP server no
 * agent may use is offered as a chip, `find-tool` names it instead of
 * searching the internet, and a grant puts its tools in the pool.
 */

const SHOP_SERVER = 'shop-1111-2222';
const shopKey = toolGrantKey({ kind: 'mcp-server', serverId: SHOP_SERVER })!;

function mcpSkill(tool: string, description: string): SkillDefinition {
  return {
    id: `mcp:${SHOP_SERVER}:${tool}`,
    name: `[MCP] ${tool}`,
    description: `Shopify MCP Server › ${description}`,
    parameters: { type: 'object', properties: {} },
    source: `mcp://${SHOP_SERVER}/${tool}`,
    builtIn: false,
    execute: async () => 'catalog result',
  };
}

function skillContext(): SkillExecutionContext {
  return new Proxy({ workspaceRootPath: '/workspace' } as Record<string, unknown>, {
    get: (target, key) => (key in target ? target[key as string] : (target[key as string] = vi.fn().mockResolvedValue(''))),
  }) as unknown as SkillExecutionContext;
}

interface Harness {
  orchestrator: Orchestrator;
  requests: CompletionRequest[];
  externalSearch: ReturnType<typeof vi.fn>;
}

function harness(options: {
  grants?: ToolGrantSnapshot;
  suggestionsEnabled?: boolean;
  findToolQuery?: string;
}): Harness {
  const requests: CompletionRequest[] = [];
  let round = 0;
  const provider: ProviderAdapter = {
    providerId: 'openai',
    complete: vi.fn(async (request: CompletionRequest): Promise<CompletionResponse> => {
      requests.push(request);
      const holdsFindTool = (request.tools ?? []).some(tool => tool.name === 'find-tool');
      if (options.findToolQuery && holdsFindTool && round === 0) {
        round += 1;
        return {
          content: '', model: request.model, inputTokens: 10, outputTokens: 5, finishReason: 'tool_calls',
          toolCalls: [{ id: 'call-1', name: 'find-tool', arguments: { query: options.findToolQuery } }],
        };
      }
      return { content: 'Done.', model: request.model, inputTokens: 10, outputTokens: 5, finishReason: 'stop' };
    }),
    listModels: vi.fn().mockResolvedValue([]),
    healthCheck: vi.fn().mockResolvedValue(true),
  };

  const router = new ModelRouter();
  router.registerProvider({
    id: 'openai', displayName: 'OpenAI', apiKeySettingKey: '', enabled: true, pricingModel: 'pay-per-token',
    models: [{
      id: 'openai/gpt-4o-mini', provider: 'openai', name: 'gpt-4o-mini', contextWindow: 128_000,
      inputPricePer1k: 0.00015, outputPricePer1k: 0.0006, capabilities: ['chat', 'code', 'function_calling'], enabled: true,
    }],
  });
  const providers = new ProviderRegistry();
  providers.register(provider);
  const skills = new SkillsRegistry();
  for (const skill of createBuiltinSkills()) {
    skills.register(skill);
  }
  skills.register(mcpSkill('search_catalog', 'Search the store catalog for products'));
  skills.register(mcpSkill('learn_shopify_api', 'Explain the Shopify Admin API'));
  const agents = new AgentRegistry();
  agents.register({
    id: 'github-operator', name: 'GitHub Operator', role: 'github and version control specialist',
    description: 'git', systemPrompt: 'git', skills: [], primaryRoutingNeeds: ['git'], builtIn: true,
  } as unknown as AgentDefinition);

  const orchestrator = new Orchestrator(
    agents, skills, router, new MemoryManager(), new CostTracker(), providers, skillContext(), new TaskProfiler(),
    undefined, undefined as never, {} as never,
  );
  const externalSearch = vi.fn(async () => ({ status: 'searched' as const, finderCount: 1, resources: [], errors: [] }));
  orchestrator.setExternalCapabilitySearch(externalSearch);
  orchestrator.setToolGrantProvider({
    snapshot: () => options.grants ?? { keys: new Set() },
    serverName: id => (id === SHOP_SERVER ? 'Shopify MCP Server' : undefined),
    suggestionsEnabled: () => options.suggestionsEnabled !== false,
  });
  return { orchestrator, requests, externalSearch };
}

async function run(h: Harness, message: string, context: Record<string, unknown> = {}): Promise<TaskResult> {
  return h.orchestrator.processTask({
    id: `task-${Math.random().toString(36).slice(2)}`,
    userMessage: message,
    context: { chatSessionId: 'chat-1', ...context },
    constraints: { budget: 'cheap', speed: 'fast' },
    timestamp: new Date().toISOString(),
  } as never);
}

function toolNames(request: CompletionRequest | undefined): string[] {
  return (request?.tools ?? []).map(tool => tool.name);
}

function findToolResult(requests: CompletionRequest[]): string | undefined {
  for (const request of requests) {
    const message = request.messages.find((entry: ChatMessage) => entry.role === 'tool');
    if (message) {
      return message.content;
    }
  }
  return undefined;
}

describe('chat tool grants in a turn', () => {
  it('offers a connected server the prompt names, and sends none of its tools', async () => {
    const h = harness({});
    const result = await run(h, 'can the Shopify MCP server look this up?');
    expect(result.toolGrantSuggestions).toEqual([
      expect.objectContaining({ key: shopKey, label: 'Shopify MCP Server', reason: 'named', toolCount: 2 }),
    ]);
    for (const request of h.requests) {
      expect(toolNames(request).some(name => name.startsWith('mcp:'))).toBe(false);
    }
  });

  it('find-tool names an installed-but-inactive tool and does not search the internet', async () => {
    const h = harness({ findToolQuery: 'shopify catalog' });
    const result = await run(h, 'commit and push');
    const toolResult = findToolResult(h.requests);
    expect(toolResult).toContain('Installed but not enabled for chat');
    expect(toolResult).toContain('Shopify MCP Server');
    expect(toolResult).toMatch(/Do not tell the user the capability is missing/);
    expect(h.externalSearch).not.toHaveBeenCalled();
    expect(result.toolGrantSuggestions?.map(entry => entry.key)).toEqual([shopKey]);
  });

  it('names the inactive tool even when weak local matches were handed over', async () => {
    // "search" matches several built-in descriptions; the tool built for the
    // job is still the Shopify server's, and it must not be hidden by them.
    const h = harness({ findToolQuery: 'search the product catalog' });
    const result = await run(h, 'commit and push');
    const toolResult = findToolResult(h.requests) ?? '';
    expect(toolResult).toMatch(/added and callable now/);
    expect(toolResult).toContain('Also installed but not enabled for chat');
    expect(toolResult).toContain('search_catalog');
    expect(h.externalSearch).not.toHaveBeenCalled();
    expect(result.toolGrantSuggestions?.map(entry => entry.key)).toEqual([shopKey]);
  });

  it('a grant puts the server’s tools in the pool, so find-tool hands one over', async () => {
    const h = harness({ grants: { keys: new Set([shopKey]) }, findToolQuery: 'search the product catalog' });
    const result = await run(h, 'commit and push');
    const afterSearch = h.requests[h.requests.length - 1];
    expect(toolNames(afterSearch)).toContain(`mcp:${SHOP_SERVER}:search_catalog`);
    expect(findToolResult(h.requests)).toMatch(/added and callable now/);
    expect(result.toolGrantSuggestions).toBeUndefined();
    expect(h.externalSearch).not.toHaveBeenCalled();
  });

  it('offers nothing on a subtask', async () => {
    const h = harness({});
    const result = await run(h, 'can the Shopify MCP server look this up?', { __subTask: true });
    expect(result.toolGrantSuggestions).toBeUndefined();
  });

  it('with suggestions switched off, offers nothing and find-tool falls through as before', async () => {
    const h = harness({ suggestionsEnabled: false, findToolQuery: 'shopify catalog' });
    const result = await run(h, 'commit and push');
    expect(result.toolGrantSuggestions).toBeUndefined();
    expect(findToolResult(h.requests)).not.toContain('Installed but not enabled');
    expect(h.externalSearch).toHaveBeenCalledTimes(1);
  });

  it('reads "this chat" grants for the conversation the turn belongs to, native chat included', async () => {
    const h = harness({});
    const seen: Array<string | undefined> = [];
    h.orchestrator.setToolGrantProvider({
      snapshot: sessionId => { seen.push(sessionId); return { keys: new Set() }; },
      serverName: () => undefined,
      suggestionsEnabled: () => true,
    });
    await run(h, 'hello', { chatSessionId: undefined, __toolGrantSessionId: 'chat-native-1' });
    await run(h, 'hello', { chatSessionId: 'chat-panel-1' });
    expect(seen).toEqual(['chat-native-1', 'chat-panel-1']);
  });

  it('still sends the built-in git tools for "commit and push", with no chip for a server they already cover', async () => {
    const h = harness({});
    const result = await run(h, 'commit and push');
    const first = h.requests.find(request => (request.tools ?? []).length > 0);
    expect(toolNames(first)).toEqual(expect.arrayContaining(['git-commit', 'git-push']));
    expect(result.toolGrantSuggestions).toBeUndefined();
  });
});
