import type { SkillDefinition, ToolGrantSuggestion } from '../types.js';

/**
 * Which installed tools chat may use beyond an agent's own pool, and the chip
 * that offers one when a request could use it.
 *
 * Every built-in agent is task-scoped with an empty skill list, which admits
 * enabled **built-in** skills only (`skillsRegistry.getSkillsForAgent`). That is
 * deliberate — an MCP server runs code AtlasMind did not write, and a custom
 * skill is somebody's script — but it left a connected server reading
 * "connected • 14 tools" in the sidebar while no chat agent could call any of
 * them, `find-tool` unable to name them, and a model that asked for one sent
 * to the internet's registries instead. Asked "what about the Git MCP server?",
 * a turn searched Resource Discovery and reported that no Git MCP server
 * existed while one was running on the same machine.
 *
 * A grant is the opt-in that was missing. Seven rules.
 *
 * **A grant is a person's act, never inferred.** Nothing here grants anything
 * on its own: a suggestion is a description of what a grant would admit, and
 * the host applies one only after a click (and, beyond one conversation, a
 * confirmation).
 *
 * **Three scopes, three stores, none of them a settings file.** *This chat*
 * lives in memory for one conversation; *this project* in VS Code's workspace
 * state; *all projects* in global state. A repository's `.vscode/settings.json`
 * can therefore never grant itself a tool, which a setting could.
 *
 * **A grant admits; it does not authorize.** A granted tool joins the agent's
 * eligible pool and is then subject to everything a built-in is: the turn's
 * capability envelope, a persona ceiling, tool policy, approval, the MCP pin
 * that holds a changed tool, and the provenance gate. A server grant covers the
 * server's *registered* tools only, so a tool held for review stays held.
 *
 * **A server grant never re-admits a tool somebody switched off.** Turning one
 * MCP tool off in the Skills view outranks granting its server. Only a grant
 * that names that one skill re-admits it, for its scope, because that grant is
 * the newer and narrower decision.
 *
 * **A chip is offered only for a tool granting would make callable now.** The
 * caller filters candidates through the same envelope and ceiling the turn
 * uses, so a chip never promises something the next turn would refuse.
 *
 * **A server you name is always offered; a match the agent already covers is
 * not.** "commit and push" matches the Git MCP server's `git_commit`, and the
 * built-in `git-commit` is already in the pool — offering the server on every
 * commit would be a chip people learn to ignore. Naming the server is a
 * different statement, and is always answered.
 *
 * **Matching is a published term table, never a model.** The same prompt must
 * produce the same chips. Verbs every tool vocabulary shares (`list`, `get`,
 * `status`) count as generic: one alone suggests nothing.
 *
 * Pure apart from the store, which takes its mementos injected.
 */

export type ToolGrantScope = 'session' | 'project' | 'global';

export const TOOL_GRANT_SCOPES: readonly ToolGrantScope[] = ['session', 'project', 'global'];

/** What each scope is called on a chip and in a dialog. */
export const TOOL_GRANT_SCOPE_LABELS: Readonly<Record<ToolGrantScope, string>> = {
  session: 'This chat',
  project: 'This project',
  global: 'All projects',
};

export type ToolGrantSubject =
  | { kind: 'mcp-server'; serverId: string }
  | { kind: 'skill'; skillId: string };

const SERVER_KEY_PREFIX = 'mcp-server:';
const SKILL_KEY_PREFIX = 'skill:';
/** Ids are checked rather than cleaned: a key is looked up, and a nearly-valid one must not match. */
const SUBJECT_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@/-]{0,199}$/;
const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

/** Most grants one store keeps. A list longer than this is not a decision anybody reviewed. */
export const MAX_STORED_TOOL_GRANTS = 200;
/** Most chips one reply carries. More is a catalogue, not a suggestion. */
export const MAX_TOOL_GRANT_SUGGESTIONS = 3;
/** Tool names listed under one chip. */
const MAX_MATCHED_TOOLS_SHOWN = 3;
const MAX_LABEL_CHARS = 120;

export const TOOL_GRANT_STORAGE_KEYS = {
  project: 'atlasmind.toolGrants.project',
  global: 'atlasmind.toolGrants.global',
} as const;

const STORE_VERSION = 1;

export function toolGrantKey(subject: ToolGrantSubject): string | undefined {
  const id = subject.kind === 'mcp-server' ? subject.serverId : subject.skillId;
  if (!SUBJECT_ID_PATTERN.test(id)) {
    return undefined;
  }
  return `${subject.kind === 'mcp-server' ? SERVER_KEY_PREFIX : SKILL_KEY_PREFIX}${id}`;
}

export function parseToolGrantKey(key: unknown): ToolGrantSubject | undefined {
  if (typeof key !== 'string') {
    return undefined;
  }
  if (key.startsWith(SERVER_KEY_PREFIX)) {
    const serverId = key.slice(SERVER_KEY_PREFIX.length);
    return SUBJECT_ID_PATTERN.test(serverId) ? { kind: 'mcp-server', serverId } : undefined;
  }
  if (key.startsWith(SKILL_KEY_PREFIX)) {
    const skillId = key.slice(SKILL_KEY_PREFIX.length);
    return SUBJECT_ID_PATTERN.test(skillId) ? { kind: 'skill', skillId } : undefined;
  }
  return undefined;
}

export function isToolGrantScope(value: unknown): value is ToolGrantScope {
  return value === 'session' || value === 'project' || value === 'global';
}

export function isValidToolGrantSessionId(value: unknown): value is string {
  return typeof value === 'string' && SESSION_ID_PATTERN.test(value);
}

/** The MCP server a skill belongs to, or `undefined` for anything else. */
export function mcpServerIdOfSkill(skill: Pick<SkillDefinition, 'id' | 'source'>): string | undefined {
  if (skill.id.startsWith('mcp:')) {
    const rest = skill.id.slice(4);
    const separator = rest.indexOf(':');
    const serverId = separator > 0 ? rest.slice(0, separator) : '';
    return SUBJECT_ID_PATTERN.test(serverId) ? serverId : undefined;
  }
  if (skill.source?.startsWith('mcp://')) {
    const rest = skill.source.slice('mcp://'.length);
    const separator = rest.indexOf('/');
    const serverId = separator > 0 ? rest.slice(0, separator) : '';
    return SUBJECT_ID_PATTERN.test(serverId) ? serverId : undefined;
  }
  return undefined;
}

/** The grant key that would admit this skill: its server's for an MCP tool, its own otherwise. */
export function grantKeyForSkill(skill: Pick<SkillDefinition, 'id' | 'source'>): string | undefined {
  const serverId = mcpServerIdOfSkill(skill);
  return serverId
    ? toolGrantKey({ kind: 'mcp-server', serverId })
    : toolGrantKey({ kind: 'skill', skillId: skill.id });
}

// ── Snapshot ─────────────────────────────────────────────────────

/** The grants in force for one turn, across every scope. */
export interface ToolGrantSnapshot {
  readonly keys: ReadonlySet<string>;
}

export const EMPTY_TOOL_GRANT_SNAPSHOT: ToolGrantSnapshot = { keys: new Set<string>() };

/**
 * Whether a grant covers this skill, and how.
 *
 * `skill` (the skill itself was named) is checked first because it is the one
 * that may re-admit a skill somebody switched off; `server` never does.
 */
export function grantCoverage(
  snapshot: ToolGrantSnapshot | undefined,
  skill: Pick<SkillDefinition, 'id' | 'source'>,
): 'skill' | 'server' | undefined {
  if (!snapshot || snapshot.keys.size === 0) {
    return undefined;
  }
  const skillKey = toolGrantKey({ kind: 'skill', skillId: skill.id });
  if (skillKey && snapshot.keys.has(skillKey)) {
    return 'skill';
  }
  const serverId = mcpServerIdOfSkill(skill);
  const serverKey = serverId ? toolGrantKey({ kind: 'mcp-server', serverId }) : undefined;
  return serverKey && snapshot.keys.has(serverKey) ? 'server' : undefined;
}

// ── Store ────────────────────────────────────────────────────────

export interface ToolGrantRecord {
  key: string;
  grantedAt: string;
  /** What the subject was called when granted, for a list somebody reads later. */
  label?: string;
}

/** The two methods of a VS Code `Memento` this needs. */
export interface ToolGrantMemento {
  get<T>(key: string): T | undefined;
  update(key: string, value: unknown): PromiseLike<void>;
}

export type ToolGrantWriteResult = { ok: true; changed: boolean } | { ok: false; reason: string };

interface StoredGrantsDocument {
  version: number;
  grants: ToolGrantRecord[];
}

/**
 * Read a stored grant list. Untrusted in the ordinary sense — another build
 * or a hand-edit may have written it — so every entry is checked and anything
 * unreadable is dropped. Dropping a grant is the safe direction: it denies.
 *
 * A document from a newer AtlasMind is `refused`: read as no grants and never
 * overwritten, because writing ours over it would erase a newer build's record.
 */
export function readStoredToolGrants(raw: unknown): { grants: ToolGrantRecord[]; refused: boolean } {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { grants: [], refused: false };
  }
  const document = raw as Partial<StoredGrantsDocument>;
  if (typeof document.version === 'number' && document.version > STORE_VERSION) {
    return { grants: [], refused: true };
  }
  if (document.version !== STORE_VERSION || !Array.isArray(document.grants)) {
    return { grants: [], refused: false };
  }
  const seen = new Set<string>();
  const grants: ToolGrantRecord[] = [];
  for (const entry of document.grants) {
    if (grants.length >= MAX_STORED_TOOL_GRANTS) {
      break;
    }
    if (typeof entry !== 'object' || entry === null) {
      continue;
    }
    const candidate = entry as unknown as Record<string, unknown>;
    const key = candidate['key'];
    const grantedAt = candidate['grantedAt'];
    if (!parseToolGrantKey(key) || seen.has(key as string)) {
      continue;
    }
    if (typeof grantedAt !== 'string' || !Number.isFinite(Date.parse(grantedAt))) {
      continue;
    }
    seen.add(key as string);
    const label = cleanLabel(candidate['label']);
    grants.push({ key: key as string, grantedAt, ...(label ? { label } : {}) });
  }
  return { grants, refused: false };
}

function cleanLabel(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const cleaned = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, MAX_LABEL_CHARS) : undefined;
}

export class ToolGrantStore {
  /** One conversation's grants. In memory on purpose: "this chat" ends with the window. */
  private readonly sessionGrants = new Map<string, Map<string, ToolGrantRecord>>();
  private readonly listeners = new Set<() => void>();
  private readonly now: () => Date;

  constructor(private readonly stores: {
    workspaceState: ToolGrantMemento;
    globalState: ToolGrantMemento;
    now?: () => Date;
  }) {
    this.now = stores.now ?? (() => new Date());
  }

  onDidChange(listener: () => void): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => { this.listeners.delete(listener); } };
  }

  /** Every scope in which this key is granted, narrowest first. */
  scopesFor(key: string, sessionId?: string): ToolGrantScope[] {
    const scopes: ToolGrantScope[] = [];
    if (sessionId && this.sessionGrants.get(sessionId)?.has(key)) {
      scopes.push('session');
    }
    if (this.read('project').grants.some(grant => grant.key === key)) {
      scopes.push('project');
    }
    if (this.read('global').grants.some(grant => grant.key === key)) {
      scopes.push('global');
    }
    return scopes;
  }

  /** The union of every scope in force for a conversation (or for none). */
  snapshot(sessionId?: string): ToolGrantSnapshot {
    const keys = new Set<string>();
    if (sessionId) {
      for (const key of this.sessionGrants.get(sessionId)?.keys() ?? []) {
        keys.add(key);
      }
    }
    for (const grant of this.read('project').grants) {
      keys.add(grant.key);
    }
    for (const grant of this.read('global').grants) {
      keys.add(grant.key);
    }
    return { keys };
  }

  list(scope: ToolGrantScope, sessionId?: string): ToolGrantRecord[] {
    if (scope === 'session') {
      return sessionId ? [...(this.sessionGrants.get(sessionId)?.values() ?? [])].map(record => ({ ...record })) : [];
    }
    return this.read(scope).grants.map(record => ({ ...record }));
  }

  async grant(key: string, scope: ToolGrantScope, options: { sessionId?: string; label?: string } = {}): Promise<ToolGrantWriteResult> {
    if (!parseToolGrantKey(key)) {
      return { ok: false, reason: 'That tool cannot be named, so it cannot be granted.' };
    }
    const label = cleanLabel(options.label);
    const record: ToolGrantRecord = { key, grantedAt: this.now().toISOString(), ...(label ? { label } : {}) };
    if (scope === 'session') {
      if (!isValidToolGrantSessionId(options.sessionId)) {
        return { ok: false, reason: 'There is no conversation to scope this grant to. Choose this project or all projects instead.' };
      }
      const grants = this.sessionGrants.get(options.sessionId) ?? new Map<string, ToolGrantRecord>();
      if (grants.has(key)) {
        return { ok: true, changed: false };
      }
      grants.set(key, record);
      this.sessionGrants.set(options.sessionId, grants);
      this.emit();
      return { ok: true, changed: true };
    }
    const current = this.read(scope);
    if (current.refused) {
      return { ok: false, reason: `The ${TOOL_GRANT_SCOPE_LABELS[scope].toLowerCase()} grant list was written by a newer AtlasMind, so this build will not change it.` };
    }
    if (current.grants.some(grant => grant.key === key)) {
      return { ok: true, changed: false };
    }
    if (current.grants.length >= MAX_STORED_TOOL_GRANTS) {
      return { ok: false, reason: `Already ${MAX_STORED_TOOL_GRANTS} grants at this scope. Remove some with "AtlasMind: Manage Chat Tool Access" first.` };
    }
    await this.write(scope, [...current.grants, record]);
    this.emit();
    return { ok: true, changed: true };
  }

  async revoke(key: string, scope: ToolGrantScope, options: { sessionId?: string } = {}): Promise<ToolGrantWriteResult> {
    if (scope === 'session') {
      const grants = options.sessionId ? this.sessionGrants.get(options.sessionId) : undefined;
      if (!grants?.delete(key)) {
        return { ok: true, changed: false };
      }
      this.emit();
      return { ok: true, changed: true };
    }
    const current = this.read(scope);
    if (current.refused) {
      return { ok: false, reason: `The ${TOOL_GRANT_SCOPE_LABELS[scope].toLowerCase()} grant list was written by a newer AtlasMind, so this build will not change it.` };
    }
    const remaining = current.grants.filter(grant => grant.key !== key);
    if (remaining.length === current.grants.length) {
      return { ok: true, changed: false };
    }
    await this.write(scope, remaining);
    this.emit();
    return { ok: true, changed: true };
  }

  /** Forget one conversation's grants (a deleted or cleared chat). */
  clearSession(sessionId: string): void {
    if (this.sessionGrants.delete(sessionId)) {
      this.emit();
    }
  }

  private read(scope: 'project' | 'global'): { grants: ToolGrantRecord[]; refused: boolean } {
    const memento = scope === 'project' ? this.stores.workspaceState : this.stores.globalState;
    try {
      return readStoredToolGrants(memento.get<unknown>(TOOL_GRANT_STORAGE_KEYS[scope]));
    } catch {
      return { grants: [], refused: false };
    }
  }

  private async write(scope: 'project' | 'global', grants: ToolGrantRecord[]): Promise<void> {
    const memento = scope === 'project' ? this.stores.workspaceState : this.stores.globalState;
    const document: StoredGrantsDocument = { version: STORE_VERSION, grants };
    await memento.update(TOOL_GRANT_STORAGE_KEYS[scope], document);
  }

  private emit(): void {
    for (const listener of [...this.listeners]) {
      try {
        listener();
      } catch {
        // A listener that throws must not stop the others hearing about the change.
      }
    }
  }
}

/** What the orchestrator asks of the host. Kept to reads so a turn can never write a grant. */
export interface ToolGrantProvider {
  snapshot(sessionId?: string): ToolGrantSnapshot;
  serverName(serverId: string): string | undefined;
  /** `atlasmind.toolGrants.suggestInChat`. Off means no chips; grants still apply. */
  suggestionsEnabled(): boolean;
}

// ── Candidates ───────────────────────────────────────────────────

export type InactiveToolKind = 'mcp' | 'custom' | 'switched-off';

export interface InactiveToolCandidate {
  skill: SkillDefinition;
  kind: InactiveToolKind;
  /** The grant that would admit it. */
  key: string;
  serverId?: string;
}

export interface SkillAvailability {
  isDisabledByUser(id: string): boolean;
  isSuspended(id: string): boolean;
}

/**
 * Installed tools this agent cannot use right now, and the grant that would
 * change that.
 *
 * - An MCP tool is a candidate under its **server's** key, unless somebody
 *   switched that one tool off (a server grant would not re-admit it).
 * - A custom (non-built-in) skill is a candidate under its own key.
 * - A skill somebody switched off is a candidate under its own key, marked so
 *   the chip can say so.
 * - A suspended skill is never a candidate: what backs it is unavailable, and
 *   no grant makes a disconnected server answer.
 * - A built-in that an allowlist agent left out is not a candidate: that is the
 *   agent's own definition, not a missing switch.
 */
export function collectInactiveTools(
  skills: readonly SkillDefinition[],
  eligibleIds: ReadonlySet<string>,
  availability: SkillAvailability,
  snapshot: ToolGrantSnapshot = EMPTY_TOOL_GRANT_SNAPSHOT,
  excludeIds: ReadonlySet<string> = new Set(),
): InactiveToolCandidate[] {
  const candidates: InactiveToolCandidate[] = [];
  for (const skill of skills) {
    if (eligibleIds.has(skill.id) || excludeIds.has(skill.id) || availability.isSuspended(skill.id)) {
      continue;
    }
    const serverId = mcpServerIdOfSkill(skill);
    const switchedOff = availability.isDisabledByUser(skill.id);
    let candidate: InactiveToolCandidate | undefined;
    if (serverId) {
      const key = toolGrantKey({ kind: 'mcp-server', serverId });
      if (key && !switchedOff) {
        candidate = { skill, kind: 'mcp', key, serverId };
      }
    } else if (switchedOff || skill.builtIn !== true) {
      const key = toolGrantKey({ kind: 'skill', skillId: skill.id });
      if (key) {
        candidate = { skill, kind: switchedOff ? 'switched-off' : 'custom', key };
      }
    }
    if (candidate && !snapshot.keys.has(candidate.key)) {
      candidates.push(candidate);
    }
  }
  return candidates;
}

// ── Suggestions ──────────────────────────────────────────────────

/** Words that say nothing about which tool is meant. */
const GRANT_STOP_WORDS: ReadonlySet<string> = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'into', 'onto', 'when', 'what', 'about', 'how',
  'a', 'an', 'of', 'to', 'in', 'on', 'at', 'by', 'or', 'is', 'it', 'as', 'be', 'me', 'my', 'we', 'our',
  'you', 'your', 'can', 'could', 'would', 'should', 'please', 'use', 'using', 'via', 'do', 'does', 'did',
  'i', 'are', 'was', 'were', 'have', 'has', 'any', 'some', 'all', 'now', 'then', 'there', 'here', 'just',
  'mcp', 'server', 'servers', 'tool', 'tools', 'skill', 'skills', 'atlas', 'atlasmind', 'agent', 'chat',
]);

/**
 * Verbs and nouns nearly every tool vocabulary shares. One of them alone is not
 * evidence that a particular tool is wanted: "show me the status" is not a
 * request for the Git server's `git_status`.
 */
export const GENERIC_TOOL_TERMS: ReadonlySet<string> = new Set([
  'list', 'get', 'set', 'show', 'view', 'read', 'write', 'create', 'update', 'delete', 'remove', 'add',
  'find', 'search', 'query', 'open', 'close', 'run', 'execute', 'call', 'start', 'stop', 'check', 'status',
  'info', 'help', 'describe', 'details', 'file', 'files', 'data', 'item', 'items', 'new', 'name', 'config',
  'resource', 'resources', 'result', 'results', 'make', 'change', 'edit', 'fetch', 'send', 'post',
]);

function tokenizeForGrant(text: string): string[] {
  return (text.toLowerCase().match(/[a-z0-9]+/g) ?? [])
    .filter(token => token.length >= 2 && !GRANT_STOP_WORDS.has(token));
}

function toolDisplayName(skill: SkillDefinition): string {
  const name = (skill.name ?? skill.id).replace(/^\[MCP\]\s*/, '').trim();
  return name || skill.id;
}

/** The description without the "Server ›" prefix MCP skills carry, which would match every tool on it. */
function toolDescriptionText(skill: SkillDefinition): string {
  const description = skill.description ?? '';
  const marker = description.indexOf(' › ');
  return marker >= 0 && mcpServerIdOfSkill(skill) ? description.slice(marker + 3) : description;
}

interface ToolMatch {
  skill: SkillDefinition;
  score: number;
  specificTerms: string[];
}

function matchTool(skill: SkillDefinition, queryTerms: ReadonlySet<string>): ToolMatch | undefined {
  const nameTerms = new Set(tokenizeForGrant(mcpServerIdOfSkill(skill) ? toolDisplayName(skill) : `${skill.id} ${skill.name ?? ''}`));
  const descriptionTerms = new Set(tokenizeForGrant(toolDescriptionText(skill)));
  const specificTerms: string[] = [];
  let genericHits = 0;
  let descriptionHits = 0;
  for (const term of queryTerms) {
    if (nameTerms.has(term)) {
      if (GENERIC_TOOL_TERMS.has(term)) {
        genericHits += 1;
      } else {
        specificTerms.push(term);
      }
    } else if (descriptionTerms.has(term) && !GENERIC_TOOL_TERMS.has(term)) {
      descriptionHits += 1;
    }
  }
  const nameHits = specificTerms.length + genericHits;
  if (specificTerms.length === 0 && nameHits < 2) {
    return undefined;
  }
  return { skill, score: specificTerms.length * 3 + genericHits * 2 + descriptionHits, specificTerms };
}

/**
 * Whether a tool already in the pool answers the same words. "commit" against
 * the Git server's `git_commit` is covered by the built-in `git-commit`.
 */
function isCoveredByEligible(match: ToolMatch, eligibleTermSets: readonly ReadonlySet<string>[]): boolean {
  if (match.specificTerms.length === 0) {
    return false;
  }
  return eligibleTermSets.some(terms => match.specificTerms.every(term => terms.has(term)));
}

export interface ToolGrantSuggestionInput {
  /** The operator's prompt, or a `find-tool` query. */
  query: string;
  candidates: readonly InactiveToolCandidate[];
  /** What the agent can already use, so a match it already covers is not offered. */
  eligible: readonly Pick<SkillDefinition, 'id'>[];
  serverName: (serverId: string) => string | undefined;
  limit?: number;
}

/**
 * The chips to offer for a query, ranked: a server or skill the query names
 * first, then by how well its best tool matched, then by label so the order
 * cannot shuffle.
 */
export function suggestToolGrants(input: ToolGrantSuggestionInput): ToolGrantSuggestion[] {
  const queryTerms = new Set(tokenizeForGrant(input.query));
  if (queryTerms.size === 0 || input.candidates.length === 0) {
    return [];
  }
  const eligibleTermSets = input.eligible.map(skill => new Set(tokenizeForGrant(skill.id)));

  const groups = new Map<string, InactiveToolCandidate[]>();
  for (const candidate of input.candidates) {
    const group = groups.get(candidate.key) ?? [];
    group.push(candidate);
    groups.set(candidate.key, group);
  }

  const ranked: Array<{ suggestion: ToolGrantSuggestion; named: boolean; score: number }> = [];
  for (const [key, members] of groups) {
    const first = members[0]!;
    const label = first.kind === 'mcp'
      ? cleanLabel(input.serverName(first.serverId ?? '')) ?? `MCP server ${String(first.serverId ?? '').slice(0, 8)}`
      : cleanLabel(toolDisplayName(first.skill)) ?? first.skill.id;

    // Named: every distinctive word of the server's name, or of the skill's id,
    // is in the query. Generic words are dropped from a server name ("Google
    // Cloud MCP Server" needs "google" and "cloud") but not from a skill id,
    // where "run" in "terminal-run" is part of the name.
    const nameTerms = first.kind === 'mcp'
      ? tokenizeForGrant(label).filter(term => !GENERIC_TOOL_TERMS.has(term))
      : tokenizeForGrant(first.skill.id);
    const named = nameTerms.length > 0 && nameTerms.every(term => queryTerms.has(term));

    const matches = members
      .map(member => matchTool(member.skill, queryTerms))
      .filter((match): match is ToolMatch => match !== undefined)
      .sort((left, right) => right.score - left.score || toolDisplayName(left.skill).localeCompare(toolDisplayName(right.skill)));
    const uncovered = matches.filter(match => !isCoveredByEligible(match, eligibleTermSets));
    if (!named && uncovered.length === 0) {
      continue;
    }

    const shown = (uncovered.length > 0 ? uncovered : matches).map(match => toolDisplayName(match.skill));
    const matchedTools = (shown.length > 0
      ? shown
      : members.map(member => toolDisplayName(member.skill)).sort((left, right) => left.localeCompare(right)))
      .slice(0, MAX_MATCHED_TOOLS_SHOWN);

    ranked.push({
      named,
      score: uncovered[0]?.score ?? matches[0]?.score ?? 0,
      suggestion: {
        key,
        kind: first.kind === 'mcp' ? 'mcp-server' : 'skill',
        label,
        reason: named ? 'named' : 'matched',
        toolCount: members.length,
        matchedTools,
        ...(first.kind === 'switched-off' ? { switchedOff: true } : {}),
      },
    });
  }

  return ranked
    .sort((left, right) => Number(right.named) - Number(left.named)
      || right.score - left.score
      || left.suggestion.label.localeCompare(right.suggestion.label))
    .slice(0, Math.max(1, input.limit ?? MAX_TOOL_GRANT_SUGGESTIONS))
    .map(entry => entry.suggestion);
}

/** Merge suggestions from several moments of one turn, first occurrence kept, capped. */
export function mergeToolGrantSuggestions(
  existing: readonly ToolGrantSuggestion[],
  incoming: readonly ToolGrantSuggestion[],
  limit = MAX_TOOL_GRANT_SUGGESTIONS,
): ToolGrantSuggestion[] {
  const merged = [...existing];
  for (const suggestion of incoming) {
    if (merged.length >= limit) {
      break;
    }
    if (!merged.some(entry => entry.key === suggestion.key)) {
      merged.push(suggestion);
    }
  }
  return merged;
}

/** One line per chip, as the model and a native chat reply both describe it. */
function describeToolGrantSuggestion(suggestion: ToolGrantSuggestion): string {
  const kind = suggestion.kind === 'mcp-server'
    ? `MCP server, ${suggestion.toolCount} tool${suggestion.toolCount === 1 ? '' : 's'}`
    : suggestion.switchedOff ? 'skill, switched off' : 'custom skill';
  const tools = suggestion.matchedTools.length > 0 ? `: ${suggestion.matchedTools.join(', ')}` : '';
  return `${suggestion.label} (${kind})${tools}`;
}

/**
 * What `find-tool` tells the model when the only match is installed but not
 * available to this agent. Said plainly so the turn does not report a missing
 * capability — the failure that started this — and does not go looking on the
 * internet for something already on the machine.
 */
export function describeInactiveToolMatches(
  query: string,
  suggestions: readonly ToolGrantSuggestion[],
  options: { alongsideLocalMatches?: boolean } = {},
): string {
  const lines = suggestions.map(suggestion => `- ${describeToolGrantSuggestion(suggestion)}`);
  if (options.alongsideLocalMatches) {
    // A weak local match ("search" in a description) must not hide the tool
    // that was actually built for the job.
    return [
      'Also installed but not enabled for chat:',
      ...lines,
      'These are not callable on this turn. If one suits the task better than the tools above, tell the user it is '
        + 'installed and that the reply shows buttons to enable it for this chat, this project or all projects.',
    ].join('\n');
  }
  return [
    `Nothing this agent may already use matches "${query}". Installed but not enabled for chat:`,
    ...lines,
    'You cannot call these on this turn. Do not tell the user the capability is missing or does not exist: '
      + 'tell them it is installed, that the reply shows buttons to enable it for this chat, this project or all projects, '
      + 'and that they can ask again once it is enabled. Then continue with the tools you have.',
  ].join('\n');
}
