import { randomBytes } from 'node:crypto';

import * as vscode from 'vscode';

import { emptyTurnProvenance, raiseProvenance, readConversationProvenance } from '../core/contextProvenance.js';
import type { TurnProvenance } from '../types.js';

/**
 * A record id: the timestamp says when, the suffix keeps two records made in
 * the same millisecond apart.
 *
 * From the platform CSPRNG rather than `Math.random()`. These ids are local to
 * one workspace and grant nothing on their own, so this is not a session token
 * in the web sense — but they *are* how a chat session, a message and a folder
 * are addressed by every message crossing the webview boundary, and a
 * predictable id is the ingredient a confused-deputy bug needs to become a
 * usable one. The CSPRNG costs nothing here and removes the question.
 */
function recordId(prefix: string): string {
  return `${prefix}-${Date.now()}-${randomBytes(4).toString('hex')}`;
}

const STORAGE_KEY = 'atlasmind.chatSessions';
const MAX_STORED_SESSIONS = 30;
const DEFAULT_SESSION_TITLE = 'New Chat';

export interface SessionTranscriptEntry {
  id: string;
  role: 'user' | 'assistant';
  content: string;
  timestamp: string;
  meta?: SessionTranscriptMetadata;
  classification?: 'intent' | 'answer' | 'system' | 'error' | 'irrelevant';
  relevanceWeight?: number; // 0-1, default 1 for intent/answer, 0 for irrelevant
}

export interface SessionThoughtSummary {
  label: string;
  summary: string;
  bullets: string[];
  status?: 'verified' | 'blocked' | 'missing' | 'not-applicable';
  statusLabel?: string;
}

export interface SessionPromptAttachment {
  label: string;
  kind: string;
  source: string;
  mimeType?: string;
  previewDataUri?: string;
  previewUri?: string;
}

export interface SessionSuggestedFollowup {
  label: string;
  prompt: string;
  description?: string;
}

export interface SessionProjectRunProposal {
  goal: string;
  status: 'pending' | 'started' | 'saved' | 'cancelled';
}

/** A chip that pre-fills the composer (rather than submitting), letting the user finish an answer. */
export interface SessionComposerPrefill {
  label: string;
  template: string;
  description?: string;
  /** Optional caret position within `template` to place the cursor after pre-filling. */
  cursorOffset?: number;
}

/**
 * A third-party tool Resource Discovery found during a turn, offered for review.
 * Only what the button and its label need: the identifier is resolved against the
 * host's own search results when clicked, never trusted to describe the resource.
 */
export interface SessionDiscoveredResource {
  identifier: string;
  displayName: string;
  type: string;
  sourceName: string;
  score?: number;
}

/**
 * An installed tool this reply could have used but the agent may not, offered
 * as chips that grant it for this chat, this project or all projects. The chip
 * posts the key back; the host applies only a key it finds on this message,
 * and re-checks that the subject still exists before granting anything.
 */
export interface SessionToolGrantSuggestion {
  key: string;
  kind: 'mcp-server' | 'skill';
  label: string;
  reason: 'named' | 'matched';
  toolCount: number;
  matchedTools: string[];
  switchedOff?: boolean;
}

export interface SessionTimelineNote {
  label: string;
  summary: string;
  tone?: 'info' | 'warning' | 'success';
}

export interface SessionPolicySnapshot {
  source: 'project-soul' | 'runtime' | 'safety' | 'personality';
  label: string;
  summary: string;
}

export type SessionAssistantVote = 'up' | 'down';

export interface SessionTranscriptMetadata {
  modelUsed?: string;
  /** All models that contributed to this reply, in order of first use. */
  modelsUsed?: string[];
  /**
   * What this turn cost, and what it spent it on.
   *
   * Carried so the transcript footer can say so. The footer named the model and
   * nothing else, on a product that routes across paid providers and ships a
   * cost dashboard — and the transcript is where the spend is actually incurred.
   * Zero is a real value here (a local or subscription-backed turn), not an
   * absence.
   */
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
  thoughtSummary?: SessionThoughtSummary;
  userVote?: SessionAssistantVote;
  votedAt?: string;
  followupQuestion?: string;
  suggestedFollowups?: SessionSuggestedFollowup[];
  /** Immediate-submit pill buttons shown below a response that ends with a question. */
  quickReplies?: SessionSuggestedFollowup[];
  /** Actionable handoff shown when an assessment proposes an autonomous project run. */
  projectRunProposal?: SessionProjectRunProposal;
  /** Chips that pre-fill the composer so the user can answer an open question inline. */
  composerPrefills?: SessionComposerPrefill[];
  timelineNotes?: SessionTimelineNote[];
  /** Third-party tools found when nothing installed could do part of the task. */
  discoveredResources?: SessionDiscoveredResource[];
  /** Installed tools this reply could have used, offered as grant chips. */
  toolGrantSuggestions?: SessionToolGrantSuggestion[];
  promptAttachments?: SessionPromptAttachment[];
  policies?: SessionPolicySnapshot[];
  iterationLimitHit?: boolean;
  suggestedIterationLimit?: number;
  suggestedToolCallsPerTurnLimit?: number;
  /**
   * Why this turn has no answer, when it has none.
   *
   * Recorded rather than inferred from the text: a provider throw used to escape
   * the handler entirely, so `recordTurn` never ran and the turn — the operator's
   * message included — vanished from history, which reads as though they never
   * asked. `cancelled` and `failed` stay distinct because they are different
   * facts about the same absence: one the operator caused deliberately.
   */
  turnError?: { kind: 'cancelled' | 'failed'; message?: string };
  /**
   * The orchestrator task this turn ran as.
   *
   * Carried so a checkpoint — which is filed by task id — can be found from the
   * turn that produced it. Nothing here reads the checkpoint store; this is the
   * key, not the record.
   */
  taskId?: string;
  /**
   * Shown under the turn once the conversation has read content that makes
   * writes ask again. Composed by `describeConversationTaint` on the host —
   * the surface renders it as text and never decides it.
   */
  untrustedContentNote?: string;
}

export interface SessionConversationRecord {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  /** Monotonic version of the context-bearing transcript content. */
  revision: number;
  archivedAt?: string;
  folderId?: string;
  entries: SessionTranscriptEntry[];
  /**
   * What this conversation's turns have read, so the next turn starts from it.
   *
   * Kept beside the transcript rather than in memory only, because the
   * transcript is what comes back after a window reload — and a reload that
   * restored the fetched page's text while forgetting it was fetched would
   * launder the taint. Never lowered while the conversation exists; reset only
   * when it is cleared. Read back through `readConversationProvenance`, so a
   * conversation with history and no readable record is third-party.
   */
  provenance?: TurnProvenance;
}

export interface SessionFolderRecord {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
}

export interface SessionConversationSummary {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
  archivedAt?: string;
  folderId?: string;
  turnCount: number;
  preview: string;
  isActive: boolean;
  isArchived: boolean;
}

export interface SessionFolderSummary {
  id: string;
  name: string;
  createdAt: string;
  updatedAt: string;
  sessionCount: number;
}

type SessionModelFeedbackSummary = Record<string, { upVotes: number; downVotes: number }>;

type PersistedState = {
  activeSessionId: string;
  sessions: SessionConversationRecord[];
  folders: SessionFolderRecord[];
};

export class SessionConversation {
  private readonly onDidChangeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.onDidChangeEmitter.event;

  private sessions: SessionConversationRecord[];
  private folders: SessionFolderRecord[];
  private activeSessionId: string;

  constructor(private readonly state?: Pick<vscode.Memento, 'get' | 'update'>) {
    const restored = this.restoreState();
    this.sessions = restored.sessions;
    this.folders = restored.folders;
    this.activeSessionId = restored.activeSessionId;

    if (this.sessions.length === 0) {
      const session = createSessionRecord();
      this.sessions = [session];
      this.activeSessionId = session.id;
      this.persist();
    }
  }

  listSessions(): SessionConversationSummary[] {
    return this.sessions
      .slice()
      .filter(session => !session.archivedAt)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(session => ({
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(session.folderId ? { folderId: session.folderId } : {}),
        turnCount: Math.ceil(session.entries.length / 2),
        preview: buildPreview(session),
        isActive: session.id === this.activeSessionId,
        isArchived: false,
      }));
  }

  listArchivedSessions(): SessionConversationSummary[] {
    return this.sessions
      .slice()
      .filter(session => Boolean(session.archivedAt))
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(session => ({
        id: session.id,
        title: session.title,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        ...(session.archivedAt ? { archivedAt: session.archivedAt } : {}),
        ...(session.folderId ? { folderId: session.folderId } : {}),
        turnCount: Math.ceil(session.entries.length / 2),
        preview: buildPreview(session),
        isActive: session.id === this.activeSessionId,
        isArchived: true,
      }));
  }

  listFolders(): SessionFolderSummary[] {
    return this.folders
      .slice()
      .sort((left, right) => left.name.localeCompare(right.name))
      .map(folder => ({
        id: folder.id,
        name: folder.name,
        createdAt: folder.createdAt,
        updatedAt: folder.updatedAt,
        sessionCount: this.sessions.filter(session => !session.archivedAt && session.folderId === folder.id).length,
      }));
  }

  getActiveSessionId(): string {
    return this.activeSessionId;
  }

  /** Revision of the transcript snapshot used to validate derived session context. */
  getRevision(sessionId = this.activeSessionId): number {
    return this.getMutableSession(sessionId)?.revision ?? 0;
  }

  getActiveSession(): SessionConversationRecord {
    return this.getSession(this.activeSessionId) ?? this.ensureActiveSession();
  }

  getSession(sessionId: string): SessionConversationRecord | undefined {
    const session = this.sessions.find(item => item.id === sessionId);
    return session ? cloneSession(session) : undefined;
  }

  createSession(title?: string): string {
    const session = createSessionRecord(title?.trim());
    this.sessions.unshift(session);
    this.activeSessionId = session.id;
    this.pruneSessions();
    this.persist();
    this.onDidChangeEmitter.fire();
    return session.id;
  }

  /**
   * Creates a new session without changing the active session.
   * Use this when you need an isolated session for a specific chat thread
   * rather than replacing the user's currently selected session.
   */
  spawnSession(title?: string): string {
    const session = createSessionRecord(title?.trim());
    this.sessions.unshift(session);
    // Intentionally do NOT update activeSessionId — the caller owns this session
    this.pruneSessions();
    this.persist();
    this.onDidChangeEmitter.fire();
    return session.id;
  }

  renameSession(sessionId: string, title: string): boolean {
    const session = this.getMutableSession(sessionId);
    const nextTitle = normalizeSessionTitle(title);
    if (!session || !nextTitle || session.title === nextTitle) {
      return false;
    }

    session.title = nextTitle;
    session.updatedAt = new Date().toISOString();
    this.persist();
    this.onDidChangeEmitter.fire();
    return true;
  }

  renameFolder(folderId: string, name: string): boolean {
    const folder = this.folders.find(item => item.id === folderId);
    const nextName = normalizeFolderName(name);
    if (!folder || !nextName || folder.name === nextName) {
      return false;
    }

    const hasDuplicate = this.folders.some(item => item.id !== folderId && item.name.localeCompare(nextName, undefined, { sensitivity: 'accent' }) === 0);
    if (hasDuplicate) {
      return false;
    }

    folder.name = nextName;
    folder.updatedAt = new Date().toISOString();
    this.persist();
    this.onDidChangeEmitter.fire();
    return true;
  }

  createFolder(name: string): string | undefined {
    const normalizedName = normalizeFolderName(name);
    if (!normalizedName) {
      return undefined;
    }

    const existing = this.folders.find(folder => folder.name.localeCompare(normalizedName, undefined, { sensitivity: 'accent' }) === 0);
    if (existing) {
      return existing.id;
    }

    const folder = createSessionFolderRecord(normalizedName);
    this.folders.push(folder);
    this.persist();
    this.onDidChangeEmitter.fire();
    return folder.id;
  }

  assignSessionToFolder(sessionId: string, folderId: string | undefined): boolean {
    const session = this.getMutableSession(sessionId);
    if (!session) {
      return false;
    }

    const normalizedFolderId = typeof folderId === 'string' && folderId.trim().length > 0 ? folderId.trim() : undefined;
    if (normalizedFolderId && !this.folders.some(folder => folder.id === normalizedFolderId)) {
      return false;
    }
    if (session.folderId === normalizedFolderId) {
      return false;
    }

    session.folderId = normalizedFolderId;
    session.updatedAt = new Date().toISOString();
    if (normalizedFolderId) {
      touchFolder(normalizedFolderId, this.folders);
    }
    this.persist();
    this.onDidChangeEmitter.fire();
    return true;
  }

  selectSession(sessionId: string): boolean {
    if (!this.sessions.some(session => session.id === sessionId)) {
      return false;
    }

    if (this.activeSessionId === sessionId) {
      return true;
    }

    this.activeSessionId = sessionId;
    this.persist();
    this.onDidChangeEmitter.fire();
    return true;
  }

  /**
   * Delete a session and leave a *visible* one active.
   *
   * The successor was `this.sessions[0]`, which is wrong twice over, and both
   * mistakes land on the same symptom: deleting your last visible conversation
   * left an old transcript on screen with an empty session list.
   *
   * `this.sessions` includes **archived** sessions; `listSessions()` filters
   * them out. So with one visible session and any archived one, deleting the
   * visible one promoted an *archived* session to active — a session the
   * picker does not list, whose history the panel then rendered, and which
   * `chatPanel`'s "is the selection still real?" check could not catch because
   * `getSession()` finds archived records perfectly well.
   *
   * The count was wrong for the same reason: `this.sessions.length === 1` asked
   * whether this was the only session *including archived ones*, so the
   * clear-in-place shortcut for "your last conversation" did not fire when it
   * should have.
   *
   * `archiveSession` has always done this correctly — most recently updated
   * non-archived session, a fresh one when there is none. This now matches it,
   * because the two are the same question and answering it twice is how they
   * came to disagree.
   */
  deleteSession(sessionId: string): void {
    if (!this.sessions.some(session => session.id === sessionId)) {
      return;
    }

    // Only when it is genuinely the last record. Clearing in place keeps the
    // session's id and folder, which is the right outcome for "empty my only
    // conversation" and avoids churning a new record for no reason.
    if (this.sessions.length === 1) {
      this.clearSession(sessionId);
      return;
    }

    this.sessions = this.sessions.filter(session => session.id !== sessionId);

    // Re-pointed when the active session is gone *or* is one the picker will
    // not show. The second case is the bug: an archived session is still
    // found by `getSession`, so nothing downstream noticed.
    const active = this.sessions.find(session => session.id === this.activeSessionId);
    if (!active || active.archivedAt) {
      this.activeSessionId = this.adoptMostRecentVisibleSession();
    }

    this.persist();
    this.onDidChangeEmitter.fire();
  }

  /**
   * The session to show next: most recently updated and not archived, or a new
   * blank one. Never returns an id that is not in `this.sessions` — the
   * previous code's `createSessionRecord().id` built a record, took its id and
   * discarded the record, leaving `activeSessionId` pointing at nothing.
   */
  private adoptMostRecentVisibleSession(): string {
    const next = this.sessions
      .filter(session => !session.archivedAt)
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];
    if (next) {
      return next.id;
    }

    const fallback = createSessionRecord();
    this.sessions.unshift(fallback);
    return fallback.id;
  }

  archiveSession(sessionId: string): boolean {
    const session = this.getMutableSession(sessionId);
    if (!session || session.archivedAt) {
      return false;
    }

    const timestamp = new Date().toISOString();
    session.archivedAt = timestamp;
    session.updatedAt = timestamp;

    if (this.activeSessionId === sessionId) {
      const nextActive = this.sessions
        .filter(candidate => candidate.id !== sessionId && !candidate.archivedAt)
        .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))[0];

      if (nextActive) {
        this.activeSessionId = nextActive.id;
      } else {
        const fallback = createSessionRecord();
        this.sessions.unshift(fallback);
        this.activeSessionId = fallback.id;
        this.pruneSessions();
      }
    }

    this.persist();
    this.onDidChangeEmitter.fire();
    return true;
  }

  unarchiveSession(sessionId: string): boolean {
    const session = this.getMutableSession(sessionId);
    if (!session || !session.archivedAt) {
      return false;
    }

    delete session.archivedAt;
    session.updatedAt = new Date().toISOString();
    this.persist();
    this.onDidChangeEmitter.fire();
    return true;
  }

  clearSession(sessionId = this.activeSessionId): void {
    const session = this.getMutableSession(sessionId);
    if (!session) {
      return;
    }

    const hadEntries = session.entries.length > 0;
    session.entries = [];
    // The one reset: with the history gone, nothing an earlier turn read is
    // sent again. Deleting a message or rewinding does not reset it — the
    // rolling session summary has no per-turn identity, so what those turns
    // read can outlive the turns themselves.
    session.provenance = emptyTurnProvenance();
    if (hadEntries) {
      advanceRevision(session);
    }
    session.title = DEFAULT_SESSION_TITLE;
    session.updatedAt = new Date().toISOString();
    this.persist();
    this.onDidChangeEmitter.fire();
  }

  deleteMessage(entryId: string, sessionId = this.activeSessionId): boolean {
    const session = this.getMutableSession(sessionId);
    if (!session) return false;
    const idx = session.entries.findIndex(e => e.id === entryId);
    if (idx === -1) return false;
    session.entries.splice(idx, 1);
    advanceRevision(session);
    session.updatedAt = new Date().toISOString();
    this.persist();
    this.onDidChangeEmitter.fire();
    return true;
  }

  /**
   * Drop everything after an entry, keeping the entry itself.
   *
   * The primitive editing and regenerating both need: rewinding to a point in
   * the conversation and continuing from there. Returns the number removed so
   * the caller can say what it is about to discard — a confirmation that cannot
   * name the cost is not much of a confirmation.
   *
   * Nothing here re-derives the session context bundle. That is deliberately the
   * caller's job: the bundle is a rolling summary with no per-turn identity, so
   * it cannot be surgically rewound and has to be rebuilt from the transcript
   * afterwards.
   */
  truncateAfter(entryId: string, sessionId = this.activeSessionId): number {
    const session = this.getMutableSession(sessionId);
    if (!session) {
      return 0;
    }
    const index = session.entries.findIndex(entry => entry.id === entryId);
    if (index === -1) {
      return 0;
    }
    const removed = session.entries.length - (index + 1);
    if (removed <= 0) {
      return 0;
    }
    session.entries.length = index + 1;
    advanceRevision(session);
    session.updatedAt = new Date().toISOString();
    this.persist();
    this.onDidChangeEmitter.fire();
    return removed;
  }

  /**
   * What the conversation has read so far — the provenance its next turn starts
   * from. Resolved the way `recordTurn` resolves a session, so the turn is
   * seeded from the conversation it will be recorded into.
   */
  getProvenance(sessionId = this.activeSessionId): TurnProvenance {
    const session = this.getMutableSession(sessionId) ?? this.getMutableSession(this.activeSessionId);
    return session
      ? readConversationProvenance(session.provenance, session.entries.length > 0)
      : emptyTurnProvenance();
  }

  /**
   * Fold what a turn read into its conversation. Only ever raises it: a turn
   * starts from the conversation's provenance, so its own is never lower, and a
   * stale or partial value merged in cannot lower what is already recorded.
   */
  recordProvenance(sessionId: string | undefined, provenance: TurnProvenance): void {
    const session = this.getMutableSession(sessionId ?? this.activeSessionId) ?? this.getMutableSession(this.activeSessionId);
    if (!session) {
      return;
    }
    const before = readConversationProvenance(session.provenance, session.entries.length > 0);
    const after = raiseProvenance(before, provenance);
    if (JSON.stringify(after) === JSON.stringify(session.provenance)) {
      return;
    }
    session.provenance = after;
    this.persist();
  }

  getTranscript(sessionId = this.activeSessionId): SessionTranscriptEntry[] {
    return this.getSession(sessionId)?.entries ?? [];
  }

  appendMessage(
    role: 'user' | 'assistant',
    content: string,
    sessionId = this.activeSessionId,
    meta?: SessionTranscriptMetadata,
    options?: {
      /** Override the auto-detected classification. */
      classification?: SessionTranscriptEntry['classification'];
      /** Override the auto-detected relevance weight (0 = excluded from context). */
      relevanceWeight?: number;
    },
  ): string {
    const session = this.resolveTargetSession(sessionId);

    let classification: SessionTranscriptEntry['classification'];
    let relevanceWeight: number;

    if (options?.classification !== undefined || options?.relevanceWeight !== undefined) {
      // Caller explicitly controls classification — skip auto-detection.
      classification = options.classification ?? 'irrelevant';
      relevanceWeight = options.relevanceWeight ?? 0;
    } else {
      // Auto-classify based on content patterns.
      //
      // Auto-detection labels; it never erases. A weight of 0 removes an entry
      // from every future context build permanently, and `buildContext` filters
      // on `> 0` — so the `/irrelevant|nonsense|ignore this/` branch could delete
      // a user's own turn from the conversation on a substring match. "Ignore
      // this bit of the diff" is an ordinary thing to type, and its cost was
      // that the turn ceased to exist. Only an explicit caller may set 0 (the
      // Memory tree does, deliberately, in the branch above).
      //
      // The weights below no longer decide *order* either — `buildContext` sorts
      // chronologically and uses weight solely as an inclusion filter — so these
      // now serve as classification metadata rather than as a ranking signal.
      classification = 'intent';
      relevanceWeight = 1;
      if (role === 'assistant' && content.match(/billing|quota|model usage|insufficient credits|subscription/i)) {
        classification = 'system';
        relevanceWeight = 0.1;
      } else if (role === 'assistant' && content.match(/error|failed|exception|not found|invalid/i)) {
        classification = 'error';
        relevanceWeight = 0.2;
      } else if (role === 'assistant' && content.match(/irrelevant|nonsense|ignore this/i)) {
        classification = 'irrelevant';
        relevanceWeight = 0.1;
      } else if (role === 'assistant') {
        classification = 'answer';
        relevanceWeight = 1;
      }
    }

    const entry: SessionTranscriptEntry = {
      id: recordId('msg'),
      role,
      content,
      timestamp: new Date().toISOString(),
      ...(meta ? { meta: cloneMetadata(meta) } : {}),
      classification,
      relevanceWeight,
    };
    session.entries.push(entry);
    advanceRevision(session);
    touchSession(session, content, role);
    this.persist();
    this.onDidChangeEmitter.fire();
    return entry.id;
  }

  updateMessage(
    entryId: string,
    content: string,
    sessionId = this.activeSessionId,
    meta?: SessionTranscriptMetadata,
  ): void {
    const session = this.getMutableSession(sessionId);
    if (!session) {
      return;
    }

    const entry = session.entries.find(item => item.id === entryId);
    if (!entry) {
      return;
    }

    entry.content = content;
    if (meta) {
      entry.meta = cloneMetadata(meta);
    }
    advanceRevision(session);
    touchSession(session, content, entry.role);
    this.persist();
    this.onDidChangeEmitter.fire();
  }

  recordTurn(
    user: string,
    assistant: string,
    sessionId = this.activeSessionId,
    assistantMeta?: SessionTranscriptMetadata,
    options?: { assistantClassification?: SessionTranscriptEntry['classification'] },
  ): void {
    const trimmedUser = user.trim();
    const trimmedAssistant = assistant.trim();
    if (!trimmedUser) {
      console.warn('[AtlasMind] Skipping transcript write because the user message was empty.');
      return;
    }

    this.appendMessage('user', trimmedUser, sessionId);

    // An empty answer used to drop the **user's** message too, which is the wrong
    // half to lose: the operator can see they typed it, so a transcript that
    // disagrees is the transcript being wrong.
    //
    // Weight 0 is deliberate and is the one case that earns it: the placeholder
    // is a record for whoever reads the transcript, not context for a later
    // prompt. `buildContext` filters on `> 0`, so this is what keeps "AtlasMind
    // returned no reply" out of the next model call while leaving the user's own
    // message — auto-weighted 1 — exactly where it belongs.
    if (!trimmedAssistant) {
      console.warn('[AtlasMind] Recording an empty assistant response as a placeholder turn.');
      this.appendMessage(
        'assistant',
        '_AtlasMind returned no reply for this turn. Your message was kept so the conversation stays complete._',
        sessionId,
        assistantMeta,
        { classification: 'system', relevanceWeight: 0 },
      );
      return;
    }

    this.appendMessage(
      'assistant',
      trimmedAssistant,
      sessionId,
      assistantMeta,
      // Classification is auto-detected from content unless the caller knows
      // better. An error turn does — it should not depend on whether the
      // provider's message happens to contain the word "failed".
      options?.assistantClassification
        ? {
          classification: options.assistantClassification,
          relevanceWeight: options.assistantClassification === 'system' ? 0.1 : 0.2,
        }
        : undefined,
    );
  }

  setAssistantVote(
    entryId: string,
    vote: SessionAssistantVote | undefined,
    sessionId = this.activeSessionId,
  ): boolean {
    const session = this.getMutableSession(sessionId);
    if (!session) {
      return false;
    }

    const entry = session.entries.find(item => item.id === entryId);
    if (!entry || entry.role !== 'assistant') {
      return false;
    }

    const currentVote = entry.meta?.userVote;
    if (currentVote === vote) {
      return false;
    }

    entry.meta = entry.meta ? cloneMetadata(entry.meta) : {};
    if (vote) {
      entry.meta.userVote = vote;
      entry.meta.votedAt = new Date().toISOString();
    } else {
      delete entry.meta.userVote;
      delete entry.meta.votedAt;
    }

    touchSession(session, entry.content, entry.role);
    this.persist();
    this.onDidChangeEmitter.fire();
    return true;
  }

  getModelFeedbackSummary(): SessionModelFeedbackSummary {
    const summary: SessionModelFeedbackSummary = {};

    for (const session of this.sessions) {
      for (const entry of session.entries) {
        if (entry.role !== 'assistant' || !entry.meta?.modelUsed || !entry.meta.userVote) {
          continue;
        }

        const bucket = summary[entry.meta.modelUsed] ?? { upVotes: 0, downVotes: 0 };
        if (entry.meta.userVote === 'up') {
          bucket.upVotes += 1;
        } else {
          bucket.downVotes += 1;
        }
        summary[entry.meta.modelUsed] = bucket;
      }
    }

    return summary;
  }

  buildContext(options?: { maxTurns?: number; maxChars?: number; sessionId?: string }): string {
    const sessionId = options?.sessionId ?? this.activeSessionId;
    const maxTurns = normalizeLimit(options?.maxTurns, 6, 1, 20);
    const maxChars = normalizeLimit(options?.maxChars, 2500, 400, 12000);

    // `relevanceWeight` filters. It does **not** order.
    //
    // This used to sort by weight descending with *ascending* timestamp as the
    // tiebreak and then slice from the front — so with every ordinary turn at
    // weight 1 the tiebreak decided everything, and the slice kept the OLDEST
    // entries. Past ~6 turns the carried context froze on the opening of the
    // conversation and the turn the user had just had was never in it. Raising
    // the limits bought more old turns; it could not buy recent ones.
    //
    // It also emitted whatever survived in weight order, so a demoted reply came
    // out after later turns and the model was handed a conversation out of
    // sequence.
    const entries = this.getTranscript(sessionId)
      .filter(entry => entry.content.trim().length > 0 && (entry.relevanceWeight ?? 1) > 0)
      .sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    // Take from the END — the most recent turns — then render oldest-first so the
    // model reads the exchange in the order it happened.
    const selected = entries.slice(-(maxTurns * 2));
    if (selected.length === 0) {
      return '';
    }

    // Spend the character budget newest-first for the same reason, then restore
    // chronological order for output. Walking oldest-first would let the earliest
    // turns exhaust the budget and reintroduce the defect one layer down.
    const chosen: SessionTranscriptEntry[] = [];
    let remainingChars = maxChars;

    for (let index = selected.length - 1; index >= 0; index--) {
      const entry = selected[index]!;
      if (remainingChars <= 0) {
        break;
      }
      const block = renderTranscriptBlock(entry);
      if (block.length > remainingChars) {
        // Keep a truncated form of the most recent turn rather than dropping it:
        // an empty context is worse than a clipped one, and this only triggers
        // when a single turn is larger than the whole budget.
        if (chosen.length === 0) {
          chosen.push(entry);
        }
        break;
      }
      chosen.push(entry);
      remainingChars -= block.length + 2;
    }

    chosen.reverse();

    const blocks: string[] = [];
    let budget = maxChars;
    for (const entry of chosen) {
      const block = renderTranscriptBlock(entry);
      if (block.length > budget) {
        blocks.push(truncate(block, budget));
        break;
      }
      blocks.push(block);
      budget -= block.length + 2;
    }
    return blocks.join('\n\n');
  }

  private ensureActiveSession(): SessionConversationRecord {
    const existing = this.getMutableSession(this.activeSessionId);
    if (existing) {
      return existing;
    }

    const session = createSessionRecord();
    this.sessions.unshift(session);
    this.activeSessionId = session.id;
    this.pruneSessions();
    this.persist();
    this.onDidChangeEmitter.fire();
    return session;
  }

  private resolveTargetSession(sessionId: string): SessionConversationRecord {
    const existing = this.getMutableSession(sessionId);
    if (existing) {
      return existing;
    }

    if (sessionId !== this.activeSessionId) {
      console.warn(`[AtlasMind] Chat session "${sessionId}" was not found. Falling back to the active session.`);
    }

    return this.ensureActiveSession();
  }

  private getMutableSession(sessionId: string): SessionConversationRecord | undefined {
    return this.sessions.find(session => session.id === sessionId);
  }

  private restoreState(): PersistedState {
    const fallback = createSessionRecord();
    const raw = this.state?.get<unknown>(STORAGE_KEY);
    if (!isPersistedState(raw)) {
      return { activeSessionId: fallback.id, sessions: [fallback], folders: [] };
    }

    const folders = Array.isArray(raw.folders)
      ? raw.folders.map(cloneFolder)
      : [];
    const sessions = raw.sessions.map(cloneSession);
    for (const session of sessions) {
      if (session.folderId && !folders.some(folder => folder.id === session.folderId)) {
        delete session.folderId;
      }
    }
    if (sessions.length === 0) {
      return { activeSessionId: fallback.id, sessions: [fallback], folders };
    }

    const activeSessionId = sessions.some(session => session.id === raw.activeSessionId)
      ? raw.activeSessionId
      : sessions[0].id;
    return { activeSessionId, sessions, folders };
  }

  private pruneSessions(): void {
    this.sessions = this.sessions
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, MAX_STORED_SESSIONS);
  }

  private persist(): void {
    try {
      const pendingWrite = this.state?.update(STORAGE_KEY, {
        activeSessionId: this.activeSessionId,
        sessions: this.sessions.map(cloneSession),
        folders: this.folders.map(cloneFolder),
      } satisfies PersistedState);

      if (pendingWrite) {
        void Promise.resolve(pendingWrite).catch((error: unknown) => {
          console.error('[AtlasMind] Failed to persist chat sessions.', error);
        });
      }
    } catch (error) {
      console.error('[AtlasMind] Failed to persist chat sessions.', error);
    }
  }
}

function createSessionRecord(title?: string): SessionConversationRecord {
  const timestamp = new Date().toISOString();
  return {
    id: recordId('chat'),
    title: title && title.length > 0 ? title : DEFAULT_SESSION_TITLE,
    createdAt: timestamp,
    updatedAt: timestamp,
    revision: 0,
    entries: [],
    provenance: emptyTurnProvenance(),
  };
}

function createSessionFolderRecord(name: string): SessionFolderRecord {
  const timestamp = new Date().toISOString();
  return {
    id: recordId('folder'),
    name,
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function touchSession(session: SessionConversationRecord, content: string, role: 'user' | 'assistant'): void {
  session.updatedAt = new Date().toISOString();
  if (role === 'user' && session.title === DEFAULT_SESSION_TITLE && content.trim().length > 0) {
    session.title = truncate(content.trim(), 48);
  }
}

function advanceRevision(session: SessionConversationRecord): void {
  session.revision += 1;
}

function touchFolder(folderId: string, folders: SessionFolderRecord[]): void {
  const folder = folders.find(candidate => candidate.id === folderId);
  if (folder) {
    folder.updatedAt = new Date().toISOString();
  }
}

function buildPreview(session: SessionConversationRecord): string {
  const last = [...session.entries].reverse().find(entry => entry.content.trim().length > 0);
  if (!last) {
    return 'No messages yet';
  }
  return truncate(last.content.trim(), 72);
}

function cloneSession(session: SessionConversationRecord): SessionConversationRecord {
  return {
    ...session,
    // Sessions written before revisioned context shipped are the initial
    // revision. Their unversioned derived bundles are rejected independently.
    revision: normalizeRevision((session as { revision?: unknown }).revision),
    entries: session.entries.map(entry => ({
      ...entry,
      ...(entry.meta ? { meta: cloneMetadata(entry.meta) } : {}),
    })),
    // Read, never trusted: a stored value that cannot be read is third-party,
    // and a session written before this was kept — history, no record — is too.
    // Deliberately not part of `isSessionConversationRecord`: that check
    // rejects the whole store on one bad record, and a malformed provenance
    // should cost one conversation its clean state, not everyone their history.
    provenance: readConversationProvenance(
      (session as { provenance?: unknown }).provenance,
      session.entries.length > 0,
    ),
  };
}

function cloneFolder(folder: SessionFolderRecord): SessionFolderRecord {
  return { ...folder };
}

function cloneMetadata(metadata: SessionTranscriptMetadata): SessionTranscriptMetadata {
  return {
    ...metadata,
    ...(metadata.thoughtSummary
      ? {
        thoughtSummary: {
          ...metadata.thoughtSummary,
          bullets: [...metadata.thoughtSummary.bullets],
        },
      }
      : {}),
    ...(metadata.suggestedFollowups
      ? { suggestedFollowups: metadata.suggestedFollowups.map(item => ({ ...item })) }
      : {}),
    ...(metadata.quickReplies
      ? { quickReplies: metadata.quickReplies.map(item => ({ ...item })) }
      : {}),
    ...(metadata.composerPrefills
      ? { composerPrefills: metadata.composerPrefills.map(item => ({ ...item })) }
      : {}),
    ...(metadata.timelineNotes
      ? { timelineNotes: metadata.timelineNotes.map(item => ({ ...item })) }
      : {}),
    ...(metadata.discoveredResources
      ? { discoveredResources: metadata.discoveredResources.map(item => ({ ...item })) }
      : {}),
    ...(metadata.toolGrantSuggestions
      ? { toolGrantSuggestions: metadata.toolGrantSuggestions.map(item => ({ ...item, matchedTools: [...item.matchedTools] })) }
      : {}),
    ...(metadata.promptAttachments
      ? { promptAttachments: metadata.promptAttachments.map(item => ({ ...item })) }
      : {}),
    ...(metadata.policies
      ? { policies: metadata.policies.map(item => ({ ...item })) }
      : {}),
  };
}

function isPersistedState(value: unknown): value is PersistedState {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['activeSessionId'] === 'string'
    && Array.isArray(candidate['sessions'])
    && (candidate['folders'] === undefined || (Array.isArray(candidate['folders']) && candidate['folders'].every(isSessionFolderRecord)))
    && candidate['sessions'].every(isSessionConversationRecord);
}

function isSessionConversationRecord(value: unknown): value is SessionConversationRecord {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['id'] === 'string'
    && typeof candidate['title'] === 'string'
    && typeof candidate['createdAt'] === 'string'
    && typeof candidate['updatedAt'] === 'string'
    && (candidate['revision'] === undefined || normalizeRevision(candidate['revision']) === candidate['revision'])
    && (candidate['archivedAt'] === undefined || typeof candidate['archivedAt'] === 'string')
    && (candidate['folderId'] === undefined || typeof candidate['folderId'] === 'string')
    && Array.isArray(candidate['entries'])
    && candidate['entries'].every(isSessionTranscriptEntry);
}

function normalizeRevision(value: unknown): number {
  return Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : 0;
}

function isSessionFolderRecord(value: unknown): value is SessionFolderRecord {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['id'] === 'string'
    && typeof candidate['name'] === 'string'
    && typeof candidate['createdAt'] === 'string'
    && typeof candidate['updatedAt'] === 'string';
}

function isSessionTranscriptEntry(value: unknown): value is SessionTranscriptEntry {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['id'] === 'string'
    && (candidate['role'] === 'user' || candidate['role'] === 'assistant')
    && typeof candidate['content'] === 'string'
    && typeof candidate['timestamp'] === 'string'
    && (candidate['meta'] === undefined || isSessionTranscriptMetadata(candidate['meta']));
}

function isSessionTranscriptMetadata(value: unknown): value is SessionTranscriptMetadata {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return (candidate['modelUsed'] === undefined || typeof candidate['modelUsed'] === 'string')
    && (candidate['userVote'] === undefined || candidate['userVote'] === 'up' || candidate['userVote'] === 'down')
    && (candidate['votedAt'] === undefined || typeof candidate['votedAt'] === 'string')
    && (candidate['followupQuestion'] === undefined || typeof candidate['followupQuestion'] === 'string')
    && (candidate['untrustedContentNote'] === undefined || typeof candidate['untrustedContentNote'] === 'string')
    && (candidate['iterationLimitHit'] === undefined || typeof candidate['iterationLimitHit'] === 'boolean')
    && (candidate['suggestedIterationLimit'] === undefined || typeof candidate['suggestedIterationLimit'] === 'number')
    && (candidate['suggestedToolCallsPerTurnLimit'] === undefined || typeof candidate['suggestedToolCallsPerTurnLimit'] === 'number')
    && (candidate['thoughtSummary'] === undefined || isSessionThoughtSummary(candidate['thoughtSummary']))
    && (candidate['suggestedFollowups'] === undefined || (Array.isArray(candidate['suggestedFollowups']) && candidate['suggestedFollowups'].every(isSessionSuggestedFollowup)))
    && (candidate['quickReplies'] === undefined || (Array.isArray(candidate['quickReplies']) && candidate['quickReplies'].every(isSessionSuggestedFollowup)))
    && (candidate['projectRunProposal'] === undefined || isSessionProjectRunProposal(candidate['projectRunProposal']))
    && (candidate['composerPrefills'] === undefined || (Array.isArray(candidate['composerPrefills']) && candidate['composerPrefills'].every(isSessionComposerPrefill)))
    && (candidate['timelineNotes'] === undefined || (Array.isArray(candidate['timelineNotes']) && candidate['timelineNotes'].every(isSessionTimelineNote)))
    && (candidate['promptAttachments'] === undefined || (Array.isArray(candidate['promptAttachments']) && candidate['promptAttachments'].every(isSessionPromptAttachment)))
    && (candidate['policies'] === undefined || (Array.isArray(candidate['policies']) && candidate['policies'].every(isSessionPolicySnapshot)))
    && (candidate['discoveredResources'] === undefined || (Array.isArray(candidate['discoveredResources']) && candidate['discoveredResources'].every(isSessionDiscoveredResource)))
    && (candidate['toolGrantSuggestions'] === undefined || (Array.isArray(candidate['toolGrantSuggestions']) && candidate['toolGrantSuggestions'].every(isSessionToolGrantSuggestion)));
}

export function isSessionToolGrantSuggestion(value: unknown): value is SessionToolGrantSuggestion {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate['key'] === 'string'
    && (candidate['kind'] === 'mcp-server' || candidate['kind'] === 'skill')
    && typeof candidate['label'] === 'string'
    && (candidate['reason'] === 'named' || candidate['reason'] === 'matched')
    && typeof candidate['toolCount'] === 'number'
    && Array.isArray(candidate['matchedTools'])
    && candidate['matchedTools'].every(item => typeof item === 'string')
    && (candidate['switchedOff'] === undefined || typeof candidate['switchedOff'] === 'boolean');
}

function isSessionDiscoveredResource(value: unknown): value is SessionDiscoveredResource {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate['identifier'] === 'string'
    && typeof candidate['displayName'] === 'string'
    && typeof candidate['type'] === 'string'
    && typeof candidate['sourceName'] === 'string'
    && (candidate['score'] === undefined || typeof candidate['score'] === 'number');
}

function isSessionThoughtSummary(value: unknown): value is SessionThoughtSummary {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['label'] === 'string'
    && typeof candidate['summary'] === 'string'
    && Array.isArray(candidate['bullets'])
    && candidate['bullets'].every(item => typeof item === 'string')
    && (candidate['status'] === undefined || ['verified', 'blocked', 'missing', 'not-applicable'].includes(String(candidate['status'])))
    && (candidate['statusLabel'] === undefined || typeof candidate['statusLabel'] === 'string');
}

function isSessionSuggestedFollowup(value: unknown): value is SessionSuggestedFollowup {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['label'] === 'string'
    && typeof candidate['prompt'] === 'string'
    && (candidate['description'] === undefined || typeof candidate['description'] === 'string');
}

function isSessionComposerPrefill(value: unknown): value is SessionComposerPrefill {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['label'] === 'string'
    && typeof candidate['template'] === 'string'
    && (candidate['description'] === undefined || typeof candidate['description'] === 'string')
    && (candidate['cursorOffset'] === undefined || typeof candidate['cursorOffset'] === 'number');
}

function isSessionTimelineNote(value: unknown): value is SessionTimelineNote {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['label'] === 'string'
    && typeof candidate['summary'] === 'string'
    && (candidate['tone'] === undefined || ['info', 'warning', 'success'].includes(String(candidate['tone'])));
}

function isSessionPromptAttachment(value: unknown): value is SessionPromptAttachment {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['label'] === 'string'
    && typeof candidate['kind'] === 'string'
    && typeof candidate['source'] === 'string'
    && (candidate['mimeType'] === undefined || typeof candidate['mimeType'] === 'string')
    && (candidate['previewDataUri'] === undefined || typeof candidate['previewDataUri'] === 'string')
    && (candidate['previewUri'] === undefined || typeof candidate['previewUri'] === 'string');
}

function isSessionPolicySnapshot(value: unknown): value is SessionPolicySnapshot {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  return typeof candidate['source'] === 'string'
    && typeof candidate['label'] === 'string'
    && typeof candidate['summary'] === 'string';
}

/**
 * One transcript entry as the model sees it.
 *
 * Shared so the pass that *measures* a turn against the character budget and the
 * pass that *renders* it cannot disagree about its length — a divergence there
 * would silently overspend the budget.
 */
function renderTranscriptBlock(entry: SessionTranscriptEntry): string {
  const speaker = entry.role === 'user' ? 'User' : 'Assistant';
  return `${speaker}: ${truncate(entry.content, entry.role === 'user' ? 500 : 700)}`;
}

function normalizeLimit(value: number | undefined, fallback: number, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(max, Math.max(min, Math.floor(value)));
}

function truncate(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  if (maxChars <= 1) {
    return value.slice(0, maxChars);
  }
  return value.slice(0, maxChars - 1) + '…';
}

export function deriveProjectRunTitle(goal: string): string {
  const normalized = goal.replace(/\s+/g, ' ').trim();
  if (!normalized) {
    return 'Project Run';
  }

  return truncate(normalized, 64);
}

function normalizeSessionTitle(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function normalizeFolderName(value: string): string | undefined {
  const trimmed = value.trim().replace(/\s+/g, ' ');
  return trimmed.length > 0 ? trimmed : undefined;
}

function isSessionProjectRunProposal(value: unknown): value is SessionProjectRunProposal {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const candidate = value as Record<string, unknown>;
  return typeof candidate['goal'] === 'string'
    && candidate['goal'].trim().length > 0
    && candidate['goal'].length <= 4_000
    && (
      candidate['status'] === 'pending'
      || candidate['status'] === 'started'
      || candidate['status'] === 'saved'
      || candidate['status'] === 'cancelled'
    );
}
