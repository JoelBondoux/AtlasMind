/**
 * Why nothing can be routed to.
 *
 * A turn that found no candidate used to run on the built-in `local/echo-1`
 * placeholder, which parrots the last user message back — so the operator read
 * AtlasMind's own continuation prompt as its answer, with nothing saying that
 * every model was switched off. These tests pin the two halves of the fix: the
 * router reports the installation's availability, and the refusal says it.
 */
import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  ModelRouter,
  describeNoRoutableModel,
  type RoutingAvailability,
} from '../../src/core/modelRouter.ts';
import type { BudgetMode, ModelCapability, ModelInfo, ProviderConfig, SpeedMode } from '../../src/types.ts';

function model(id: string, overrides: Partial<ModelInfo> = {}): ModelInfo {
  return {
    id,
    provider: id.split('/')[0],
    name: id,
    contextWindow: 32_000,
    inputPricePer1k: 0.001,
    outputPricePer1k: 0.002,
    capabilities: ['chat', 'code', 'function_calling'],
    enabled: true,
    ...overrides,
  };
}

function provider(id: string, displayName: string, models: ModelInfo[], enabled = true): ProviderConfig {
  return {
    id,
    displayName,
    apiKeySettingKey: '',
    enabled,
    pricingModel: id === 'local' ? 'free' : 'pay-per-token',
    models,
  };
}

const EMPTY: RoutingAvailability = {
  providerCount: 0,
  switchedOff: [],
  unavailable: [],
  noUsableModels: [],
  noModelsListed: [],
  routableModels: 0,
  coolingDown: 0,
};

describe('ModelRouter.describeRoutingAvailability', () => {
  it('reproduces the field case: providers off, the rest with every model disabled', () => {
    const router = new ModelRouter();
    router.registerProvider(provider('acp', 'ACP Agents (subscription)', [model('acp/claude', { enabled: false })], false));
    router.registerProvider(provider('anthropic', 'Anthropic', [model('anthropic/claude', { enabled: false })], false));
    router.registerProvider(provider('google', 'Google', [model('google/gemini', { enabled: false })]));
    router.registerProvider(provider('local', 'Local', [
      model('local/lmstudio@@qwen3-4b', { enabled: false }),
      model('local/unsloth@@ornith-9b', { enabled: false }),
    ]));
    router.registerProvider(provider('groq', 'Groq', [model('groq/llama')]));
    router.setProviderHealth('groq', false);

    const availability = router.describeRoutingAvailability();

    expect(availability).toEqual({
      providerCount: 5,
      switchedOff: ['ACP Agents (subscription)', 'Anthropic'],
      unavailable: ['Groq'],
      noUsableModels: ['Google', 'Local'],
      noModelsListed: [],
      routableModels: 0,
      coolingDown: 0,
    });
    // And the router agrees there is nothing to pick.
    expect(router.selectBestModel({ budget: 'expensive', speed: 'considered' })).toBeUndefined();
  });

  it('does not count the echo placeholder, non-chat models, or retired models as routable', () => {
    const router = new ModelRouter();
    router.registerProvider(provider('local', 'Local', [
      model('local/echo-1', { capabilities: ['chat'] }),
      model('local/whisper', { capabilities: [] }),
      model('local/retired'),
    ]));
    router.recordModelRetirement('local/retired', 'Removed by the provider.');

    const availability = router.describeRoutingAvailability();

    expect(availability.routableModels).toBe(0);
    expect(availability.coolingDown).toBe(0);
    expect(availability.noUsableModels).toEqual(['Local']);
  });

  it('tells a provider listing only the echo placeholder apart from one with its models switched off', () => {
    const router = new ModelRouter();
    router.registerProvider(provider('local', 'Local', [model('local/echo-1', { capabilities: ['chat'] })]));
    router.registerProvider(provider('google', 'Google', [model('google/gemini', { enabled: false })]));

    const availability = router.describeRoutingAvailability();

    expect(availability.noModelsListed).toEqual(['Local']);
    expect(availability.noUsableModels).toEqual(['Google']);
  });

  it('counts a recently failed model as cooling down, not as a provider with nothing switched on', () => {
    const router = new ModelRouter();
    router.registerProvider(provider('openai', 'OpenAI', [model('openai/gpt')]));
    router.recordModelFailure('openai/gpt', 'HTTP 503');

    const availability = router.describeRoutingAvailability();

    expect(availability.routableModels).toBe(0);
    expect(availability.coolingDown).toBe(1);
    expect(availability.noUsableModels).toEqual([]);
  });

  it('a variant whose base model is switched off is not routable', () => {
    const router = new ModelRouter();
    router.registerProvider(provider('acp', 'ACP Agents (subscription)', [
      model('acp/claude', { enabled: false }),
      model('acp/claude@sonnet#high'),
    ]));

    expect(router.describeRoutingAvailability().routableModels).toBe(0);
  });

  // Cross-surface parity: the refusal must never say "nothing is available"
  // while the router could have picked something, nor the reverse. Every model
  // `selectBestModel` can return under any budget/speed is one this summary
  // counts as routable.
  it('never reports zero routable models while selection can still return one', () => {
    const budgets: BudgetMode[] = ['cheap', 'balanced', 'expensive', 'auto'];
    const speeds: SpeedMode[] = ['fast', 'balanced', 'considered', 'auto'];
    const capabilitySets: ModelCapability[][] = [['chat'], ['chat', 'code', 'function_calling'], [], ['code']];

    const modelArb = fc.record({
      enabled: fc.boolean(),
      capabilities: fc.constantFrom(...capabilitySets),
      price: fc.constantFrom(0, 0.0001, 0.003, 0.03),
      failure: fc.constantFrom('none', 'transient', 'retired'),
    });
    const providerArb = fc.record({
      enabled: fc.boolean(),
      healthy: fc.boolean(),
      models: fc.array(modelArb, { maxLength: 4 }),
    });

    fc.assert(fc.property(fc.array(providerArb, { maxLength: 4 }), specs => {
      const router = new ModelRouter();
      specs.forEach((spec, p) => {
        const id = `p${p}`;
        router.registerProvider(provider(id, `Provider ${p}`, spec.models.map((m, i) => model(`${id}/m${i}`, {
          enabled: m.enabled,
          capabilities: m.capabilities,
          inputPricePer1k: m.price,
          outputPricePer1k: m.price,
        })), spec.enabled));
        router.setProviderHealth(id, spec.healthy);
        spec.models.forEach((m, i) => {
          if (m.failure === 'transient') { router.recordModelFailure(`${id}/m${i}`, 'failed'); }
          if (m.failure === 'retired') { router.recordModelRetirement(`${id}/m${i}`, 'gone'); }
        });
      });

      const availability = router.describeRoutingAvailability();
      for (const budget of budgets) {
        for (const speed of speeds) {
          const picked = router.selectBestModel({ budget, speed });
          if (picked === undefined) {
            continue;
          }
          expect(availability.routableModels).toBeGreaterThan(0);
          const info = router.getModelInfo(picked);
          const owner = router.getProviderConfig(info!.provider);
          expect(info!.enabled && owner!.enabled && router.isProviderHealthy(owner!.id)).toBe(true);
          expect(availability.switchedOff).not.toContain(owner!.displayName);
          expect(availability.unavailable).not.toContain(owner!.displayName);
          expect(availability.noUsableModels).not.toContain(owner!.displayName);
          expect(availability.noModelsListed).not.toContain(owner!.displayName);
        }
      }
    }));
  });
});

describe('describeNoRoutableModel', () => {
  it('names what is switched off, what has nothing on, and what is unreachable', () => {
    const message = describeNoRoutableModel({
      providerCount: 24,
      switchedOff: ['ACP Agents (subscription)', 'Anthropic', 'OpenAI'],
      unavailable: ['Groq', 'Cohere'],
      noUsableModels: ['Google', 'DeepSeek', 'Local'],
      noModelsListed: [],
      routableModels: 0,
      coolingDown: 0,
    });

    expect(message).toBe(
      'No model is available to route this turn to, so nothing was sent. '
      + '3 of 24 providers are switched off (ACP Agents (subscription), Anthropic, OpenAI); '
      + 'Google, DeepSeek, Local are on but have every chat model switched off; '
      + '2 providers are not set up or not responding. '
      + 'Switch a provider or a model back on in the AtlasMind Models view, then ask again.',
    );
  });

  it('uses the singular for one provider and one cooling model', () => {
    const message = describeNoRoutableModel({
      ...EMPTY,
      providerCount: 2,
      noUsableModels: ['Local'],
      unavailable: ['Groq'],
      coolingDown: 1,
    });

    expect(message).toContain('Local is on but has every chat model switched off');
    expect(message).toContain('1 model is paused after a recent failure');
    expect(message).toContain('1 provider is not set up or not responding');
  });

  it('sends a fresh install to set a provider up, not to a toggle that does not exist', () => {
    const message = describeNoRoutableModel({
      ...EMPTY,
      providerCount: 24,
      noModelsListed: ['Local Model'],
      unavailable: Array.from({ length: 23 }, (_, i) => `P${i}`),
    });

    expect(message).toContain('Local Model is on but lists no chat models');
    expect(message).toContain('23 providers are not set up or not responding');
    expect(message).toContain('Set up a provider in AtlasMind\'s Model Providers panel');
    expect(message).not.toContain('back on');
  });

  it('caps a long list of names and counts the rest', () => {
    const names = Array.from({ length: 9 }, (_, i) => `P${i + 1}`);
    const message = describeNoRoutableModel({ ...EMPTY, providerCount: 9, switchedOff: names });

    expect(message).toContain('9 of 9 providers are switched off (P1, P2, P3, P4, P5, P6 and 3 more)');
    expect(message).not.toContain('P7');
  });

  it('blames the turn, not the installation, when models are available', () => {
    const message = describeNoRoutableModel({ ...EMPTY, providerCount: 3, routableModels: 4 });

    expect(message).toMatch(/^No enabled healthy models currently satisfy the routing requirements for this task/);
    expect(message).toContain('4 models are available');
    expect(message).not.toContain('switched off');
  });

  it('says so when no provider is registered at all', () => {
    expect(describeNoRoutableModel(EMPTY)).toBe('No model providers are registered, so nothing was sent.');
  });

  it('never mentions the echo placeholder', () => {
    fc.assert(fc.property(
      fc.record({
        providerCount: fc.nat({ max: 30 }),
        switchedOff: fc.array(fc.constantFrom('A', 'B', 'C'), { maxLength: 8 }),
        unavailable: fc.array(fc.constantFrom('D', 'E'), { maxLength: 8 }),
        noUsableModels: fc.array(fc.constantFrom('F', 'G'), { maxLength: 8 }),
        noModelsListed: fc.array(fc.constantFrom('H', 'I'), { maxLength: 8 }),
        routableModels: fc.nat({ max: 5 }),
        coolingDown: fc.nat({ max: 5 }),
      }),
      availability => {
        const message = describeNoRoutableModel(availability);
        expect(message).not.toMatch(/echo/i);
        expect(message).toMatch(/nothing was sent/);
      },
    ));
  });
});
