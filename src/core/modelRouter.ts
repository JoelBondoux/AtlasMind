import type { BudgetMode, ModelCapability, ModelInfo, ModelStruggleKind, ModelStruggleState, ProviderConfig, ReasoningLevel, RoutingConstraints, SpeedMode, SubscriptionQuota, TaskProfile } from '../types.js';
import { reasoningOutputMultiplier, resolveReasoningLevel, scoreReasoningFit } from './reasoningBudget.js';
import { isConversationalModel } from '../providers/modelRole.js';
import {
  BUDGET_TIER_CHEAP_THRESHOLD_USD,
  BUDGET_TIER_BALANCED_THRESHOLD_USD,
  CONTEXT_GATE_SMALL,
  CONTEXT_GATE_MEDIUM,
  CONTEXT_GATE_LARGE,
  CONTEXT_GATE_FAST,
  MODEL_FAILURE_TTL_MS,
  QUOTA_CONSERVATION_THRESHOLD,
  LOCAL_MODEL_DEFAULT_CONTEXT_WINDOW,
  PERFORMANCE_OUTCOME_WEIGHT,
} from '../constants.js';

// ── Scoring weight constants ──────────────────────────────────────
// These weights control the relative importance of each scoring axis.
// CHEAP_MODE_BUDGET_WEIGHT and FAST_MODE_SPEED_WEIGHT are intentionally
// large (14×) so that cheap/fast mode behaves as a near-hard constraint
// while still allowing capability tie-breaking.
// Calibration date: 2026-06-08 — revisit if routing quality drifts.

/** Weight for cheapness axis when budget=cheap. */
const CHEAP_MODE_BUDGET_WEIGHT = 14;
/** Weight for speed axis when speed=fast. */
const FAST_MODE_SPEED_WEIGHT = 14;
/** Weight for quality/reasoning proxy in non-cheap budget modes. */
const QUALITY_WEIGHT_NORMAL = 1;
/** Quality weight reduction in cheap mode (half, so cheapness still wins). */
const QUALITY_WEIGHT_CHEAP = 0.5;
/** Provider health bonus — unhealthy providers are effectively excluded. */
const PROVIDER_HEALTH_BONUS = 1.25;
/** Maximum preference bias magnitude applied from user feedback. */
const PREFERENCE_BIAS_MAX = 0.25;
/** Laplace smoothing denominator for dampened preference calculation. */
const PREFERENCE_BIAS_SMOOTH = 4;
/** Reward added per matched preferred capability. */
const TASK_FIT_CAPABILITY_SCORE = 0.6;
/** Maintenance-task bonus for local models with adequate context (≥ LOCAL_MODEL_DEFAULT_CONTEXT_WINDOW). */
const LOCAL_MAINTENANCE_LARGE_BONUS = 2.0;
/** Maintenance-task bonus for local models with small context. */
const LOCAL_MAINTENANCE_SMALL_BONUS = 0.5;
/** Maintenance-task bonus for free (non-local) providers. */
const FREE_MAINTENANCE_BONUS = 1.5;
/** Maintenance-task bonus for subscription providers. */
const SUBSCRIPTION_MAINTENANCE_BONUS = 0.5;
/**
 * General preference nudge for an active subscription provider with quota
 * remaining. Subscription capacity is already paid for ("essentially free"
 * until quota is exhausted), so it should be preferred over pay-per-token for
 * ordinary work — not only on maintenance tasks. Modest by design: it breaks
 * ties toward the subscription without overriding capability/quality needs, and
 * it vanishes once quota is depleted (the provider is then effectively
 * pay-per-token).
 */
const ACTIVE_SUBSCRIPTION_BONUS = 0.3;
/**
 * Stronger preference for capacity whose marginal token cost is already zero:
 * a real local/free model, or an active subscription with allowance remaining.
 *
 * This is deliberately conditional on task adequacy. A tiny local chat model
 * must not displace a capable paid reasoner for architecture or planning merely
 * because it is free, but an adequate local/subscription model should not lose
 * an ordinary turn to a fast pay-per-token model by a few tenths of a point.
 */
const ZERO_MARGINAL_COST_ADEQUACY_BONUS = 1.25;
/**
 * Preference for a local model already resident in VRAM.
 *
 * Sized to decide a near-tie and nothing more. Loading a model costs tens of
 * seconds and may evict another, which the cost model cannot see — but that is
 * a latency fact, not a quality one, so it sits well below the quality-bearing
 * bonuses (1.25) and just above the outcome-bias band (±0.3) that it should be
 * able to outweigh. The rejected alternative was 1.25, matching
 * `ZERO_MARGINAL_COST_ADEQUACY_BONUS`, which would have let residency override
 * a genuine reasoning-depth gap.
 */
const LOCAL_RESIDENT_MODEL_BONUS = 0.5;
/**
 * Providers that support prompt caching (a stable prompt prefix is billed at a
 * reduced cache-read rate on subsequent turns). A model is treated as
 * cache-capable if its `supportsPromptCaching` flag is set or its provider is
 * listed here.
 */
const CACHE_CAPABLE_PROVIDERS = new Set<string>([
  'anthropic', 'openai', 'azure', 'deepseek', 'google', 'copilot',
]);
/**
 * Conservative cache-read discount applied to input price when a model is
 * cache-capable but carries no explicit `cachedInputPricePer1k` and its provider
 * has no known factor. Real provider discounts range ~0.1×–0.5×; 0.25× stays on
 * the cautious side so caching never over-favours a model beyond its realistic
 * saving.
 */
const DEFAULT_CACHE_READ_FACTOR = 0.25;
/**
 * Known cache-read discounts per provider (cache-hit input price ÷ base input
 * price), used as the baseline when a model carries no explicit
 * `cachedInputPricePer1k`. These are stable, published list factors; a dynamic
 * `cachedInputPricePer1k` from discovery / pricing sync still overrides them, so
 * this is only a more-accurate bootstrap than the flat default.
 */
const PROVIDER_CACHE_READ_FACTOR: Record<string, number> = {
  anthropic: 0.1,
  openai: 0.5,
  azure: 0.5,
  copilot: 0.5,
  deepseek: 0.25,
  google: 0.25,
};
/** Upper bound on the projected cacheable-prefix fraction (never assume a 100% cache hit). */
const MAX_CACHEABLE_PREFIX_RATIO = 0.9;
/** Maintenance-task penalty for pay-per-token providers. */
const PAYPETOKEN_MAINTENANCE_PENALTY = -0.5;
/** Penalty applied to local models that lack reasoning depth on high-reasoning tasks. */
const LOCAL_HIGH_REASONING_PENALTY = -0.5;
/** Penalty applied to local models that lack reasoning depth on planning tasks. */
const LOCAL_PLANNING_PENALTY = -0.3;

type ModelPreferenceStats = {
  upVotes: number;
  downVotes: number;
};

/** Decayed execution-outcome state for a model (Direction 2: outcome-driven routing). */
type ModelOutcomeState = {
  /** Exponentially-weighted moving average of per-run execution quality in [0,1]. */
  ewma: number;
  /** Number of recorded outcomes (gates noisy single-sample bias). */
  samples: number;
};

/** Maximum magnitude of the outcome-driven routing bias (bounded so it cannot starve providers). */
const OUTCOME_BIAS_MAX = 0.3;
/** EWMA smoothing factor — higher reacts faster to recent outcomes, lower is steadier. */
const OUTCOME_EWMA_ALPHA = 0.3;
/** Quality level treated as neutral; outcomes above raise the bias, below lower it. */
const OUTCOME_NEUTRAL_BASELINE = 0.7;
/** Minimum recorded outcomes before the bias applies, to avoid reacting to a single run. */
const MIN_OUTCOME_SAMPLES = 2;
/** Composite key for a per-(model × reasoning-tier) outcome bucket. The bare modelId is the aggregate. */
function outcomeBucketKey(modelId: string, reasoningTier: TaskProfile['reasoning']): string {
  return `${modelId}::${reasoningTier}`;
}

// ── Struggle memory (persistent, task-signature-keyed model de-weighting) ──────
/** Upper bound on the decayed struggle penalty subtracted from a model's score. */
const STRUGGLE_PENALTY_MAX = 1.5;
/**
 * Decayed-penalty level at which a model's *price advantage* is neutralised for
 * the task signature it keeps failing: its budget/quality weights are scored one
 * tier more expensive, so a very cheap weak model stops dominating that task kind
 * on `cheapness × budgetWeight` alone (the recurring "drift to weak model" bug).
 */
const STRUGGLE_TIER_ESCAPE_THRESHOLD = 0.9;
/** Half-life of a struggle penalty (~2.5 days): persists across sessions but always decays. */
const STRUGGLE_HALF_LIFE_MS = 60 * 60 * 1000 * 60;
/** Below this decayed magnitude a penalty is treated as cleared. */
const STRUGGLE_MIN_ACTIVE = 0.03;
/** Severity-weighted increment per struggle kind (folded onto the decayed penalty). */
const STRUGGLE_INCREMENT: Record<ModelStruggleKind, number> = {
  'error-finish': 0.5,
  timeout: 0.5,
  'tool-call-as-text': 0.45,
  'user-correction': 0.4,
  empty: 0.3,
};

/**
 * Stable, low-cardinality signature for "the kind of task" a struggle applies to.
 * Uses only the fixed enum profile fields (no derived capability arrays), joined
 * by `|` — no profile literal contains `|`, so there is no collision with the
 * `::` model/signature separator used by {@link struggleKey}.
 */
function taskSignatureKey(profile?: TaskProfile): string {
  if (!profile) {
    return 'all';
  }
  return [profile.phase, profile.modality, profile.reasoning, profile.requiresTools ? 't' : 'f'].join('|');
}

/** Composite key for a per-(model × task-signature) struggle record. */
function struggleKey(modelId: string, profile?: TaskProfile): string {
  return `${modelId}::${taskSignatureKey(profile)}`;
}

/** Bumps a budget mode one tier more expensive (used by struggle tier-escape). */
function escalateBudgetTier(budget: BudgetMode): BudgetMode {
  if (budget === 'cheap') {
    return 'balanced';
  }
  if (budget === 'balanced' || budget === 'auto') {
    return 'expensive';
  }
  return budget;
}

type ModelFailureState = {
  providerId: string;
  message: string;
  failedAt: string;
  failureCount: number;
  /**
   * A provider-confirmed removal/deprecation is not a transient health failure.
   * It remains excluded for the lifetime of this router, including catalog
   * refreshes, so a stale provider listing cannot resurrect it.
   */
  retired: boolean;
};

/**
 * Model router – selects the best model given constraints, agent prefs,
 * and provider availability.
 */
export class ModelRouter {
  private providers = new Map<string, ProviderConfig>();
  private providerHealth = new Map<string, boolean>();
  /** Model id → an explicitly observed subscription quota. Never a guessed allowance. */
  private modelSubscriptionQuotas = new Map<string, SubscriptionQuota>();
  private modelPreferences = new Map<string, ModelPreferenceStats>();
  private executionOutcomes = new Map<string, ModelOutcomeState>();
  private struggleSignals = new Map<string, ModelStruggleState>();
  private modelFailures = new Map<string, ModelFailureState>();
  /** Local models currently in VRAM, pushed in by the GPU arbiter. */
  private residentLocalModels: ReadonlySet<string> = new Set();
  private feedbackWeight = 1;
  /** Providers paused automatically this session (e.g. billing failure). ProviderId → reason string. */
  private sessionAutoDisabledProviders = new Map<string, string>();

  registerProvider(config: ProviderConfig): void {
    this.providers.set(config.id, config);
  }

  /**
   * Update subscription quota for a provider.
   * Called after each request to decrement remaining units, or after
   * a quota refresh (e.g. billing period reset, user reconfiguration).
   */
  updateSubscriptionQuota(providerId: string, quota: SubscriptionQuota): void {
    const provider = this.providers.get(providerId);
    if (provider) {
      this.providers.set(providerId, { ...provider, subscriptionQuota: quota });
    }
  }

  /** Remove a provider-level quota when it is no longer an honest routing signal. */
  clearSubscriptionQuota(providerId: string): void {
    const provider = this.providers.get(providerId);
    if (!provider || provider.subscriptionQuota === undefined) {
      return;
    }
    const { subscriptionQuota: _removed, ...withoutQuota } = provider;
    this.providers.set(providerId, withoutQuota);
  }

  /** Get current subscription quota for a provider, if any. */
  getSubscriptionQuota(providerId: string): SubscriptionQuota | undefined {
    return this.providers.get(providerId)?.subscriptionQuota;
  }

  /**
   * A subscription quota scoped to one model rather than to its provider.
   *
   * A provider can expose an authoritative allowance per model while still
   * registering one provider id. That is the narrow case this map represents.
   *
   * ACP is deliberately not such a case: its protocol does not disclose an
   * account tier or remaining balance, so AtlasMind records an ACP plan name for
   * display only and never writes a guessed quota here. Provider-level quotas
   * remain available for sources such as Copilot that do publish one.
   */
  setModelSubscriptionQuota(modelId: string, quota: SubscriptionQuota): void {
    this.modelSubscriptionQuotas.set(modelId, quota);
  }

  /** The model-scoped quota only — never the provider's. Undefined when unset. */
  getModelSubscriptionQuota(modelId: string): SubscriptionQuota | undefined {
    return this.modelSubscriptionQuotas.get(modelId);
  }

  /** Forget a model-scoped quota, so the provider's applies again. */
  clearModelSubscriptionQuota(modelId: string): void {
    this.modelSubscriptionQuotas.delete(modelId);
  }

  /** Every model-scoped quota, for persistence. */
  listModelSubscriptionQuotas(): ReadonlyMap<string, SubscriptionQuota> {
    return this.modelSubscriptionQuotas;
  }

  /**
   * The quota that governs this model: its own if one is set, otherwise its
   * provider's. This is what every pricing, scoring and gating path must use —
   * reading `provider.subscriptionQuota` directly is what made a multi-plan
   * provider report one plan's numbers for all of them.
   */
  subscriptionQuotaForModel(modelId: string): SubscriptionQuota | undefined {
    const scoped = this.modelSubscriptionQuotas.get(modelId);
    if (scoped) {
      return scoped;
    }
    // A model variant may share a base model's observed allowance. ACP variants
    // currently have no tracked allowance, but the normalization still makes a
    // future authoritative per-model source behave consistently.
    const base = baseModelIdOf(modelId);
    if (base !== modelId) {
      const baseQuota = this.modelSubscriptionQuotas.get(base);
      if (baseQuota) {
        return baseQuota;
      }
    }
    const providerId = this.getModelInfo(modelId)?.provider;
    return providerId ? this.providers.get(providerId)?.subscriptionQuota : undefined;
  }

  /**
   * Spend `units` against whichever quota governs `modelId`, and say what is
   * left. Returns undefined when no quota is configured — an unmeasured plan is
   * not a depleted one.
   *
   * The scope decision lives here rather than at the call site so a turn can
   * never be *priced* against the model's plan and *deducted* from the
   * provider's, which is the shape the bug took when both were spelled out
   * separately.
   */
  consumeSubscriptionUnits(
    modelId: string,
    units: number,
  ): { scope: string; remainingRequests: number; totalRequests: number } | undefined {
    // Spend against the same key `subscriptionQuotaForModel` reads, variant
    // included — a turn priced against the base plan must be deducted from it.
    const scopeKey = this.modelSubscriptionQuotas.has(modelId) ? modelId : baseModelIdOf(modelId);
    const scoped = this.modelSubscriptionQuotas.get(scopeKey);
    if (scoped) {
      const remainingRequests = Math.max(0, scoped.remainingRequests - units);
      this.modelSubscriptionQuotas.set(scopeKey, { ...scoped, remainingRequests });
      return { scope: scopeKey, remainingRequests, totalRequests: scoped.totalRequests };
    }
    const providerId = this.getModelInfo(modelId)?.provider;
    const providerQuota = providerId ? this.providers.get(providerId)?.subscriptionQuota : undefined;
    if (!providerId || !providerQuota) {
      return undefined;
    }
    const remainingRequests = Math.max(0, providerQuota.remainingRequests - units);
    this.updateSubscriptionQuota(providerId, { ...providerQuota, remainingRequests });
    return { scope: providerId, remainingRequests, totalRequests: providerQuota.totalRequests };
  }

  setProviderHealth(providerId: string, healthy: boolean): void {
    this.providerHealth.set(providerId, healthy);
  }

  isProviderHealthy(providerId: string): boolean {
    return this.providerHealth.get(providerId) ?? true;
  }

  /**
   * Mark a provider as automatically paused for this session (e.g. billing failure).
   * Sets provider health to false so it is excluded from all future routing candidates.
   */
  autoDisableProvider(providerId: string, reason: string): void {
    this.setProviderHealth(providerId, false);
    this.sessionAutoDisabledProviders.set(providerId, reason);
  }

  /** Returns the set of providers paused automatically this session and their reasons. */
  getSessionAutoDisabledProviders(): ReadonlyMap<string, string> {
    return this.sessionAutoDisabledProviders;
  }

  /** Dismisses all auto-paused provider notifications (clears the badge). Providers remain disabled. */
  clearSessionAutoDisabledProviders(): void {
    this.sessionAutoDisabledProviders.clear();
  }

  /**
   * Re-enable a provider that was previously auto-disabled (e.g. after a
   * transient billing blip that the user has resolved, or when AtlasMind
   * detects an ambiguous rate-limit error that resolved itself).
   * Also clears transient per-model failure records for that provider. A
   * provider-confirmed removed/deprecated model remains retired for this session.
   */
  reEnableProvider(providerId: string): void {
    this.setProviderHealth(providerId, true);
    this.sessionAutoDisabledProviders.delete(providerId);
    this.clearProviderFailures(providerId);
  }

  listProviders(): ProviderConfig[] {
    return [...this.providers.values()];
  }

  getProviderConfig(providerId: string): ProviderConfig | undefined {
    return this.providers.get(providerId);
  }

  /**
   * Whether a model may be routed to *at all*.
   *
   * A variant is the same agent on the same plan, so switching the agent off
   * must switch off everything it routes as. `discoverModels` returns the base
   * row plus one entry per model x effort, each a separate `ModelInfo` with its
   * own `enabled` — and the Models tree toggles the base. So an operator could
   * turn an agent off, watch the tree report "model disabled", and have every
   * turn continue to route to `agent@model#effort`: a switch that could not be
   * operated correctly, only appear to be. It survived a window reload, because
   * nothing was stale — the flag was simply on a different id from the one being
   * selected, and three different composed ids appeared in one session.
   *
   * Enforced here rather than by cascading at toggle time, because variants
   * appear as the agent reports its `configOptions`: a cascade would miss every
   * one discovered after the switch was thrown, which is the case most likely to
   * matter and least likely to be noticed.
   *
   * Only ever *removes* permission. A base row that does not exist leaves the
   * variant judged on its own flag, so a provider whose ids carry no separator
   * is unaffected.
   */
  private isModelRoutable(model: ModelInfo): boolean {
    if (!model.enabled) {
      return false;
    }
    const baseId = baseModelIdOf(model.id);
    if (baseId === model.id) {
      return true;
    }
    const base = this.getModelInfo(baseId);
    return base === undefined || base.enabled;
  }

  getModelInfo(modelId: string): ModelInfo | undefined {
    for (const provider of this.providers.values()) {
      const model = provider.models.find(candidate => candidate.id === modelId);
      if (model) {
        return model;
      }
    }

    return undefined;
  }

  getModelFailure(modelId: string): ModelFailureState | undefined {
    const failure = this.modelFailures.get(modelId);
    return failure ? { ...failure } : undefined;
  }

  getProviderFailureCount(providerId: string): number {
    let count = 0;
    for (const [modelId, failure] of this.modelFailures.entries()) {
      if (failure.providerId === providerId || modelId.startsWith(`${providerId}/`)) {
        count += 1;
      }
    }
    return count;
  }

  recordModelFailure(modelId: string, message: string): void {
    const providerId = this.getModelInfo(modelId)?.provider ?? (modelId.includes('/') ? modelId.split('/')[0] : 'unknown');
    const existing = this.modelFailures.get(modelId);
    this.modelFailures.set(modelId, {
      providerId,
      message,
      failedAt: new Date().toISOString(),
      failureCount: (existing?.failureCount ?? 0) + 1,
      retired: existing?.retired ?? false,
    });
  }

  /** Permanently exclude a provider-confirmed removed/deprecated model for this session. */
  recordModelRetirement(modelId: string, message: string): void {
    const providerId = this.getModelInfo(modelId)?.provider ?? (modelId.includes('/') ? modelId.split('/')[0] : 'unknown');
    const existing = this.modelFailures.get(modelId);
    this.modelFailures.set(modelId, {
      providerId,
      message,
      failedAt: new Date().toISOString(),
      failureCount: (existing?.failureCount ?? 0) + 1,
      retired: true,
    });
  }

  isModelRetired(modelId: string): boolean {
    return this.modelFailures.get(modelId)?.retired === true;
  }

  clearModelFailure(modelId: string): void {
    this.modelFailures.delete(modelId);
  }

  clearProviderFailures(providerId: string, includeRetired = false): void {
    for (const [modelId, failure] of this.modelFailures.entries()) {
      if (
        (includeRetired || !failure.retired)
        && (failure.providerId === providerId || modelId.startsWith(`${providerId}/`))
      ) {
        this.modelFailures.delete(modelId);
      }
    }
  }

  setModelPreferences(preferences: Record<string, ModelPreferenceStats>): void {
    this.modelPreferences = new Map(
      Object.entries(preferences)
        .filter(([, stats]) => Number.isFinite(stats.upVotes) && Number.isFinite(stats.downVotes))
        .map(([modelId, stats]) => [
          modelId,
          {
            upVotes: Math.max(0, Math.floor(stats.upVotes)),
            downVotes: Math.max(0, Math.floor(stats.downVotes)),
          },
        ]),
    );
  }

  /**
   * Record a task outcome for a specific model so the preference bias can
   * reward consistently successful models and penalise consistently failing
   * ones.  Uses fractional vote increments (PERFORMANCE_OUTCOME_WEIGHT)
   * rather than whole votes so the signal builds gradually and a single
   * bad result doesn't disproportionately exclude a useful model.
   */
  recordModelOutcome(modelId: string, success: boolean): void {
    const existing = this.modelPreferences.get(modelId) ?? { upVotes: 0, downVotes: 0 };
    if (success) {
      this.modelPreferences.set(modelId, {
        ...existing,
        upVotes: existing.upVotes + PERFORMANCE_OUTCOME_WEIGHT,
      });
    } else {
      this.modelPreferences.set(modelId, {
        ...existing,
        downVotes: existing.downVotes + PERFORMANCE_OUTCOME_WEIGHT,
      });
    }
  }

  getModelPreference(modelId: string): ModelPreferenceStats | undefined {
    const stats = this.modelPreferences.get(modelId);
    return stats ? { ...stats } : undefined;
  }

  /**
   * Direction 2 — outcome-driven routing. Record a graded execution-quality
   * signal (0 = failed, 1 = clean verified success) for a model. Maintained as a
   * decayed EWMA, separate from the manual thumbs feedback channel, so routing
   * adapts to how models actually perform on this project's work without
   * disturbing user feedback. Bounded downstream so it can nudge — never starve.
   *
   * When a `reasoningTier` is supplied the outcome is tracked **both** against the
   * model's aggregate and against a per-tier bucket (`modelId::tier`), so a model
   * that excels at high-reasoning work but struggles with mechanical tasks is
   * biased per task context. The aggregate key is the bare `modelId`, which keeps
   * the persisted format backward-compatible.
   */
  recordExecutionOutcome(modelId: string, quality: number, reasoningTier?: TaskProfile['reasoning']): void {
    if (!Number.isFinite(quality)) {
      return;
    }
    const q = Math.max(0, Math.min(1, quality));
    this.updateOutcomeBucket(modelId, q);
    if (reasoningTier) {
      this.updateOutcomeBucket(outcomeBucketKey(modelId, reasoningTier), q);
    }
  }

  private updateOutcomeBucket(key: string, quality: number): void {
    const existing = this.executionOutcomes.get(key);
    if (!existing) {
      this.executionOutcomes.set(key, { ewma: quality, samples: 1 });
      return;
    }
    this.executionOutcomes.set(key, {
      ewma: (OUTCOME_EWMA_ALPHA * quality) + ((1 - OUTCOME_EWMA_ALPHA) * existing.ewma),
      samples: existing.samples + 1,
    });
  }

  /** Returns the model's aggregate outcome, or the per-tier bucket when `reasoningTier` is given. */
  getExecutionOutcome(modelId: string, reasoningTier?: TaskProfile['reasoning']): ModelOutcomeState | undefined {
    const key = reasoningTier ? outcomeBucketKey(modelId, reasoningTier) : modelId;
    const stats = this.executionOutcomes.get(key);
    return stats ? { ...stats } : undefined;
  }

  /** Snapshot all execution outcomes (for persistence across sessions). */
  getExecutionOutcomes(): Record<string, ModelOutcomeState> {
    return Object.fromEntries([...this.executionOutcomes.entries()].map(([id, s]) => [id, { ...s }]));
  }

  /** Restore persisted execution outcomes. */
  setExecutionOutcomes(outcomes: Record<string, ModelOutcomeState>): void {
    this.executionOutcomes = new Map(
      Object.entries(outcomes)
        .filter(([, s]) => Number.isFinite(s.ewma) && Number.isFinite(s.samples))
        .map(([id, s]) => [id, {
          ewma: Math.max(0, Math.min(1, s.ewma)),
          samples: Math.max(0, Math.floor(s.samples)),
        }]),
    );
  }

  // ── Struggle memory ──────────────────────────────────────────────────────
  /** Time-decays a stored penalty to "now" (half-life {@link STRUGGLE_HALF_LIFE_MS}). */
  private decayedPenalty(state: ModelStruggleState): number {
    const ageMs = Date.now() - new Date(state.lastUpdated).getTime();
    if (!Number.isFinite(ageMs) || ageMs <= 0) {
      return state.penalty;
    }
    return state.penalty * Math.pow(0.5, ageMs / STRUGGLE_HALF_LIFE_MS);
  }

  /**
   * Record that `modelId` struggled on the kind of task described by
   * `taskProfile`. The increment is folded onto the *decayed* current penalty
   * (so repeated struggles accumulate while old ones fade) and capped at
   * {@link STRUGGLE_PENALTY_MAX}. Keyed per task signature so a model is only
   * de-weighted for the task kind it actually fails.
   */
  recordModelStruggle(modelId: string, kind: ModelStruggleKind, taskProfile?: TaskProfile): void {
    const key = struggleKey(modelId, taskProfile);
    const existing = this.struggleSignals.get(key);
    const decayed = existing ? this.decayedPenalty(existing) : 0;
    const increment = STRUGGLE_INCREMENT[kind] ?? 0.3;
    this.struggleSignals.set(key, {
      penalty: Math.min(STRUGGLE_PENALTY_MAX, decayed + increment),
      lastUpdated: new Date().toISOString(),
      hits: (existing?.hits ?? 0) + 1,
      lastKind: kind,
    });
  }

  /**
   * Partial recovery after a clean turn: halve the decayed penalty for this
   * (model, task-signature) rather than clearing it, so a single good turn does
   * not erase a sustained struggle. Drops the record once it decays below
   * {@link STRUGGLE_MIN_ACTIVE}.
   */
  recoverModelStruggle(modelId: string, taskProfile?: TaskProfile): void {
    const key = struggleKey(modelId, taskProfile);
    const existing = this.struggleSignals.get(key);
    if (!existing) {
      return;
    }
    const halved = this.decayedPenalty(existing) * 0.5;
    if (halved < STRUGGLE_MIN_ACTIVE) {
      this.struggleSignals.delete(key);
      return;
    }
    this.struggleSignals.set(key, { ...existing, penalty: halved, lastUpdated: new Date().toISOString() });
  }

  /**
   * Bounded de-weight for a model on a task signature, scaled by `feedbackWeight`
   * (the same learned-routing control as outcome bias) and clamped to
   * `[0, STRUGGLE_PENALTY_MAX]`. Subtracted from the model's score — it never
   * removes the model from candidacy.
   */
  private scoreStrugglePenalty(modelId: string, taskProfile?: TaskProfile): number {
    if (this.feedbackWeight <= 0) {
      return 0;
    }
    const state = this.struggleSignals.get(struggleKey(modelId, taskProfile));
    if (!state) {
      return 0;
    }
    const penalty = this.decayedPenalty(state) * this.feedbackWeight;
    return Math.max(0, Math.min(STRUGGLE_PENALTY_MAX, penalty));
  }

  /**
   * Whether a model's struggle on this task signature has crossed the tier-escape
   * threshold. Uses the same `feedbackWeight`-scaled magnitude as
   * {@link scoreStrugglePenalty} so the escape and the score penalty stay consistent.
   */
  private struggleEscapesBudgetTier(modelId: string, taskProfile?: TaskProfile): boolean {
    if (this.feedbackWeight <= 0) {
      return false;
    }
    const state = this.struggleSignals.get(struggleKey(modelId, taskProfile));
    return !!state && (this.decayedPenalty(state) * this.feedbackWeight) >= STRUGGLE_TIER_ESCAPE_THRESHOLD;
  }

  /** Snapshot all struggle signals (for persistence across sessions). */
  getStruggleSignals(): Record<string, ModelStruggleState> {
    return Object.fromEntries([...this.struggleSignals.entries()].map(([key, s]) => [key, { ...s }]));
  }

  /** Restore persisted struggle signals, dropping malformed or fully-decayed entries. */
  setStruggleSignals(signals: Record<string, ModelStruggleState>): void {
    const validKinds = new Set<ModelStruggleKind>(Object.keys(STRUGGLE_INCREMENT) as ModelStruggleKind[]);
    this.struggleSignals = new Map(
      Object.entries(signals ?? {})
        .filter(([, s]) =>
          s && typeof s.lastUpdated === 'string'
          && Number.isFinite(s.penalty) && s.penalty > 0
          && Number.isFinite(s.hits)
          && validKinds.has(s.lastKind))
        .map(([key, s]) => [key, {
          penalty: Math.min(STRUGGLE_PENALTY_MAX, Math.max(0, s.penalty)),
          lastUpdated: s.lastUpdated,
          hits: Math.max(1, Math.floor(s.hits)),
          lastKind: s.lastKind,
        }] as [string, ModelStruggleState])
        .filter(([, s]) => this.decayedPenalty(s) >= STRUGGLE_MIN_ACTIVE),
    );
  }

  /**
   * Currently-active (decayed) struggle de-weights, for diagnostics and the
   * Model Comparison UI hint. One entry per (model, task-signature) above
   * {@link STRUGGLE_MIN_ACTIVE}, highest penalty first.
   */
  getStruggleSummary(): Array<{ modelId: string; signature: string; penalty: number; hits: number; lastKind: ModelStruggleKind }> {
    const rows: Array<{ modelId: string; signature: string; penalty: number; hits: number; lastKind: ModelStruggleKind }> = [];
    for (const [key, state] of this.struggleSignals.entries()) {
      const penalty = this.decayedPenalty(state);
      if (penalty < STRUGGLE_MIN_ACTIVE) {
        continue;
      }
      const sep = key.lastIndexOf('::');
      const modelId = sep >= 0 ? key.slice(0, sep) : key;
      const signature = sep >= 0 ? key.slice(sep + 2) : 'all';
      rows.push({ modelId, signature, penalty, hits: state.hits, lastKind: state.lastKind });
    }
    return rows.sort((a, b) => b.penalty - a.penalty);
  }

  setFeedbackWeight(weight: number): void {
    if (!Number.isFinite(weight)) {
      return;
    }
    this.feedbackWeight = Math.max(0, Math.min(2, weight));
  }

  getFeedbackWeight(): number {
    return this.feedbackWeight;
  }

  /**
   * Select the best model for the given constraints and optional model whitelist.
   * Returns a model ID string.
   */
  selectModel(
    constraints: RoutingConstraints,
    allowedModels?: string[],
    taskProfile?: TaskProfile,
  ): string {
    return this.selectBestModel(constraints, allowedModels, taskProfile) ?? 'local/echo-1';
  }

  selectBestModel(
    constraints: RoutingConstraints,
    allowedModels?: string[],
    taskProfile?: TaskProfile,
  ): string | undefined {
    // Role-based routing pin (Direction 3): honour an explicit preferredModel when
    // it is genuinely usable, bypassing budget/speed gates since it is deliberate.
    if (constraints.preferredModel) {
      const pinned = this.resolvePinnedModel(constraints, allowedModels, taskProfile);
      if (pinned) {
        return pinned;
      }
    }

    const candidates = this.getCandidateModels(constraints, allowedModels, taskProfile);
    if (candidates.length === 0) {
      return undefined;
    }

    let effective = constraints;
    let sorted = this.rankCandidates(candidates, effective, taskProfile);

    // Struggle tier-escape: when the top pick is a model that has *repeatedly*
    // failed THIS task signature, its price advantage (cheapness × up-to-14) is
    // the reason it keeps being chosen. Re-open candidacy one budget tier higher
    // and re-rank so a more capable (pricier) model can take over the task kind it
    // fails — landing at the *minimal* tier that escapes the struggler. Bounded to
    // two bumps (cheap → balanced → expensive). A model that is the only candidate
    // is never starved out.
    let bumps = 0;
    while (bumps < 2 && this.struggleEscapesBudgetTier(sorted[0].model.id, taskProfile)) {
      const escalated = escalateBudgetTier(effective.budget);
      if (escalated === effective.budget) {
        break;
      }
      const widened = this.getCandidateModels({ ...effective, budget: escalated }, allowedModels, taskProfile);
      if (widened.length === 0) {
        break;
      }
      effective = { ...effective, budget: escalated };
      sorted = this.rankCandidates(widened, effective, taskProfile);
      bumps += 1;
    }

    return sorted[0].model.id;
  }

  /** Score and rank candidate models for the given constraints, highest first. */
  private rankCandidates(
    candidates: ModelInfo[],
    constraints: RoutingConstraints,
    taskProfile?: TaskProfile,
  ): Array<{ model: ModelInfo; score: number }> {
    return candidates
      .map(model => ({ model, score: this.scoreModel(model, constraints, taskProfile) }))
      .sort((a, b) => b.score - a.score);
  }

  listCandidateModelIds(
    constraints: RoutingConstraints,
    allowedModels?: string[],
    taskProfile?: TaskProfile,
  ): string[] {
    return this.getCandidateModels(constraints, allowedModels, taskProfile).map(model => model.id);
  }

  /**
   * Why nothing can be routed to, in terms an operator can act on.
   *
   * Walks the availability checks `getCandidateModels` applies — provider
   * switched on, provider healthy, model routable, a chat model, not past its
   * deprecation date, not cooling down after a failure — and none of the
   * per-turn gates (budget, speed, capabilities, pins). Those describe one task;
   * these describe the installation, and keeping them apart is what lets a
   * refusal say "every model is switched off" rather than blame a requirement
   * nobody set. The built-in echo placeholder is never counted: it is what the
   * router substitutes when there is nothing, not something to route to.
   */
  describeRoutingAvailability(): RoutingAvailability {
    const switchedOff: string[] = [];
    const unavailable: string[] = [];
    const noUsableModels: string[] = [];
    const noModelsListed: string[] = [];
    let routableModels = 0;
    let coolingDown = 0;
    const now = Date.now();

    for (const provider of this.providers.values()) {
      if (!provider.enabled) {
        switchedOff.push(provider.displayName);
        continue;
      }
      if (!this.isProviderHealthy(provider.id)) {
        unavailable.push(provider.displayName);
        continue;
      }
      let usable = 0;
      let listed = 0;
      for (const model of provider.models) {
        if (isBuiltinLocalEchoModel(model) || !isRoutableChatModel(model)) {
          continue;
        }
        listed += 1;
        if (!this.isModelRoutable(model)) {
          continue;
        }
        if (model.deprecatedAt && new Date(model.deprecatedAt) <= new Date(now)) {
          continue;
        }
        const failure = this.modelFailures.get(model.id);
        if (failure && (failure.retired || now - new Date(failure.failedAt).getTime() < MODEL_FAILURE_TTL_MS)) {
          if (!failure.retired) {
            coolingDown += 1;
            usable += 1;
          }
          continue;
        }
        usable += 1;
        routableModels += 1;
      }
      if (listed === 0) {
        noModelsListed.push(provider.displayName);
      } else if (usable === 0) {
        noUsableModels.push(provider.displayName);
      }
    }

    return {
      providerCount: this.providers.size,
      switchedOff,
      unavailable,
      noUsableModels,
      noModelsListed,
      routableModels,
      coolingDown,
    };
  }

  /**
   * Select models for N parallel slots.
   *
   * Fills subscription/free slots first, then overflows to the best
   * pay-per-token candidates.  Returns an array of model IDs with
   * length equal to `slots`.
   */
  selectModelsForParallel(
    slots: number,
    constraints: RoutingConstraints,
    allowedModels?: string[],
    taskProfile?: TaskProfile,
  ): string[] {
    if (slots <= 0) {
      return [];
    }
    if (slots === 1) {
      return [this.selectModel(constraints, allowedModels, taskProfile)];
    }

    // Get all candidates and score them *without* parallel penalty.
    const baseCandidates = this.getCandidateModels(constraints, allowedModels, taskProfile);
    if (baseCandidates.length === 0) {
      return Array.from({ length: slots }, () => 'local/echo-1');
    }

    const scored = baseCandidates
      .map(model => {
        const provider = this.providers.get(model.provider);
        const pricing = provider?.pricingModel ?? 'pay-per-token';
        // Exhausted subscription → treat as pay-per-token for slot allocation.
        const quota = this.subscriptionQuotaForModel(model.id);
        const effectivePricing = (pricing === 'subscription' &&
          quota &&
          quota.remainingRequests <= 0)
          ? 'pay-per-token' as const
          : pricing;
        return {
          model,
          score: this.scoreModel(model, { ...constraints, parallelSlots: 1 }, taskProfile),
          pricing: effectivePricing,
        };
      })
      .sort((a, b) => b.score - a.score);

    const result: string[] = [];

    // Fill first slot with the best subscription/free model (if available and has quota).
    const subscriptionModels = scored.filter(c => c.pricing === 'subscription' || c.pricing === 'free');
    const payPerToken = scored.filter(c => c.pricing === 'pay-per-token');

    if (subscriptionModels.length > 0) {
      result.push(subscriptionModels[0].model.id);
    }

    // Remaining slots: best available pay-per-token, or cycle subscription if no API available.
    const overflow = payPerToken.length > 0 ? payPerToken : scored;
    while (result.length < slots) {
      const pick = overflow[result.length % overflow.length] ?? scored[0];
      result.push(pick.model.id);
    }

    return result;
  }

  /**
   * Resolves an explicit `preferredModel` pin to a usable model id, or undefined
   * when the pin is not genuinely available. Applies the same availability checks
   * as candidate selection (provider/model enabled + healthy, not deprecated, not
   * recently failed, within any allow-list, satisfies required capabilities) but
   * deliberately bypasses the budget and speed gates — a role pin is an explicit
   * choice that should hold even for an out-of-budget-tier model.
   */
  private resolvePinnedModel(
    constraints: RoutingConstraints,
    allowedModels?: string[],
    taskProfile?: TaskProfile,
  ): string | undefined {
    const modelId = constraints.preferredModel;
    if (!modelId) {
      return undefined;
    }
    if (allowedModels && allowedModels.length > 0 && !allowedModels.includes(modelId)) {
      return undefined;
    }
    const info = this.getModelInfo(modelId);
    if (!info || !this.isModelRoutable(info)) {
      return undefined;
    }
    if (!isRoutableChatModel(info)) {
      return undefined;
    }
    const provider = this.providers.get(info.provider);
    if (!provider || !provider.enabled || !this.isProviderHealthy(info.provider)) {
      return undefined;
    }
    if (info.deprecatedAt && new Date(info.deprecatedAt) <= new Date()) {
      return undefined;
    }
    const failure = this.modelFailures.get(modelId);
    if (failure) {
      if (failure.retired || Date.now() - new Date(failure.failedAt).getTime() < MODEL_FAILURE_TTL_MS) {
        return undefined;
      }
      this.modelFailures.delete(modelId);
    }
    const requiredCapabilities = [
      ...(constraints.requiredCapabilities ?? []),
      ...(taskProfile?.requiredCapabilities ?? []),
    ];
    if (requiredCapabilities.some(capability => !modelSatisfiesRequiredCapability(info, capability, constraints))) {
      return undefined;
    }
    return info.id;
  }

  private getCandidateModels(
    constraints: RoutingConstraints,
    allowedModels?: string[],
    taskProfile?: TaskProfile,
  ): ModelInfo[] {
    const whitelist = allowedModels && allowedModels.length > 0
      ? new Set(allowedModels)
      : undefined;
    const requiredCapabilities = new Set<ModelCapability>([
      ...(constraints.requiredCapabilities ?? []),
      ...(taskProfile?.requiredCapabilities ?? []),
    ]);

    const allCandidates: ModelInfo[] = [];
    for (const provider of this.providers.values()) {
      if (!provider.enabled) {
        continue;
      }
      if (!this.isProviderHealthy(provider.id)) {
        continue;
      }
      if (constraints.preferredProvider && provider.id !== constraints.preferredProvider) {
        continue;
      }

      for (const model of provider.models) {
        if (!this.isModelRoutable(model)) {
          continue;
        }
        if (!isRoutableChatModel(model)) {
          continue;
        }
        // Skip models past their deprecation date.
        if (model.deprecatedAt && new Date(model.deprecatedAt) <= new Date()) {
          continue;
        }
        // Skip models with recent failures; clear stale failures automatically.
        const failure = this.modelFailures.get(model.id);
        if (failure) {
          if (failure.retired || Date.now() - new Date(failure.failedAt).getTime() < MODEL_FAILURE_TTL_MS) {
            continue;
          }
          this.modelFailures.delete(model.id);
        }
        if (whitelist && !whitelist.has(model.id)) {
          continue;
        }
        if ([...requiredCapabilities].some(capability => !modelSatisfiesRequiredCapability(model, capability, constraints))) {
          continue;
        }
        if (!this.matchesBudgetGate(model, constraints.budget, taskProfile)) {
          continue;
        }
        if (!this.matchesSpeedGate(model, constraints.speed, taskProfile)) {
          continue;
        }
        allCandidates.push(model);
      }
    }

    const hasRealCandidate = allCandidates.some(model => !isBuiltinLocalEchoModel(model));
    const candidates = hasRealCandidate
      ? allCandidates.filter(model => !isBuiltinLocalEchoModel(model))
      : allCandidates;

    return preferNativeToolCandidates(candidates, [...requiredCapabilities], constraints);
  }

  private scoreModel(model: ModelInfo, constraints: RoutingConstraints, taskProfile?: TaskProfile): number {
    const provider = this.providers.get(model.provider);
    const parallelSlots = constraints.parallelSlots ?? 1;

    // The reasoning axis acts only when the caller set it; absent leaves every
    // score exactly as it was before the axis existed.
    const reasoningLevel = constraints.reasoning ? resolveReasoningLevel(constraints.reasoning, taskProfile).level : undefined;
    const effectiveCost = this.effectiveCostPer1k(model, provider, parallelSlots, constraints.cacheablePrefixRatio, reasoningLevel);
    const cheapness = this.scoreCheapness(effectiveCost);

    const speedProxy = scoreSpeedTier(this.classifySpeedTier(model));
    const depth = getReasoningDepth(model);
    const qualityProxy = depth >= 3 ? 1.5 : depth === 2 ? 1.35 : depth === 1 ? 1.1 : model.capabilities.includes('code') ? 1.1 : 1;
    const taskFit = this.scoreTaskFit(model, taskProfile);

    const budgetWeight = this.weightForBudget(constraints.budget);
    const speedWeight = this.weightForSpeed(constraints.speed);
    const qualityWeight = constraints.budget === 'cheap' ? QUALITY_WEIGHT_CHEAP : QUALITY_WEIGHT_NORMAL;
    const healthWeight = this.isProviderHealthy(model.provider) ? PROVIDER_HEALTH_BONUS : 0;
    const preferenceBias = this.scorePreferenceBias(model.id);

    const localBonus = this.scoreLocalPreference(model, taskProfile);
    const residencyBonus = this.scoreResidencyAffinity(model, taskProfile);
    const subscriptionBonus = this.scoreActiveSubscriptionPreference(model);
    const zeroMarginalCostBonus = this.scoreZeroMarginalCostAdequacy(model, taskProfile);
    const outcomeBias = this.scoreOutcomeBias(model.id, taskProfile);
    const strugglePenalty = this.scoreStrugglePenalty(model.id, taskProfile);
    const reasoningFit = scoreReasoningFit(model, reasoningLevel);

    return (cheapness * budgetWeight) + (speedProxy * speedWeight) + (qualityProxy * qualityWeight) + taskFit + healthWeight + preferenceBias + localBonus + residencyBonus + subscriptionBonus + zeroMarginalCostBonus + outcomeBias + reasoningFit - strugglePenalty;
  }

  /**
   * Direction 2 — bounded routing nudge from a model's decayed execution-outcome
   * EWMA. Returns 0 until enough samples exist (cold start) or when learned-routing
   * weight is disabled. Scaled by `feedbackWeight` (the same `feedbackRoutingWeight`
   * control as manual feedback) and clamped to ±`OUTCOME_BIAS_MAX` so a struggling
   * model is nudged down without being excluded.
   */
  private scoreOutcomeBias(modelId: string, taskProfile?: TaskProfile): number {
    if (this.feedbackWeight <= 0) {
      return 0;
    }
    // Prefer the per-tier bucket matching this task's reasoning level when it has
    // enough samples; otherwise fall back to the model's aggregate record.
    const tier = taskProfile?.reasoning;
    const tierStats = tier ? this.executionOutcomes.get(outcomeBucketKey(modelId, tier)) : undefined;
    const stats = (tierStats && tierStats.samples >= MIN_OUTCOME_SAMPLES)
      ? tierStats
      : this.executionOutcomes.get(modelId);
    if (!stats || stats.samples < MIN_OUTCOME_SAMPLES) {
      return 0;
    }
    const raw = (stats.ewma - OUTCOME_NEUTRAL_BASELINE) * this.feedbackWeight;
    return Math.max(-OUTCOME_BIAS_MAX, Math.min(OUTCOME_BIAS_MAX, raw));
  }

  /**
   * General nudge for an active subscription provider whose quota is not
   * exhausted. Complements the maintenance-only `SUBSCRIPTION_MAINTENANCE_BONUS`
   * so a paid-for subscription is preferred over pay-per-token on ordinary work
   * too. Quota-aware: returns 0 once the subscription is depleted, since the
   * router then treats it as pay-per-token.
   */
  private scoreActiveSubscriptionPreference(model: ModelInfo): number {
    const provider = this.providers.get(model.provider);
    if (provider?.pricingModel !== 'subscription') {
      return 0;
    }
    const quota = this.subscriptionQuotaForModel(model.id);
    const hasQuota = !quota || quota.remainingRequests > 0;
    return hasQuota ? ACTIVE_SUBSCRIPTION_BONUS : 0;
  }

  /**
   * Prefer already-paid-for capacity when it is capable enough for this task.
   * Required capabilities have already been enforced by `getCandidateModels`;
   * this additional reasoning floor prevents "free" from becoming a quality
   * override on broad review, planning, and synthesis work.
   */
  /**
   * Replace the set of local models currently loaded in VRAM.
   *
   * Pushed in by the GPU arbiter rather than read, so the router stays
   * synchronous and does no I/O — the same shape as `executionOutcomes` and
   * `struggleSignals`. Ids are the routed form (`local/<endpoint>@@<model>`) so
   * they compare directly against `ModelInfo.id`.
   */
  setResidentLocalModels(modelIds: ReadonlySet<string>): void {
    this.residentLocalModels = new Set(modelIds);
  }

  /**
   * A small preference for a local model whose weights are already in VRAM.
   *
   * Loading a 14B model costs tens of seconds and, on a full card, evicts
   * whatever was there — so when two candidates both suit the task, the resident
   * one is meaningfully cheaper for reasons the cost model cannot see.
   *
   * **Residency is a latency property, not a quality one**, so the bonus is
   * deliberately smaller than every signal that carries quality:
   * `PROVIDER_HEALTH_BONUS` and `ZERO_MARGINAL_COST_ADEQUACY_BONUS` are both
   * 1.25 and `LOCAL_MAINTENANCE_LARGE_BONUS` is 2.0, while the local preference
   * tiers this *should* be able to break sit at 0.15-0.4. At 0.5 it decides a
   * near-tie and nothing else — it cannot outrank a reasoning-depth gap, and a
   * sustained struggle penalty still wins.
   *
   * The depth floor mirrors `scoreZeroMarginalCostAdequacy` exactly: residency
   * never buys a shallow model a deep task. Hard capability requirements are
   * already enforced upstream in `getCandidateModels`, so only depth needs
   * restating here.
   */
  private scoreResidencyAffinity(model: ModelInfo, taskProfile?: TaskProfile): number {
    if (model.provider !== 'local' || isBuiltinLocalEchoModel(model)) {
      return 0;
    }
    if (!this.residentLocalModels.has(model.id)) {
      return 0;
    }
    const needsReasoningDepth = taskProfile?.reasoning === 'high'
      || taskProfile?.phase === 'planning'
      || taskProfile?.phase === 'synthesis';
    if (needsReasoningDepth && getReasoningDepth(model) < 2) {
      return 0;
    }
    return LOCAL_RESIDENT_MODEL_BONUS;
  }

  private scoreZeroMarginalCostAdequacy(model: ModelInfo, taskProfile?: TaskProfile): number {
    const provider = this.providers.get(model.provider);
    const pricing = provider?.pricingModel ?? 'pay-per-token';
    const isRealFreeModel = pricing === 'free' && !isBuiltinLocalEchoModel(model);
    const quota = pricing === 'subscription' ? this.subscriptionQuotaForModel(model.id) : undefined;
    const isActiveSubscription = pricing === 'subscription' && (!quota || quota.remainingRequests > 0);

    if (!isRealFreeModel && !isActiveSubscription) {
      return 0;
    }

    const needsReasoningDepth = taskProfile?.reasoning === 'high'
      || taskProfile?.phase === 'planning'
      || taskProfile?.phase === 'synthesis';
    if (needsReasoningDepth && getReasoningDepth(model) < 2) {
      return 0;
    }

    return ZERO_MARGINAL_COST_ADEQUACY_BONUS;
  }

  private scoreLocalPreference(model: ModelInfo, taskProfile?: TaskProfile): number {
    // Maintenance tasks (session summarization) strongly prefer local/free models
    // to avoid quota consumption on background housekeeping.
    if (taskProfile?.phase === 'maintenance') {
      if (isBuiltinLocalEchoModel(model)) return 0;
      const provider = this.providers.get(model.provider);
      const pricing = provider?.pricingModel ?? 'pay-per-token';
      if (model.provider === 'local') return model.contextWindow >= LOCAL_MODEL_DEFAULT_CONTEXT_WINDOW ? LOCAL_MAINTENANCE_LARGE_BONUS : LOCAL_MAINTENANCE_SMALL_BONUS;
      if (pricing === 'free') return FREE_MAINTENANCE_BONUS;
      if (pricing === 'subscription') return SUBSCRIPTION_MAINTENANCE_BONUS;
      return PAYPETOKEN_MAINTENANCE_PENALTY;
    }

    if (model.provider !== 'local' || isBuiltinLocalEchoModel(model)) return 0;
    // Penalise local models that lack the reasoning depth for high-reasoning tasks.
    if (taskProfile?.reasoning === 'high' && getReasoningDepth(model) === 0) return LOCAL_HIGH_REASONING_PENALTY;
    if (taskProfile?.phase === 'planning' && getReasoningDepth(model) === 0) return LOCAL_PLANNING_PENALTY;
    if (model.contextWindow < CONTEXT_GATE_MEDIUM) return 0;
    const hasToolSupport = model.capabilities.includes('function_calling');
    const hasCodeSupport = model.capabilities.includes('code');
    if (taskProfile?.reasoning === 'low') return hasToolSupport ? 0.4 : 0.2;
    if (taskProfile?.reasoning === 'medium') return hasToolSupport && hasCodeSupport ? 0.3 : hasToolSupport ? 0.15 : 0;
    return getReasoningDepth(model) > 0 ? 0.2 : 0;
  }

  private scorePreferenceBias(modelId: string): number {
    if (this.feedbackWeight <= 0) {
      return 0;
    }

    const stats = this.modelPreferences.get(modelId);
    if (!stats) {
      return 0;
    }

    const totalVotes = stats.upVotes + stats.downVotes;
    if (totalVotes <= 0) {
      return 0;
    }

    const dampedPreference = (stats.upVotes - stats.downVotes) / (totalVotes + PREFERENCE_BIAS_SMOOTH);
    return Math.max(-PREFERENCE_BIAS_MAX, Math.min(PREFERENCE_BIAS_MAX, dampedPreference * PREFERENCE_BIAS_MAX * this.feedbackWeight));
  }

  private scoreCheapness(effectiveCost: number): number {
    // Keep zero-cost providers attractive without letting them dominate every
    // higher-stakes turn purely on price.
    return 1 / (1 + (Math.max(0, effectiveCost) * 1000));
  }

  /**
   * Compute the effective cost per 1K tokens for scoring purposes.
   *
   * For subscription providers with quota remaining, effective cost accounts
   * for the real cost-per-request-unit from the subscription divided by
   * the premium multiplier, making expensive models (e.g. Opus 4 at 3×)
   * comparable to cheaper subscription models (e.g. GPT-4o at 1×).
   *
   * When quota is exhausted or nearly so, the provider is treated like
   * pay-per-token at listed API prices.
   *
   * When `parallelSlots > 1`, subscription advantage is blended toward
   * listed cost so pay-per-token providers can absorb overflow.
   */
  /**
   * Projects the per-1K input price for this turn, accounting for prompt
   * caching. When a cacheable prefix ratio is supplied and the model is
   * cache-capable, the cacheable share is priced at the cache-read rate.
   *
   * Cache capability is data-driven so it tracks provider changes: the model's
   * own `supportsPromptCaching` flag (sourced dynamically via discovery hints /
   * pricing sync / catalog) is authoritative; `CACHE_CAPABLE_PROVIDERS` is only
   * a bootstrap fallback for models that have not yet been annotated. An
   * explicit `false` from a provider therefore overrides the fallback.
   */
  private projectedInputPricePer1k(model: ModelInfo, cacheablePrefixRatio?: number): number {
    const ratio = Math.max(0, Math.min(MAX_CACHEABLE_PREFIX_RATIO, cacheablePrefixRatio ?? 0));
    if (ratio <= 0) {
      return model.inputPricePer1k;
    }
    const cacheCapable = model.supportsPromptCaching ?? CACHE_CAPABLE_PROVIDERS.has(model.provider);
    if (!cacheCapable) {
      return model.inputPricePer1k;
    }
    const cacheReadFactor = PROVIDER_CACHE_READ_FACTOR[model.provider] ?? DEFAULT_CACHE_READ_FACTOR;
    const cachedPrice = model.cachedInputPricePer1k ?? model.inputPricePer1k * cacheReadFactor;
    return (cachedPrice * ratio) + (model.inputPricePer1k * (1 - ratio));
  }

  /**
   * Public cache-read price per 1K input tokens for a model — the explicit
   * `cachedInputPricePer1k` when known, else `inputPricePer1k ×` the model's
   * per-provider cache factor. Returns the full input price for models that are
   * not cache-capable. Used by cost accounting to value cache savings.
   */
  cacheReadPricePer1k(model: ModelInfo): number {
    const cacheCapable = model.supportsPromptCaching ?? CACHE_CAPABLE_PROVIDERS.has(model.provider);
    if (!cacheCapable) {
      return model.inputPricePer1k;
    }
    const factor = PROVIDER_CACHE_READ_FACTOR[model.provider] ?? DEFAULT_CACHE_READ_FACTOR;
    return model.cachedInputPricePer1k ?? model.inputPricePer1k * factor;
  }

  private effectiveCostPer1k(
    model: ModelInfo,
    provider: ProviderConfig | undefined,
    parallelSlots: number,
    cacheablePrefixRatio?: number,
    reasoningLevel?: ReasoningLevel,
  ): number {
    const pricing = provider?.pricingModel ?? 'pay-per-token';
    // Account for extended-thinking models that emit large scratchpad token volumes:
    // thinkingTokenMultiplier scales the output cost so the router projects a
    // realistic total rather than just the visible output tokens. A model with a
    // declared reasoning control thinks more as the requested level rises, and
    // thinking is billed as output, so the level raises the projection too.
    const thinkingMultiplier = reasoningOutputMultiplier(model, reasoningLevel);
    const projectedInput = this.projectedInputPricePer1k(model, cacheablePrefixRatio);
    const listedCost = projectedInput + (model.outputPricePer1k * thinkingMultiplier);
    const multiplier = model.premiumRequestMultiplier ?? 1;

    if (pricing === 'pay-per-token') {
      return listedCost;
    }

    // If subscription quota is configured, check remaining.
    const quota = this.subscriptionQuotaForModel(model.id);
    if (quota) {
      const quotaFraction = quota.totalRequests > 0
        ? quota.remainingRequests / quota.totalRequests
        : 0;

      // Quota exhausted → treat as pay-per-token.
      if (quota.remainingRequests <= 0) {
        return listedCost;
      }

      // If we have costPerRequestUnit, compute a real effective cost that
      // accounts for the premium multiplier.
      // e.g. $0.033/unit × 3× multiplier = $0.099 effective per request.
      // This lets the router prefer 1× models over 3× models within the
      // same subscription when the task doesn't need the premium model.
      if (quota.costPerRequestUnit !== undefined) {
        const subscriptionCost = quota.costPerRequestUnit * multiplier;

        // As quota depletes, blend toward listed API cost.
        // Above 30% remaining → pure subscription cost.
        // Below 30% → interpolate toward listed cost (conserve quota).
        let blendedCost = subscriptionCost;
        if (quotaFraction < QUOTA_CONSERVATION_THRESHOLD) {
          const depletionFactor = 1 - (quotaFraction / QUOTA_CONSERVATION_THRESHOLD);
          blendedCost = subscriptionCost + (listedCost - subscriptionCost) * depletionFactor;
        }

        // Apply parallel slot damping
        if (parallelSlots > 1) {
          const slotBlend = Math.min(1, (parallelSlots - 1) / 3);
          return blendedCost + (listedCost - blendedCost) * slotBlend;
        }
        return blendedCost;
      }

      // No costPerRequestUnit — use simple quota-aware zero-cost approach.
      if (quotaFraction < QUOTA_CONSERVATION_THRESHOLD) {
        const depletionFactor = 1 - (quotaFraction / QUOTA_CONSERVATION_THRESHOLD);
        const baseCost = listedCost * multiplier * depletionFactor;
        if (parallelSlots > 1) {
          const slotBlend = Math.min(1, (parallelSlots - 1) / 3);
          return baseCost + (listedCost - baseCost) * slotBlend;
        }
        return baseCost;
      }
    }

    // Free provider or subscription with ample quota — zero effective cost.
    if (parallelSlots <= 1) {
      return 0;
    }

    const slotBlend = Math.min(1, (parallelSlots - 1) / 3);
    return listedCost * slotBlend;
  }

  private scoreTaskFit(model: ModelInfo, taskProfile?: TaskProfile): number {
    if (!taskProfile) {
      return 0;
    }

    let score = 0;
    const depth = getReasoningDepth(model);

    for (const capability of taskProfile.preferredCapabilities) {
      if (capability === 'reasoning') {
        // Graduated reward for reasoning capability preference.
        score += depth >= 3 ? 1 : depth === 2 ? 0.7 : depth === 1 ? 0.3 : 0;
      } else if (model.capabilities.includes(capability)) {
        score += TASK_FIT_CAPABILITY_SCORE;
      }
    }

    if (taskProfile.phase === 'planning' || taskProfile.phase === 'synthesis') {
      if (depth >= 2) {
        score += 0.9;
      } else if (depth === 1) {
        score += 0.3;
      } else {
        score -= 0.75;
      }
    }

    if (taskProfile.phase === 'execution' && (taskProfile.modality === 'code' || taskProfile.modality === 'mixed')) {
      if (model.capabilities.includes('code')) {
        score += 0.7;
      }
    }

    if (taskProfile.reasoning === 'high') {
      // Graduated bonus/penalty — avoids the hard binary cliff that excluded
      // medium-reasoning models from all high-reasoning tasks.
      if (depth >= 3) score += 1.1;
      else if (depth === 2) score += 0.55;
      else if (depth === 1) score += 0.1;
      else score -= 1.25;

      // Smooth context-window penalty: linearly interpolates from 0 (at CONTEXT_GATE_SMALL)
      // to -0.35 (at context window → 0), so new models with very large windows aren't
      // rewarded beyond zero and tiny-context models degrade proportionally.
      if (model.contextWindow < CONTEXT_GATE_SMALL) {
        score -= 0.35 * (1 - model.contextWindow / CONTEXT_GATE_SMALL);
      }
    } else if (taskProfile.reasoning === 'medium') {
      if (depth >= 2) {
        score += 0.35;
      } else if (model.contextWindow < CONTEXT_GATE_MEDIUM) {
        // Smooth penalty for medium-reasoning tasks on very small context models.
        score -= 0.2 * (1 - model.contextWindow / CONTEXT_GATE_MEDIUM);
      }
    }

    return score;
  }

  private matchesBudgetGate(model: ModelInfo, mode: BudgetMode, taskProfile?: TaskProfile): boolean {
    const provider = this.providers.get(model.provider);
    if (provider?.pricingModel === 'free') {
      return true;
    }
    if (provider?.pricingModel === 'subscription') {
      const quota = this.subscriptionQuotaForModel(model.id);
      const hasQuota = !quota || quota.remainingRequests > 0;
      if (hasQuota) {
        const multiplier = model.premiumRequestMultiplier ?? 1;
        if (mode === 'cheap') return multiplier <= 1;
        // balanced mode: gate out high-premium subscription models (>2× ≈ Opus-tier cost).
        if (mode === 'balanced') return multiplier <= 2;
        // auto/expensive: allow all subscription models with quota remaining.
        return true;
      }
      // Quota exhausted → fall through to normal budget gating.
    }
    const tier = this.classifyBudgetTier(model);
    const allowedTiers = allowedBudgetTiers(mode, taskProfile);
    return allowedTiers.has(tier);
  }

  private matchesSpeedGate(model: ModelInfo, mode: SpeedMode, taskProfile?: TaskProfile): boolean {
    const tier = this.classifySpeedTier(model);
    const allowedTiers = allowedSpeedTiers(mode, taskProfile);
    return allowedTiers.has(tier);
  }

  private classifyBudgetTier(model: ModelInfo): BudgetMode {
    const totalPricePer1k = model.inputPricePer1k + model.outputPricePer1k;
    if (totalPricePer1k <= BUDGET_TIER_CHEAP_THRESHOLD_USD) {
      return 'cheap';
    }
    if (totalPricePer1k <= BUDGET_TIER_BALANCED_THRESHOLD_USD) {
      return 'balanced';
    }
    return 'expensive';
  }

  private classifySpeedTier(model: ModelInfo): Exclude<SpeedMode, 'auto'> {
    if (model.provider === 'local' && !isBuiltinLocalEchoModel(model)) return 'balanced';
    // latencyClass is the authoritative annotation; fall back to heuristics only when absent.
    if (model.latencyClass === 'fast') return 'fast';
    if (model.latencyClass === 'slow') return 'considered';
    if (model.latencyClass === 'balanced') return 'balanced';
    // Heuristic fallback for unannotated models.
    const depth = getReasoningDepth(model);
    if (depth >= 3 && model.contextWindow >= CONTEXT_GATE_LARGE) return 'considered';
    if (depth === 0 && model.contextWindow <= CONTEXT_GATE_FAST) return 'fast';
    return 'balanced';
  }

  private weightForBudget(mode: RoutingConstraints['budget']): number {
    switch (mode) {
      case 'cheap':
        return CHEAP_MODE_BUDGET_WEIGHT;
      case 'expensive':
        return 0.5;
      case 'balanced':
      case 'auto':
      default:
        return 1.5;
    }
  }

  private weightForSpeed(mode: RoutingConstraints['speed']): number {
    switch (mode) {
      case 'fast':
        return FAST_MODE_SPEED_WEIGHT;
      case 'considered':
        return 0.75;
      case 'balanced':
      case 'auto':
      default:
        return 1.5;
    }
  }
}

/**
 * Estimates the fraction of a turn's input that is a stable, cacheable prefix
 * (system prompt + memory bundle + tool definitions reused across turns) versus
 * volatile per-turn content. Returned ratio is capped at `MAX_CACHEABLE_PREFIX_RATIO`
 * so the router never assumes a perfect cache hit. Pass token estimates (or any
 * proportional size measure) for the stable prefix and the volatile remainder.
 */
export function estimateCacheablePrefixRatio(stablePrefixTokens: number, volatileTokens: number): number {
  const stable = Math.max(0, stablePrefixTokens);
  const volatile = Math.max(0, volatileTokens);
  const total = stable + volatile;
  if (total <= 0) {
    return 0;
  }
  return Math.min(MAX_CACHEABLE_PREFIX_RATIO, stable / total);
}

function allowedBudgetTiers(mode: BudgetMode, taskProfile?: TaskProfile): Set<BudgetMode> {
  switch (mode) {
    case 'cheap':
      return new Set(['cheap']);
    case 'balanced':
      return new Set(['cheap', 'balanced']);
    case 'expensive':
      return new Set(['cheap', 'balanced', 'expensive']);
    case 'auto':
    default:
      if (taskProfile?.reasoning === 'high') {
        // Include cheap so capable local reasoners (e.g. DeepSeek R1) remain candidates;
        // scoring penalises shallow models instead of hard-gating them.
        return new Set(['cheap', 'balanced', 'expensive']);
      }
      if (taskProfile?.reasoning === 'medium') {
        return new Set(['cheap', 'balanced']);
      }
      return new Set(['cheap', 'balanced']);
  }
}

function allowedSpeedTiers(mode: SpeedMode, taskProfile?: TaskProfile): Set<Exclude<SpeedMode, 'auto'>> {
  switch (mode) {
    case 'fast':
      return new Set(['fast']);
    case 'balanced':
      return new Set(['fast', 'balanced']);
    case 'considered':
      return new Set(['balanced', 'considered']);
    case 'auto':
    default:
      if (taskProfile?.reasoning === 'high') {
        return new Set(['balanced', 'considered']);
      }
      return new Set(['fast', 'balanced']);
  }
}

function scoreSpeedTier(tier: Exclude<SpeedMode, 'auto'>): number {
  switch (tier) {
    case 'fast':
      return 1.5;
    case 'balanced':
      return 1;
    case 'considered':
      return 0.6;
  }
}

function isBuiltinLocalEchoModel(model: ModelInfo): boolean {
  return model.provider === 'local' && model.id === 'local/echo-1';
}

/** What `ModelRouter.describeRoutingAvailability` found. Provider entries are display names. */
export interface RoutingAvailability {
  providerCount: number;
  /** Switched off by the operator (provider toggle, or ACP with no agent named). */
  switchedOff: string[];
  /** Switched on, but not set up, failing its health check, or paused this session. */
  unavailable: string[];
  /** Switched on and healthy, listing chat models of which none may be routed to (switched off or retired). */
  noUsableModels: string[];
  /** Switched on and healthy, listing no chat model at all (the echo placeholder does not count). */
  noModelsListed: string[];
  /** Chat models that could take a turn right now, before any per-turn gate. */
  routableModels: number;
  /** Chat models that would be routable but for a recent failure. */
  coolingDown: number;
}

/** At most this many names in one clause; the rest are counted. */
const AVAILABILITY_NAME_LIMIT = 6;

function listNames(names: readonly string[]): string {
  if (names.length <= AVAILABILITY_NAME_LIMIT) {
    return names.join(', ');
  }
  return `${names.slice(0, AVAILABILITY_NAME_LIMIT).join(', ')} and ${names.length - AVAILABILITY_NAME_LIMIT} more`;
}

/**
 * The refusal a chat turn gives when the router has nothing to send it to.
 *
 * Exists because the alternative was the echo placeholder: the turn ran on
 * `local/echo-1`, which parrots the last user message back, and the operator
 * read an internal continuation prompt as AtlasMind's answer with no hint that
 * every model was switched off. So the sentence names what is switched off and
 * what is unreachable, and when models *are* available it says the turn's own
 * requirements excluded them instead — the two need opposite fixes.
 */
export function describeNoRoutableModel(availability: RoutingAvailability): string {
  if (availability.providerCount === 0) {
    return 'No model providers are registered, so nothing was sent.';
  }

  if (availability.routableModels > 0) {
    const models = availability.routableModels === 1 ? '1 model is' : `${availability.routableModels} models are`;
    return 'No enabled healthy models currently satisfy the routing requirements for this task, so nothing was sent. '
      + `${models} available, but none meets this turn's needs — its budget or speed setting, a capability it requires, `
      + 'or the models this agent is pinned to.';
  }

  const reasons: string[] = [];
  const { switchedOff, noUsableModels, noModelsListed, unavailable, coolingDown, providerCount } = availability;
  if (switchedOff.length > 0) {
    reasons.push(`${switchedOff.length} of ${providerCount} providers are switched off (${listNames(switchedOff)})`);
  }
  if (noUsableModels.length > 0) {
    const verb = noUsableModels.length === 1 ? 'is on but has' : 'are on but have';
    reasons.push(`${listNames(noUsableModels)} ${verb} every chat model switched off`);
  }
  if (noModelsListed.length > 0) {
    const verb = noModelsListed.length === 1 ? 'is on but lists' : 'are on but list';
    reasons.push(`${listNames(noModelsListed)} ${verb} no chat models`);
  }
  if (coolingDown > 0) {
    reasons.push(coolingDown === 1
      ? '1 model is paused after a recent failure'
      : `${coolingDown} models are paused after a recent failure`);
  }
  if (unavailable.length > 0) {
    reasons.push(unavailable.length === 1
      ? '1 provider is not set up or not responding'
      : `${unavailable.length} providers are not set up or not responding`);
  }

  // Something switched off is fixed where it was switched off; nothing set up is
  // fixed by setting a provider up. Telling a fresh install to "switch a model
  // back on" sends somebody looking for a toggle that does not exist.
  const advice = switchedOff.length > 0 || noUsableModels.length > 0
    ? 'Switch a provider or a model back on in the AtlasMind Models view, then ask again.'
    : 'Set up a provider in AtlasMind\'s Model Providers panel, or start a local runtime it is configured to reach, then ask again.';

  return [
    'No model is available to route this turn to, so nothing was sent.',
    reasons.length > 0 ? `${reasons.join('; ')}.` : '',
    advice,
  ].filter(Boolean).join(' ');
}

/** Returns a numeric reasoning depth for a model, regardless of whether it
 *  has an explicit reasoningDepth annotation or only a legacy 'reasoning' capability tag. */
/**
 * A delegated-tool provider satisfies the router's tool requirement only when
 * the caller has explicitly enabled that execution mode. The model metadata
 * says what the provider can do; the routing constraint says what this turn is
 * allowed to do. Keeping both prevents a discovered ACP agent from widening
 * authority merely by existing.
 */
/**
 * Whether this model can be asked a question at all.
 *
 * Nothing in `requiredCapabilities` ever names `chat` — it is assumed, which is
 * what let a local safety classifier registered with no usable capabilities
 * remain a candidate and win a failover on price. A model that cannot hold a
 * conversation is not a cheap model; it is not a model this router has any use
 * for, and the check belongs here rather than at each of the three call sites
 * that could otherwise drift apart. `localModelRole` decides *which* models
 * those are; this decides what follows from it.
 */
export function isRoutableChatModel(model: ModelInfo): boolean {
  // Discovery metadata may have been cached before a role rule was added.
  return model.capabilities.includes('chat') && isConversationalModel(model.id);
}

/**
 * Delegation is a fallback, not an equal.
 *
 * `modelSatisfiesRequiredCapability` lets a `delegatedToolExecution` model
 * satisfy a `function_calling` requirement — correct, because such an agent
 * genuinely can do tool-backed work. But it satisfies it *differently*: it
 * receives none of AtlasMind's tool schemas, runs its own tools instead, and
 * every AtlasMind-specific capability is simply absent for that turn.
 *
 * Treated as equals, delegation wins essentially always, because a
 * subscription-backed agent reports **zero per-token cost** and therefore
 * dominates every budget comparison there is. Observed in the field: a session
 * where every turn routed to an ACP agent, with a large part of AtlasMind's own
 * tooling dark and nothing saying so.
 *
 * So when the turn actually requires tools, candidates that can receive them
 * come first — and a delegated agent is used when, and only when, nothing else
 * qualifies. This narrows the field rather than scoring it, because a cost
 * weight can always be tuned until it swamps a bonus; an empty set cannot.
 */
export function preferNativeToolCandidates(
  candidates: ModelInfo[],
  requiredCapabilities: readonly ModelCapability[],
  constraints: RoutingConstraints,
): ModelInfo[] {
  if (!requiredCapabilities.includes('function_calling')) {
    return candidates;
  }
  // Only relevant where delegation was permitted in the first place; without it
  // the filter above has already excluded these.
  if (constraints.allowDelegatedToolExecution !== true) {
    return candidates;
  }

  const native = candidates.filter(model => model.capabilities.includes('function_calling'));
  return native.length > 0 ? native : candidates;
}

function modelSatisfiesRequiredCapability(
  model: ModelInfo,
  capability: ModelCapability,
  constraints: RoutingConstraints,
): boolean {
  if (model.capabilities.includes(capability)) {
    return true;
  }
  return capability === 'function_calling'
    && constraints.allowDelegatedToolExecution === true
    && model.delegatedToolExecution === true;
}

function getReasoningDepth(model: ModelInfo): number {
  if (model.reasoningDepth !== undefined) return model.reasoningDepth;
  return model.capabilities.includes('reasoning') ? 2 : 0;
}

/**
 * A model id with any variant suffix removed: `acp/claude#high` → `acp/claude`.
 *
 * A variant is the *same model on the same plan*, asked to work harder — so
 * anything keyed to an authoritative model quota belongs to the base id, while
 * anything keyed to the effort (depth, multiplier, scoring) belongs to the
 * variant. The separator is declared in `acpEffort.ts`; it is inlined here
 * rather than imported because the router must not depend on a provider module.
 */
/**
 * The model id a variant is billed against.
 *
 * AtlasMind has two variant separators: `#high` is an effort
 * (`acpEffort.ts`, `ACP_VARIANT_SEPARATOR`) and `@opus` is a model choice
 * (`acpModels.ts`, `ACP_MODEL_SEPARATOR`). Both sit beneath the same agent, so
 * an authoritative base-model quota, where a provider offers one, also governs
 * its variants. ACP does not expose such quotas and is not manually metered.
 *
 * The earliest separator wins, so order between them never matters.
 */
function baseModelIdOf(modelId: string): string {
  const cuts = [modelId.indexOf('@'), modelId.indexOf('#')].filter(index => index >= 0);
  return cuts.length === 0 ? modelId : modelId.slice(0, Math.min(...cuts));
}

/**
 * Whether a model may be routed to *at all*.
 *
 * A variant is the same agent on the same plan, so switching the agent off must
 * switch off everything it routes as. `discoverModels` returns the base row plus
 * one entry per model × effort, each a separate `ModelInfo` with its own
 * `enabled` — and the Models tree toggles the base. So an operator could turn an
 * agent off, watch the tree report "model disabled", and have every turn
 * continue to route to `agent@model#effort`: a switch that could not be operated
 * correctly, only appear to be. It survived a window reload, because nothing was
 * stale — the flag was simply on a different id from the one being selected.
 *
 * Enforced here rather than by cascading at toggle time, because variants appear
 * as the agent reports its `configOptions`: a cascade would miss every one
 * discovered after the switch was thrown, which is the case most likely to
 * matter and least likely to be noticed.
 *
 * Only ever *removes* permission. A base row that does not exist leaves the
 * variant judged on its own flag, so a provider whose ids carry no separator is
 * unaffected.
 */

