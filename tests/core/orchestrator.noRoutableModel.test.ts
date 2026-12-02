/**
 * A chat turn with nothing to route to refuses, and says why.
 *
 * Field case (0.509.1): every provider was switched off or had every model
 * disabled, while LM Studio and Unsloth Studio were configured and reachable.
 * `router.selectModel` never comes back empty — it substitutes `local/echo-1` —
 * and the local adapter answers that placeholder by repeating the last user
 * message. So the turn "succeeded" and showed the operator AtlasMind's own
 * continuation prompt as the answer, labelled `local/echo-1`, with nothing
 * saying that no model was switched on.
 */
import { describe, expect, it, vi } from 'vitest';
import { Orchestrator } from '../../src/core/orchestrator.ts';
import { AgentRegistry } from '../../src/core/agentRegistry.ts';
import { SkillsRegistry } from '../../src/core/skillsRegistry.ts';
import { ModelRouter } from '../../src/core/modelRouter.ts';
import { MemoryManager } from '../../src/memory/memoryManager.ts';
import { CostTracker } from '../../src/core/costTracker.ts';
import { ProviderRegistry } from '../../src/providers/index.ts';
import { LocalEchoAdapter } from '../../src/providers/registry.ts';
import { TaskProfiler } from '../../src/core/taskProfiler.ts';
import type { ProviderAdapter } from '../../src/providers/adapter.ts';
import type { ModelInfo, SkillExecutionContext, TaskRequest } from '../../src/types.ts';

const LM_STUDIO = { id: 'lm-studio', label: 'LM Studio', baseUrl: 'http://localhost:1234/v1' };

function localModel(id: string, enabled: boolean): ModelInfo {
  return {
    id, provider: 'local', name: id, contextWindow: 32_768,
    inputPricePer1k: 0, outputPricePer1k: 0, capabilities: ['chat', 'code', 'function_calling'], enabled,
  };
}

function build(localModels: ModelInfo[], local: ProviderAdapter) {
  const agents = new AgentRegistry();
  agents.register({
    id: 'default',
    name: 'Default Assistant',
    role: 'general assistant',
    description: 'Fallback.',
    systemPrompt: 'You are helpful.',
    skills: ['file-read'],
  });

  const skills = new SkillsRegistry();
  skills.register({
    id: 'file-read',
    name: 'Read File',
    description: 'Reads a file from the workspace',
    parameters: { type: 'object', properties: { path: { type: 'string', description: 'File path' } }, required: ['path'] },
    builtIn: true,
    execute: async () => 'contents',
  });
  skills.setScanResult({ skillId: 'file-read', status: 'passed', scannedAt: new Date().toISOString(), issues: [] });

  const router = new ModelRouter();
  router.registerProvider({
    id: 'anthropic',
    displayName: 'Anthropic',
    apiKeySettingKey: 'atlasmind.provider.anthropic.apiKey',
    enabled: false,
    pricingModel: 'pay-per-token',
    models: [{
      id: 'anthropic/claude', provider: 'anthropic', name: 'Claude', contextWindow: 200_000,
      inputPricePer1k: 0.003, outputPricePer1k: 0.015, capabilities: ['chat', 'code', 'function_calling'], enabled: false,
    }],
  });
  router.registerProvider({
    id: 'local',
    displayName: 'Local',
    apiKeySettingKey: '',
    enabled: true,
    pricingModel: 'free',
    models: localModels,
  });

  const providers = new ProviderRegistry();
  providers.register(local);

  return new Orchestrator(
    agents,
    skills,
    router,
    new MemoryManager(),
    new CostTracker(),
    providers,
    { workspaceRootPath: '/workspace' } as unknown as SkillExecutionContext,
    new TaskProfiler(),
    undefined,
    { emit: vi.fn() } as never,
    { toolApprovalGate: async () => ({ approved: true }) },
    { maxToolIterations: 3, maxToolCallsPerTurn: 3, toolExecutionTimeoutMs: 10_000, providerTimeoutMs: 30_000 },
  );
}

const REQUEST: TaskRequest = {
  id: 'task-no-model',
  userMessage: 'Help me understand and resolve this MCP server connection error.',
  context: {},
  constraints: { budget: 'auto', speed: 'auto' },
  timestamp: '2026-10-24T00:00:00.000Z',
};

describe('a chat turn with no routable model', () => {
  it('refuses with the reason instead of answering with the echo placeholder', async () => {
    // Endpoints configured and reachable; every model behind them switched off.
    const local = new LocalEchoAdapter({ getEndpoints: () => [LM_STUDIO] });
    const complete = vi.spyOn(local, 'complete');
    const orchestrator = build([
      localModel('local/lm-studio@@qwen3-4b-instruct-2507', false),
      localModel('local/lm-studio@@openai/gpt-oss-20b', false),
    ], local);

    const result = await orchestrator.processTask(REQUEST);

    expect(complete).not.toHaveBeenCalled();
    expect(result.response).not.toMatch(/Local adapter response/);
    expect(result.response).toBe(
      'No model is available to route this turn to, so nothing was sent. '
      + '1 of 2 providers are switched off (Anthropic); Local is on but has every chat model switched off. '
      + 'Switch a provider or a model back on in the AtlasMind Models view, then ask again.',
    );
  });

  it('refuses rather than parroting on a fresh install whose only local model is the placeholder', async () => {
    const local = new LocalEchoAdapter({ getEndpoints: () => [] });
    const complete = vi.spyOn(local, 'complete');
    const orchestrator = build([localModel('local/echo-1', true)], local);

    const result = await orchestrator.processTask(REQUEST);

    expect(complete).not.toHaveBeenCalled();
    expect(result.response).toContain('Local is on but lists no chat models');
    expect(result.response).not.toMatch(/Local adapter response/);
  });

  it('still routes normally once a model is switched on', async () => {
    const local: ProviderAdapter = {
      providerId: 'local',
      complete: vi.fn().mockResolvedValue({
        content: 'Answered.', model: 'local/lm-studio@@qwen3-4b-instruct-2507', inputTokens: 10, outputTokens: 5, finishReason: 'stop',
      }),
      listModels: vi.fn().mockResolvedValue(['local/lm-studio@@qwen3-4b-instruct-2507']),
      healthCheck: vi.fn().mockResolvedValue(true),
    };
    const orchestrator = build([localModel('local/lm-studio@@qwen3-4b-instruct-2507', true)], local);

    const result = await orchestrator.processTask(REQUEST);

    expect(local.complete).toHaveBeenCalled();
    expect(result.modelUsed).toBe('local/lm-studio@@qwen3-4b-instruct-2507');
    expect(result.response).toBe('Answered.');
  });
});

describe('LocalEchoAdapter.echoesInsteadOfAnswering', () => {
  // Parity: the question the Orchestrator asks must match what `complete` does.
  it.each([
    ['the placeholder, with an endpoint configured', [LM_STUDIO], 'local/echo-1', true],
    ['any model, with no endpoint configured', [], 'local/lm-studio@@qwen3-4b', true],
    ['an endpoint model, with that endpoint configured', [LM_STUDIO], 'local/lm-studio@@qwen3-4b', false],
  ])('%s', async (_label, endpoints, modelId, echoes) => {
    const adapter = new LocalEchoAdapter({ getEndpoints: () => endpoints });

    expect(adapter.echoesInsteadOfAnswering(modelId)).toBe(echoes);
    if (echoes) {
      const response = await adapter.complete({ model: modelId, messages: [{ role: 'user', content: 'hi' }] });
      expect(response.content).toBe('Local adapter response: hi');
    }
  });
});
