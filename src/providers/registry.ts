import type { CompletionRequest, CompletionResponse, ProviderAdapter } from './adapter.js';
import type { DiscoveredModel, ToolCall } from './adapter.js';
import { lookupCatalog } from './modelCatalog.js';
import { isConversationalModel } from './modelRole.js';
import { inferParametersBillions } from './modelMetadataInference.js';
import { coerceOpenAiContentText } from './openai-compatible.js';
import {
  isLocalEndpointRuntime,
  resolveEndpointRuntime,
  runtimeOrigin,
  type FetchLike,
  type LocalEndpointRuntime,
} from './localRuntimeClient.js';
import {
  createUnslothStudioClient,
  decideUnslothRouting,
  UNSLOTH_OWNED_BY,
  UNSLOTH_SERVER_TOOLS_OFF,
  type UnslothRoutingRuleId,
  type UnslothServingPolicy,
  type UnslothStudioClient,
} from './unslothStudio.js';
import type { SecretStore } from '../runtime/secrets.js';

/** A model a local endpoint lists that AtlasMind does not route to, and why. */
export interface HeldBackLocalModel {
  endpointId: string;
  endpointLabel: string;
  /** The runtime's own id, as listed. */
  modelId: string;
  rule: UnslothRoutingRuleId;
}

const LOCAL_OPENAI_DEFAULT_BASE_URL = 'http://127.0.0.1:11434/v1';
const LOCAL_MODEL_ID_DELIMITER = '@@';

/** The key every local endpoint shared before endpoints could hold their own. Still the fallback. */
export const LOCAL_SHARED_API_KEY_SECRET = 'atlasmind.provider.local.apiKey';

/**
 * Where one endpoint's own API key lives in SecretStorage.
 *
 * An endpoint id is already reduced to `[a-z0-9-]` by the normaliser; anything
 * else is refused here rather than cleaned, because a key name built from an
 * unexpected id could address a different secret.
 */
export function localEndpointApiKeySecret(endpointId: string): string | undefined {
  return /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/.test(endpointId)
    ? `atlasmind.provider.local.endpoint.${endpointId}.apiKey`
    : undefined;
}

/**
 * Sentinel prefix emitted by {@link LocalEchoAdapter} when it falls back to
 * echoing the prompt (no real local endpoint is configured, or the built-in
 * `echo-1` placeholder model was selected). It is NOT a real model completion,
 * so callers that route through the maintenance/recovery paths must detect this
 * prefix and treat the output as "no usable model" rather than surfacing the
 * echo — which would leak the internal prompt back to the user.
 */
export const LOCAL_ECHO_RESPONSE_PREFIX = 'Local adapter response:';

export interface LocalEndpointConfig {
  id: string;
  label: string;
  baseUrl: string;
  /**
   * The runtime this endpoint is, when somebody declared it. Absent means
   * inferred from the label and then the port (`resolveEndpointRuntime`).
   * Declaring it matters most for Unsloth Studio on a non-default port, which
   * nothing else could identify before its first model listing.
   */
  runtime?: LocalEndpointRuntime;
}

/**
 * The GPU admission gate, declared here rather than imported.
 *
 * Structural typing keeps the provider layer free of a dependency on
 * `localModelArbiter` — the `BuzzPresenceLock` idiom. An adapter constructed
 * without one behaves exactly as it did before the arbiter existed, which is
 * what the CLI and every existing test rely on.
 *
 * **This is the one place a local call can be gated.** Six unrelated code paths
 * reach a local model without passing through the Orchestrator's retry loop —
 * the bootstrapper's four unbounded parallel completions, the skill
 * auto-assigner's unbounded sweep, two background timers, the model comparison
 * panel, and the orchestrator's own one-shot helpers. A gate anywhere else
 * would miss most of them.
 */
export interface LocalAdmissionGate {
  acquire(request: {
    endpointId: string;
    baseUrl: string;
    modelKey: string;
    routedModelId: string;
    /** Conservative size hint inferred from the runtime model id. */
    parametersBillions?: number;
    signal?: AbortSignal;
  }): Promise<{ rule: string; release(): void }>;
}

export class ProviderRegistry {
  private readonly adapters = new Map<string, ProviderAdapter>();

  register(adapter: ProviderAdapter): void {
    this.adapters.set(adapter.providerId, adapter);
  }

  get(providerId: string): ProviderAdapter | undefined {
    return this.adapters.get(providerId);
  }

  list(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }
}

export class LocalEchoAdapter implements ProviderAdapter {
  readonly providerId = 'local';

  /**
   * Endpoints whose own model listing said they are Unsloth Studio
   * (`owned_by: "unsloth-studio"`), keyed by id and base URL.
   *
   * The safety net under declaration: an Unsloth endpoint on an unusual port
   * with an unhelpful label still identifies itself the first time its models
   * are listed — which is always before the router can pick one of them — and
   * from then on gets the server-side-tools guard like a declared one.
   */
  private readonly observedUnslothEndpoints = new Set<string>();

  /** What each endpoint's last listing held back, keyed like `observedUnslothEndpoints`. */
  private readonly heldBackModels = new Map<string, HeldBackLocalModel[]>();

  /** One Studio client per endpoint, so its confirmed identity is reused within its TTL. */
  private readonly unslothClients = new Map<string, UnslothStudioClient>();

  constructor(
    private readonly options?: {
      secrets?: SecretStore;
      getEndpoints?: () => unknown;
      getBaseUrl?: () => string | undefined;
      /** Absent means unarbitrated, exactly as before this existed. */
      arbiter?: LocalAdmissionGate;
    },
  ) {}

  async complete(request: CompletionRequest): Promise<CompletionResponse> {
    const configuredEndpoint = this.answeringEndpoint(request.model);
    if (configuredEndpoint) {
      return this.completeWithLocalEndpoint(configuredEndpoint, request);
    }

    const lastUserMessage = [...request.messages]
      .reverse()
      .find(message => message.role === 'user')?.content ?? '';

    const content = `${LOCAL_ECHO_RESPONSE_PREFIX} ${lastUserMessage}`;
    return {
      content,
      model: request.model,
      inputTokens: estimateTokens(request.messages.map(m => m.content).join('\n')),
      outputTokens: estimateTokens(content),
      finishReason: 'stop',
    };
  }

  /**
   * Whether `complete` would repeat the prompt back for this model rather than
   * ask a real one: the built-in `echo-1` placeholder, or any model when no
   * endpoint is configured.
   *
   * The Orchestrator asks before a chat turn, because an echo shown as an
   * answer is worse than a refusal: the operator reads AtlasMind's own
   * instructions back as if a model had said them. Derived from the same
   * resolution `complete` uses, so the question and the behaviour cannot drift.
   */
  echoesInsteadOfAnswering(modelId: string): boolean {
    return this.answeringEndpoint(modelId) === undefined;
  }

  private answeringEndpoint(modelId: string): LocalEndpointConfig | undefined {
    if (isBuiltinLocalEchoModel(modelId)) {
      return undefined;
    }
    const endpoints = this.resolveEndpoints();
    return resolveLocalEndpointForModel(modelId, endpoints) ?? endpoints[0];
  }

  async listModels(): Promise<string[]> {
    const endpoints = this.resolveEndpoints();
    if (endpoints.length > 0) {
      const perEndpointModels = await Promise.all(endpoints.map(async endpoint => {
        try {
          const ids = await this.listEndpointModels(endpoint);
          return ids.filter(modelId => isRoutableLocalModel(modelId));
        } catch {
          return [];
        }
      }));
      const combined = perEndpointModels.flat();
      return combined.length > 0 ? combined : ['local/echo-1'];
    }
    return ['local/echo-1'];
  }

  async discoverModels(): Promise<DiscoveredModel[]> {
    const endpoints = this.resolveEndpoints();
    if (endpoints.length === 0) {
      return [{
        id: 'local/echo-1',
        name: 'Local Echo',
        contextWindow: 8000,
        capabilities: ['chat'],
        inputPricePer1k: 0,
        outputPricePer1k: 0,
      }];
    }

    const discovered = await Promise.all(endpoints.map(async endpoint => {
      try {
        const ids = await this.listEndpointModels(endpoint);
        return ids
          .filter(id => isRoutableLocalModel(id))
          .map(id => {
            const rawModelId = decodeLocalEndpointModelId(id).rawModelId;
            const entry = lookupCatalog(this.providerId, ensureProviderPrefix(this.providerId, rawModelId));
            return {
              id,
              name: `${entry?.name ?? rawModelId} (${endpoint.label})`,
              contextWindow: entry?.contextWindow,
              capabilities: entry?.capabilities,
              inputPricePer1k: 0,
              outputPricePer1k: 0,
            } satisfies DiscoveredModel;
          });
      } catch {
        return [];
      }
    }));

    const combined = discovered.flat();
    return combined.length > 0 ? combined : [{
      id: 'local/echo-1',
      name: 'Local Echo',
      contextWindow: 8000,
      capabilities: ['chat'],
      inputPricePer1k: 0,
      outputPricePer1k: 0,
    }];
  }

  async healthCheck(): Promise<boolean> {
    const endpoints = this.resolveEndpoints();
    if (endpoints.length === 0) {
      return true;
    }

    const results = await Promise.all(endpoints.map(async endpoint => {
      try {
        const response = await fetch(`${endpoint.baseUrl}/models`, {
          method: 'GET',
          headers: await this.buildHeaders(endpoint),
        });
        return response.ok;
      } catch {
        return false;
      }
    }));

    return results.some(Boolean);
  }

  private async completeWithLocalEndpoint(endpoint: LocalEndpointConfig, request: CompletionRequest): Promise<CompletionResponse> {
    const rawModelId = decodeLocalEndpointModelId(request.model).rawModelId;
    const parametersBillions = inferParametersBillions(rawModelId);
    // The admission slot wraps the HTTP call and nothing else. Holding it across
    // anything wider would make deadlock possible; as a leaf operation it awaits
    // nothing that could itself need a slot.
    const admission = await this.options?.arbiter?.acquire({
      endpointId: endpoint.id,
      baseUrl: endpoint.baseUrl,
      modelKey: rawModelId,
      routedModelId: request.model,
      // The arbiter deliberately assumes a large 16 GiB model when it knows
      // nothing. Local ids conventionally carry their size (`qwen3-8b`), and
      // dropping that fact at this adapter boundary made an ordinary 8B model
      // look too large for a 24 GiB card even with no model resident.
      ...(parametersBillions !== undefined ? { parametersBillions } : {}),
      ...(request.signal ? { signal: request.signal } : {}),
    });
    try {
      return await this.sendLocalCompletion(endpoint, request);
    } finally {
      admission?.release();
    }
  }

  private async sendLocalCompletion(endpoint: LocalEndpointConfig, request: CompletionRequest): Promise<CompletionResponse> {
    const requestBody = buildPayload(request);
    if (this.isUnslothEndpoint(endpoint)) {
      // Studio can run Python, a shell and web search itself inside a
      // completion, and `unsloth studio run` defaults them on. Nothing it runs
      // that way passes AtlasMind's approval gate, sandbox or dry run, so every
      // request asks for them off. See UNSLOTH_TOOL_POLICY_CAVEAT for the one
      // case this cannot cover.
      Object.assign(requestBody, UNSLOTH_SERVER_TOOLS_OFF);
    }
    const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
      method: 'POST',
      signal: request.signal,
      headers: await this.buildHeaders(endpoint),
      body: JSON.stringify(requestBody),
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`Local endpoint request failed (${response.status}): ${body}`);
    }

    const payload = await response.json() as OpenAiChatResponse;
    const choice = payload.choices[0];
    const content = coerceOpenAiContentText(choice?.message?.content);
    const toolCalls: ToolCall[] = (choice?.message?.tool_calls ?? []).map(tc => ({
      id: tc.id,
      name: tc.function.name,
      arguments: parseArguments(tc.function.arguments),
      ...(tc.thought_signature ? { thoughtSignature: tc.thought_signature } : {}),
    }));

    return {
      content: content.trim(),
      model: encodeLocalEndpointModelId(endpoint.id, payload.model),
      inputTokens: payload.usage?.prompt_tokens ?? 0,
      outputTokens: payload.usage?.completion_tokens ?? 0,
      finishReason: mapFinishReason(choice?.finish_reason ?? null),
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    };
  }

  private async listEndpointModels(endpoint: LocalEndpointConfig): Promise<string[]> {
    const response = await fetch(`${endpoint.baseUrl}/models`, {
      method: 'GET',
      headers: await this.buildHeaders(endpoint),
    });

    if (!response.ok) {
      return [];
    }

    const payload = await response.json() as OpenAiModelListResponse;
    if (!Array.isArray(payload.data)) {
      return [];
    }

    const entries = payload.data.filter(item => typeof item === 'object' && item !== null);
    const key = observedEndpointKey(endpoint);
    if (entries.some(item => item.owned_by === UNSLOTH_OWNED_BY)) {
      this.observedUnslothEndpoints.add(key);
    }
    const unsloth = this.isUnslothEndpoint(endpoint);

    // Unsloth lists what it has on disk beside what is in memory, and whether
    // it will serve an unloaded one is its own setting ("Switch model by
    // request", off by default). Read once per listing, and only when it can
    // change the answer.
    const policy = unsloth && entries.some(item => item.loaded === false)
      ? await this.readUnslothServingPolicy(endpoint)
      : undefined;

    const ids: string[] = [];
    const heldBack: HeldBackLocalModel[] = [];
    for (const item of entries) {
      const id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id) { continue; }
      if (unsloth) {
        const decision = decideUnslothRouting({ loaded: item.loaded === false ? false : undefined }, policy);
        if (!decision.routable) {
          // Reported, never silently dropped: the advisor lists these as
          // installed, and a routed list that just leaves them out reads as a
          // bug. Non-chat models are not worth reporting — they are excluded
          // from routing for a different reason, loaded or not.
          if (isRoutableLocalModel(id)) {
            heldBack.push({ endpointId: endpoint.id, endpointLabel: endpoint.label, modelId: id, rule: decision.rule });
          }
          continue;
        }
      }
      ids.push(encodeLocalEndpointModelId(endpoint.id, id));
    }
    this.heldBackModels.set(key, heldBack);

    return ids;
  }

  /**
   * Models a local endpoint lists that AtlasMind will not route to, and the
   * rule that held each back — from the most recent listing of each endpoint
   * still configured. Empty when nothing was held back or nothing has been
   * listed yet.
   */
  describeHeldBackModels(): HeldBackLocalModel[] {
    const live = new Set(this.resolveEndpoints().map(observedEndpointKey));
    return [...this.heldBackModels.entries()]
      .filter(([key]) => live.has(key))
      .flatMap(([, models]) => models);
  }

  /**
   * Studio's "Switch model by request" setting, through the Studio client so
   * the key is sent only after `/api/liveness` names the server as Studio.
   * Unreadable is `undefined`, which the routing rule treats as off.
   */
  private async readUnslothServingPolicy(endpoint: LocalEndpointConfig): Promise<UnslothServingPolicy | undefined> {
    const origin = runtimeOrigin(endpoint.baseUrl);
    if (!origin) { return undefined; }
    const key = observedEndpointKey(endpoint);
    let client = this.unslothClients.get(key);
    if (!client) {
      client = createUnslothStudioClient(origin, {
        // Read the global each call, so the transport is whatever fetch is now.
        fetch: (input, init) => fetch(input, init) as unknown as ReturnType<FetchLike>,
        getApiKey: () => this.endpointApiKey(endpoint),
      });
      this.unslothClients.set(key, client);
    }
    const result = await client.servingPolicy();
    return result.ok ? result.value : undefined;
  }

  /** Declared, labelled, on Studio's port, or identified by its own listing. */
  private isUnslothEndpoint(endpoint: LocalEndpointConfig): boolean {
    return resolveEndpointRuntime(endpoint) === 'unsloth'
      || this.observedUnslothEndpoints.has(observedEndpointKey(endpoint));
  }

  /**
   * The endpoint's own key first, then the shared local key.
   *
   * The shared key used to be the only one, which meant a Studio key stored for
   * local use was sent to every local endpoint, Ollama and LM Studio included.
   * An endpoint's own key never leaves for another endpoint; the shared key
   * stays as the fallback so nothing configured before this changes behaviour.
   */
  private async buildHeaders(endpoint?: LocalEndpointConfig): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };

    const apiKey = await this.endpointApiKey(endpoint);
    if (apiKey) {
      headers['Authorization'] = `Bearer ${apiKey}`;
    }

    return headers;
  }

  private async endpointApiKey(endpoint?: LocalEndpointConfig): Promise<string | undefined> {
    const ownKeyName = endpoint ? localEndpointApiKeySecret(endpoint.id) : undefined;
    const ownKey = this.options?.secrets && ownKeyName
      ? await this.options.secrets.get(ownKeyName)
      : undefined;
    const apiKey = ownKey && ownKey.trim().length > 0
      ? ownKey
      : this.options?.secrets
        ? await this.options.secrets.get(LOCAL_SHARED_API_KEY_SECRET)
        : undefined;
    return apiKey && apiKey.trim().length > 0 ? apiKey.trim() : undefined;
  }

  private resolveBaseUrl(): string | undefined {
    return getConfiguredLocalBaseUrl(this.options?.getBaseUrl);
  }

  private resolveEndpoints(): LocalEndpointConfig[] {
    return getConfiguredLocalEndpoints({
      getEndpoints: this.options?.getEndpoints,
      getLegacyBaseUrl: this.options?.getBaseUrl,
    });
  }
}

interface OpenAiChatResponse {
  id: string;
  model: string;
  choices: Array<{
    finish_reason: 'stop' | 'length' | 'tool_calls' | 'content_filter' | null;
    message: {
      role: 'assistant';
      content: string | null;
      tool_calls?: Array<{
        id: string;
        type: 'function';
        function: { name: string; arguments: string };
        thought_signature?: string;
      }>;
    };
  }>;
  usage: {
    prompt_tokens: number;
    completion_tokens: number;
  };
}

interface OpenAiModelListResponse {
  /** `owned_by` and `loaded` are what Unsloth Studio adds; other runtimes may omit both. */
  data: Array<{ id: string; owned_by?: unknown; loaded?: unknown }>;
}

function observedEndpointKey(endpoint: LocalEndpointConfig): string {
  return `${endpoint.id}\u0000${endpoint.baseUrl}`;
}

function buildPayload(request: CompletionRequest): Record<string, unknown> {
  const messages = request.messages.map(message => {
    if (message.role === 'system') {
      return { role: 'system', content: message.content };
    }
    if (message.role === 'tool') {
      return { role: 'tool', content: message.content, tool_call_id: message.toolCallId };
    }
    if (message.role === 'assistant' && message.toolCalls?.length) {
      return {
        role: 'assistant',
        content: message.content || null,
        tool_calls: message.toolCalls.map(toolCall => ({
          id: toolCall.id,
          type: 'function',
          function: { name: toolCall.name, arguments: JSON.stringify(toolCall.arguments) },
          ...(toolCall.thoughtSignature ? { thought_signature: toolCall.thoughtSignature } : {}),
        })),
      };
    }
    if (message.role === 'user' && message.images?.length) {
      return {
        role: 'user',
        content: [
          { type: 'text', text: message.content },
          ...message.images.map(image => ({
            type: 'image_url',
            image_url: { url: `data:${image.mimeType};base64,${image.dataBase64}` },
          })),
        ],
      };
    }
    return { role: message.role, content: message.content };
  });

  const payload: Record<string, unknown> = {
    model: decodeLocalEndpointModelId(request.model).rawModelId,
    messages,
    max_tokens: request.maxTokens ?? 1024,
    temperature: request.temperature ?? 0.2,
  };

  if (request.stop?.length) {
    payload['stop'] = request.stop;
  }

  if (request.tools?.length) {
    payload['tools'] = request.tools.map(tool => ({
      type: 'function',
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.parameters,
      },
    }));
    payload['tool_choice'] = 'auto';
  }

  return payload;
}

function ensureProviderPrefix(providerId: string, modelId: string): string {
  const trimmed = modelId.trim();
  if (trimmed.startsWith(`${providerId}/`)) {
    return trimmed;
  }
  return `${providerId}/${trimmed}`;
}

function isBuiltinLocalEchoModel(modelId: string): boolean {
  return stripProviderPrefix(modelId).trim() === 'echo-1';
}

/**
 * Whether a model listed by a local endpoint belongs in the routable catalogue.
 *
 * `/v1/models` enumerates loaded weights, so the list routinely contains
 * embedding, reranking, transcription and safety-classifier models alongside the
 * chat ones. Excluding them here is the cheapest of the three gates — a model
 * that is never registered cannot be failed over to — and the only one that also
 * keeps them out of the model picker, where selecting one produced a provider
 * error rather than an explanation.
 */
function isRoutableLocalModel(modelId: string): boolean {
  return !isBuiltinLocalEchoModel(modelId) && isConversationalModel(modelId);
}

function stripProviderPrefix(modelId: string): string {
  const slash = modelId.indexOf('/');
  return slash >= 0 ? modelId.slice(slash + 1) : modelId;
}

function mapFinishReason(reason: string | null): CompletionResponse['finishReason'] {
  if (reason === 'tool_calls') { return 'tool_calls'; }
  if (reason === 'length') { return 'length'; }
  if (reason === 'error') { return 'error'; }
  return 'stop';
}

function parseArguments(args: string): Record<string, unknown> {
  try {
    return JSON.parse(args) as Record<string, unknown>;
  } catch {
    return {};
  }
}

export function getConfiguredLocalBaseUrl(getValue?: () => string | undefined): string | undefined {
  const raw = getValue?.() ?? process.env['ATLASMIND_LOCAL_OPENAI_BASE_URL'];
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return undefined;
  }
  return raw.trim().replace(/\/+$/, '');
}

export function getConfiguredLocalEndpoints(options?: {
  getEndpoints?: () => unknown;
  getLegacyBaseUrl?: () => string | undefined;
}): LocalEndpointConfig[] {
  const configured = options?.getEndpoints?.();
  const fromArray = normalizeConfiguredLocalEndpoints(configured);
  if (fromArray.length > 0) {
    return fromArray;
  }

  const legacyBaseUrl = getConfiguredLocalBaseUrl(options?.getLegacyBaseUrl);
  if (!legacyBaseUrl) {
    return [];
  }

  return [{
    id: buildLocalEndpointId(inferLocalEndpointLabel(legacyBaseUrl), 0, new Set()),
    label: inferLocalEndpointLabel(legacyBaseUrl),
    baseUrl: legacyBaseUrl,
  }];
}

export function inferLocalEndpointLabel(baseUrl: string): string {
  try {
    const parsed = new URL(baseUrl);
    if ((parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && parsed.port === '11434') {
      return 'Ollama';
    }
    if ((parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && parsed.port === '1234') {
      return 'LM Studio';
    }
    if ((parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost') && parsed.port === '8888') {
      return 'Unsloth Studio';
    }

    const host = parsed.hostname === '127.0.0.1' ? 'localhost' : parsed.hostname;
    return parsed.port ? `${host}:${parsed.port}` : host;
  } catch {
    return 'Local Endpoint';
  }
}

export function encodeLocalEndpointModelId(endpointId: string, modelId: string): string {
  const rawModelId = modelId.trim().replace(/^local\//, '');
  return ensureProviderPrefix('local', `${endpointId}${LOCAL_MODEL_ID_DELIMITER}${rawModelId}`);
}

export function decodeLocalEndpointModelId(modelId: string): { endpointId?: string; rawModelId: string } {
  const stripped = stripProviderPrefix(modelId).trim();
  const delimiterIndex = stripped.indexOf(LOCAL_MODEL_ID_DELIMITER);
  if (delimiterIndex < 0) {
    return { rawModelId: stripped };
  }

  return {
    endpointId: stripped.slice(0, delimiterIndex),
    rawModelId: stripped.slice(delimiterIndex + LOCAL_MODEL_ID_DELIMITER.length),
  };
}

export function describeLocalModel(modelId: string, endpoints: LocalEndpointConfig[]): string {
  const decoded = decodeLocalEndpointModelId(modelId);
  if (!decoded.endpointId) {
    return decoded.rawModelId;
  }

  const endpoint = endpoints.find(candidate => candidate.id === decoded.endpointId);
  return endpoint ? `${endpoint.label}: ${decoded.rawModelId}` : decoded.rawModelId;
}

export function getDefaultLocalBaseUrl(): string {
  return LOCAL_OPENAI_DEFAULT_BASE_URL;
}

function normalizeConfiguredLocalEndpoints(value: unknown): LocalEndpointConfig[] {
  if (!Array.isArray(value)) {
    return [];
  }

  const usedIds = new Set<string>();
  const normalized: LocalEndpointConfig[] = [];
  for (const [index, candidate] of value.entries()) {
    if (typeof candidate !== 'object' || candidate === null) {
      continue;
    }

    const record = candidate as Record<string, unknown>;
    const baseUrl = typeof record['baseUrl'] === 'string' ? record['baseUrl'].trim().replace(/\/+$/, '') : '';
    if (baseUrl.length === 0) {
      continue;
    }

    const label = typeof record['label'] === 'string' && record['label'].trim().length > 0
      ? record['label'].trim()
      : inferLocalEndpointLabel(baseUrl);

    let id = typeof record['id'] === 'string' ? sanitizeLocalEndpointId(record['id']) : '';
    if (!id) {
      id = buildLocalEndpointId(label, index, usedIds);
    } else if (usedIds.has(id)) {
      id = buildLocalEndpointId(label, index, usedIds);
    } else {
      usedIds.add(id);
    }

    // An unrecognised runtime is dropped, not coerced: the endpoint then falls
    // back to inference by label and port, which is what it had before
    // declaring anything — never to a runtime somebody did not name.
    const runtime = isLocalEndpointRuntime(record['runtime']) ? record['runtime'] : undefined;
    normalized.push({ id, label, baseUrl, ...(runtime ? { runtime } : {}) });
  }

  return normalized;
}

function buildLocalEndpointId(label: string, index: number, usedIds: Set<string>): string {
  const base = sanitizeLocalEndpointId(label) || `endpoint-${index + 1}`;
  let candidate = base;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function sanitizeLocalEndpointId(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

function resolveLocalEndpointForModel(modelId: string, endpoints: LocalEndpointConfig[]): LocalEndpointConfig | undefined {
  const decoded = decodeLocalEndpointModelId(modelId);
  if (decoded.endpointId) {
    return endpoints.find(endpoint => endpoint.id === decoded.endpointId);
  }

  return endpoints.length === 1 ? endpoints[0] : undefined;
}

function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}
