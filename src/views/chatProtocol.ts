// Node-free chat webview protocol: the message union exchanged between the chat
// webview front-end and its host, plus the runtime validators.
//
// This module MUST stay free of Node built-ins and `vscode` runtime imports so it
// can be bundled into the browser (web extension host) build and shared by the
// remote-control transport. See docs/remote-control.md.
import type { ToolApprovalDecision, ProjectRunReviewDecision } from '../types.js';

export type ComposerSendMode = 'send' | 'steer' | 'new-chat' | 'new-session' | 'new-loop';

export type PersistentComposerSendMode = Extract<ComposerSendMode, 'send' | 'steer'>;

/** A single choice in an in-chat Mission Loop decision card. */
export interface LoopDecisionOption {
  id: string;
  label: string;
  kind?: 'primary' | 'danger' | 'default';
}

/**
 * An in-chat decision the running Mission Loop is waiting on (checkpoint approval
 * or a recoverable-block recovery). Rendered as buttons at the base of the chat
 * surface — never an OS modal — and resolved by a `resolveLoopDecision` message.
 */
export interface LoopDecisionRequest {
  id: string;
  title: string;
  detail: string;
  options: LoopDecisionOption[];
}

export type ChatPanelImportedItem =
  | { transport: 'workspace-path'; value: string }
  | { transport: 'url'; value: string }
  | { transport: 'inline-file'; name: string; mimeType?: string; dataBase64: string };

export type ChatPanelMessage =
  | { type: 'ready' }
  | { type: 'submitPrompt'; payload: { prompt: string; mode: ComposerSendMode } }
  | { type: 'installDiscoveredResource'; payload: { identifier: string } }
  /**
   * A chip under a reply: grant an installed tool to chat at one scope. The
   * host applies only a key it finds on that reply's own suggestions, and
   * re-resolves it against the live registries before granting anything.
   */
  | { type: 'grantToolAccess'; payload: { entryId: string; key: string; scope: 'session' | 'project' | 'global' } }
  | { type: 'resolveLoopDecision'; payload: { id: string; choice: string } }
  | { type: 'resolveProjectRunProposal'; payload: { entryId: string; decision: 'start' | 'save' | 'cancel' } }
  | { type: 'stopPrompt' }
  | { type: 'voteAssistantMessage'; payload: { entryId: string; vote: 'up' | 'down' | 'clear' } }
  | { type: 'resolveToolApproval'; payload: { requestId: string; decision: ToolApprovalDecision } }
  | { type: 'clearConversation' }
  | { type: 'copyTranscript' }
  | { type: 'saveTranscript' }
  | { type: 'createSession' }
  | { type: 'archiveSession'; payload: string }
  | { type: 'selectSession'; payload: string }
  | { type: 'deleteSession'; payload: string }
  | { type: 'openProjectRun'; payload: string }
  /** Opens the Run Center focused on a run. Two webview buttons posted this before it existed here. */
  | { type: 'openProjectRunCenter'; payload: string }
  | { type: 'reviewRunFile'; payload: { runId: string; relativePath: string; decision: Exclude<ProjectRunReviewDecision, 'pending'> } }
  | { type: 'reviewRunAll'; payload: { runId: string; decision: Exclude<ProjectRunReviewDecision, 'pending'> } }
  | { type: 'openRunReviewFile'; payload: { runId: string; relativePath: string } }
  /**
   * A file path a reply linked to, optionally carrying a `#L12` or `:12` line
   * anchor. The webview supplies the text the model wrote and nothing else; the
   * host resolves it against the workspace root and refuses anything outside.
   */
  | { type: 'openFileReference'; payload: string }
  | { type: 'pickAttachments' }
  | { type: 'attachOpenFile'; payload: string }
  | { type: 'attachOpenFiles' }
  /**
   * Payload-less on purpose: the host reads the live editor selection and the
   * live diagnostics itself. The webview names no file, no range and no
   * problem — the strongest form of the rule that it supplies data and never a
   * target.
   */
  /**
   * Typeahead lookup for `@`-mentions. Carries only what was typed; the host
   * decides what to search and answers with workspace-relative paths.
   */
  | { type: 'queryFileMentions'; payload: { query: string } }
  /**
   * Pin the routed model, or clear the pin. The host validates the id against
   * the list it published, so a crafted message can name nothing it did not
   * already offer.
   */
  | { type: 'setModelOverride'; payload: { modelId: string | null; scope: 'turn' | 'session' } }
  /**
   * Rewind to a message and continue from it. `editMessage` replaces a prompt of
   * the operator's and re-runs it; `regenerateMessage` re-runs the prompt that
   * produced a given reply. Both discard everything after that point, which is
   * why both are confirmed at the call site.
   */
  | { type: 'editMessage'; payload: { entryId: string; content: string } }
  | { type: 'regenerateMessage'; payload: { entryId: string } }
  /**
   * Restore the files a turn changed. Carries the transcript entry, never the
   * task id: the host looks that up, so the webview cannot name a checkpoint
   * belonging to some other turn.
   */
  /** One recorded utterance, WAV as base64. Capped well below anything that would stall the host. */
  | { type: 'transcribeAudio'; payload: { dataBase64: string } }
  | { type: 'restoreCheckpoint'; payload: { entryId: string } }
  | { type: 'renameSession'; payload: { sessionId: string; title: string } }
  /**
   * Search every stored session, not just the open one. Replaces the dead
   * host-side single-session search removed in 0.327.1 — that one was never
   * called, because the working in-session search is client-side.
   */
  | { type: 'searchAllSessions'; payload: { query: string } }
  | { type: 'attachEditorSelection' }
  | { type: 'attachProblems' }
  | { type: 'removeAttachment'; payload: string }
  | { type: 'clearAttachments' }
  | { type: 'addDroppedItems'; payload: string[] }
  | { type: 'ingestPromptMedia'; payload: { items: ChatPanelImportedItem[] } }
  | { type: 'continueExecution'; payload: { entryId: string } }
  | { type: 'cancelExecution'; payload: { entryId: string } }
  | { type: 'raiseIterationLimitPermanent'; payload: { entryId: string; value: number } }
  | { type: 'raiseIterationLimitTemporary'; payload: { entryId: string; value: number } }
  | { type: 'raiseToolCallsPerTurnLimitPermanent'; payload: { entryId: string; value: number } }
  | { type: 'raiseToolCallsPerTurnLimitTemporary'; payload: { entryId: string; value: number } }
  | { type: 'saveFontScale'; payload: number }
  /**
   * Carry fewer earlier turns into the next message.
   *
   * A request for the *next* turn, never a rewrite of one that has run, and
   * never able to raise the operator's configured limit — see
   * `resolveCarriedTurns`.
   */
  | { type: 'setCarriedTurns'; payload: number }
  | { type: 'selectApprovalMode' }
  | { type: 'importSessionContext'; payload: string }
  | { type: 'deleteMessage'; payload: string }
  | { type: 'sendToTerminal'; payload: { code: string } }
  /**
   * Code-block actions. The payload carries the code text rather than a block
   * reference, following `sendToTerminal`: the transcript re-renders while a
   * turn streams, so any index the webview held could name a different block by
   * the time the host read it. The webview still names no command — the host
   * decides what each action does.
   */
  | { type: 'insertCodeAtCursor'; payload: { code: string } }
  | { type: 'createFileFromCode'; payload: { code: string; language?: string } }
  | { type: 'applyCodeToFile'; payload: { code: string } }
  | { type: 'syncAiInstructions' }
  | { type: 'dismissAiInstructionNudge' }
  | { type: 'openSettings' }
  | { type: 'openProjectDashboard' };

export function getStatusDrivenComposerMode(isBusy: boolean): PersistentComposerSendMode {
  return isBusy ? 'steer' : 'send';
}

export function isOneShotComposerMode(mode: ComposerSendMode | undefined): mode is Extract<ComposerSendMode, 'new-chat' | 'new-session' | 'new-loop'> {
  return mode === 'new-chat' || mode === 'new-session' || mode === 'new-loop';
}

export function isComposerSendMode(value: unknown): value is ComposerSendMode {
  return value === 'send' || value === 'steer' || value === 'new-chat' || value === 'new-session' || value === 'new-loop';
}

export function isAssistantVoteMessage(value: unknown): value is 'up' | 'down' | 'clear' {
  return value === 'up' || value === 'down' || value === 'clear';
}

export function isToolApprovalDecision(value: unknown): value is ToolApprovalDecision {
  return value === 'allow-once'
    || value === 'allow-category'
    || value === 'bypass-task'
    || value === 'autopilot'
    || value === 'acknowledge-source'
    || value === 'deny';
}

export function isRunReviewDecision(value: unknown): value is Exclude<ProjectRunReviewDecision, 'pending'> {
  return value === 'accepted' || value === 'dismissed';
}

export function isChatPanelImportedItem(value: unknown): value is ChatPanelImportedItem {
  if (typeof value !== 'object' || value === null) {
    return false;
  }

  const candidate = value as Record<string, unknown>;
  if (candidate['transport'] === 'workspace-path' || candidate['transport'] === 'url') {
    return typeof candidate['value'] === 'string';
  }

  if (candidate['transport'] === 'inline-file') {
    return typeof candidate['name'] === 'string'
      && (candidate['mimeType'] === undefined || typeof candidate['mimeType'] === 'string')
      && typeof candidate['dataBase64'] === 'string'
      && candidate['dataBase64'].trim().length > 0;
  }

  return false;
}

/**
 * A code payload the host will act on: non-empty, and bounded well above any
 * plausible answer while staying far below anything that would stall the host
 * on a hostile message.
 */
const MAX_CODE_PAYLOAD_CHARS = 200_000;

function isBoundedCodePayload(payload: unknown): boolean {
  if (typeof payload !== 'object' || payload === null) {
    return false;
  }
  const code = (payload as { code?: unknown }).code;
  return typeof code === 'string' && code.length > 0 && code.length <= MAX_CODE_PAYLOAD_CHARS;
}

export function isChatPanelMessage(value: unknown): value is ChatPanelMessage {
  if (typeof value !== 'object' || value === null || !('type' in value)) {
    return false;
  }

  const message = value as { type?: unknown; payload?: unknown };
  if (
    message.type === 'ready'
    || message.type === 'clearConversation'
    || message.type === 'copyTranscript'
    || message.type === 'saveTranscript'
    || message.type === 'createSession'
    || message.type === 'stopPrompt'
    || message.type === 'pickAttachments'
    || message.type === 'attachOpenFiles'
    || message.type === 'attachEditorSelection'
    || message.type === 'attachProblems'
    || message.type === 'clearAttachments'
    || message.type === 'selectApprovalMode'
    || message.type === 'syncAiInstructions'
    || message.type === 'dismissAiInstructionNudge'
    || message.type === 'openSettings'
    || message.type === 'openProjectDashboard'
  ) {
    return true;
  }

  if (message.type === 'installDiscoveredResource') {
    // An identifier and nothing else: the host looks it up in its own search
    // results, so a crafted message can name a resource but never describe one.
    const identifier = typeof message.payload === 'object' && message.payload !== null
      ? (message.payload as { identifier?: unknown }).identifier
      : undefined;
    return typeof identifier === 'string' && identifier.length > 0 && identifier.length <= 512;
  }

  if (message.type === 'grantToolAccess') {
    // Names only, each bounded: which reply, which offered key, which scope.
    // Whether that key was offered on that reply is the host's check.
    if (typeof message.payload !== 'object' || message.payload === null) {
      return false;
    }
    const payload = message.payload as { entryId?: unknown; key?: unknown; scope?: unknown };
    return typeof payload.entryId === 'string' && payload.entryId.length > 0 && payload.entryId.length <= 200
      && typeof payload.key === 'string' && payload.key.length > 0 && payload.key.length <= 220
      && (payload.scope === 'session' || payload.scope === 'project' || payload.scope === 'global');
  }

  if (message.type === 'submitPrompt') {
    return typeof message.payload === 'object'
      && message.payload !== null
      && typeof (message.payload as { prompt?: unknown }).prompt === 'string'
      && isComposerSendMode((message.payload as { mode?: unknown }).mode);
  }

  if (message.type === 'voteAssistantMessage') {
    return typeof message.payload === 'object'
      && message.payload !== null
      && typeof (message.payload as { entryId?: unknown }).entryId === 'string'
      && isAssistantVoteMessage((message.payload as { vote?: unknown }).vote);
  }

  if (message.type === 'resolveToolApproval') {
    return typeof message.payload === 'object'
      && message.payload !== null
      && typeof (message.payload as { requestId?: unknown }).requestId === 'string'
      && isToolApprovalDecision((message.payload as { decision?: unknown }).decision);
  }

  if (message.type === 'resolveLoopDecision') {
    return typeof message.payload === 'object'
      && message.payload !== null
      && typeof (message.payload as { id?: unknown }).id === 'string'
      && typeof (message.payload as { choice?: unknown }).choice === 'string';
  }

  if (message.type === 'resolveProjectRunProposal') {
    const payload = message.payload as { entryId?: unknown; decision?: unknown } | undefined;
    return typeof payload === 'object'
      && payload !== null
      && typeof payload.entryId === 'string'
      && (payload.decision === 'start' || payload.decision === 'save' || payload.decision === 'cancel');
  }

  if (message.type === 'reviewRunFile') {
    return typeof message.payload === 'object'
      && message.payload !== null
      && typeof (message.payload as { runId?: unknown }).runId === 'string'
      && typeof (message.payload as { relativePath?: unknown }).relativePath === 'string'
      && isRunReviewDecision((message.payload as { decision?: unknown }).decision);
  }

  if (message.type === 'reviewRunAll') {
    return typeof message.payload === 'object'
      && message.payload !== null
      && typeof (message.payload as { runId?: unknown }).runId === 'string'
      && isRunReviewDecision((message.payload as { decision?: unknown }).decision);
  }

  if (message.type === 'openRunReviewFile') {
    return typeof message.payload === 'object'
      && message.payload !== null
      && typeof (message.payload as { runId?: unknown }).runId === 'string'
      && typeof (message.payload as { relativePath?: unknown }).relativePath === 'string';
  }

  if (message.type === 'archiveSession') {
    return typeof message.payload === 'string';
  }

  if (message.type === 'addDroppedItems') {
    return Array.isArray(message.payload) && message.payload.every(item => typeof item === 'string');
  }

  if (message.type === 'ingestPromptMedia') {
    return typeof message.payload === 'object'
      && message.payload !== null
      && Array.isArray((message.payload as { items?: unknown }).items)
      && ((message.payload as { items?: unknown[] }).items ?? []).every(isChatPanelImportedItem);
  }

  if (message.type === 'continueExecution' || message.type === 'cancelExecution') {
    return typeof message.payload === 'object'
      && message.payload !== null
      && typeof (message.payload as { entryId?: unknown }).entryId === 'string';
  }

  if (
    message.type === 'raiseIterationLimitPermanent' ||
    message.type === 'raiseIterationLimitTemporary' ||
    message.type === 'raiseToolCallsPerTurnLimitPermanent' ||
    message.type === 'raiseToolCallsPerTurnLimitTemporary'
  ) {
    const payload = typeof message.payload === 'object' && message.payload !== null
      ? message.payload as { entryId?: unknown; value?: unknown }
      : undefined;
    const value = payload?.value;
    const max = message.type === 'raiseIterationLimitPermanent' || message.type === 'raiseIterationLimitTemporary'
      ? 50
      : 30;
    return payload !== undefined
      && typeof payload.entryId === 'string'
      && typeof value === 'number'
      && Number.isFinite(value)
      && Number.isInteger(value)
      && value >= 1
      && value <= max;
  }

  if (message.type === 'saveFontScale') {
    return typeof message.payload === 'number' && Number.isFinite(message.payload);
  }

  if (message.type === 'setCarriedTurns') {
    // Shape only; the value is clamped against the configured limit host-side,
    // so a stale panel can ask for something impossible and get the ceiling.
    return typeof message.payload === 'number' && Number.isFinite(message.payload);
  }

  if (message.type === 'transcribeAudio') {
    if (typeof message.payload !== 'object' || message.payload === null) {
      return false;
    }
    const data = (message.payload as { dataBase64?: unknown }).dataBase64;
    // ~6 MB of base64 is about three minutes at 16 kHz mono, which is far more
    // than a dictated prompt and far less than anything worth stalling on.
    return typeof data === 'string' && data.length > 0 && data.length <= 8_000_000
      && /^[A-Za-z0-9+/=]+$/.test(data);
  }

  if (message.type === 'restoreCheckpoint') {
    return typeof message.payload === 'object' && message.payload !== null
      && typeof (message.payload as { entryId?: unknown }).entryId === 'string'
      && (message.payload as { entryId: string }).entryId.length > 0;
  }

  if (message.type === 'editMessage') {
    if (typeof message.payload !== 'object' || message.payload === null) {
      return false;
    }
    const { entryId, content } = message.payload as { entryId?: unknown; content?: unknown };
    return typeof entryId === 'string' && entryId.length > 0
      && typeof content === 'string' && content.trim().length > 0 && content.length <= 100_000;
  }

  if (message.type === 'regenerateMessage') {
    return typeof message.payload === 'object' && message.payload !== null
      && typeof (message.payload as { entryId?: unknown }).entryId === 'string'
      && (message.payload as { entryId: string }).entryId.length > 0;
  }

  if (message.type === 'renameSession') {
    if (typeof message.payload !== 'object' || message.payload === null) {
      return false;
    }
    const { sessionId, title } = message.payload as { sessionId?: unknown; title?: unknown };
    return typeof sessionId === 'string' && sessionId.length > 0
      && typeof title === 'string' && title.trim().length > 0 && title.length <= 120;
  }

  if (message.type === 'searchAllSessions') {
    if (typeof message.payload !== 'object' || message.payload === null) {
      return false;
    }
    const query = (message.payload as { query?: unknown }).query;
    // Two characters minimum: a one-character query matches most of a transcript
    // and produces a result list nobody can use.
    return typeof query === 'string' && query.trim().length >= 2 && query.length <= 200;
  }

  if (message.type === 'setModelOverride') {
    if (typeof message.payload !== 'object' || message.payload === null) {
      return false;
    }
    const { modelId, scope } = message.payload as { modelId?: unknown; scope?: unknown };
    const idOk = modelId === null || (typeof modelId === 'string' && modelId.length > 0 && modelId.length <= 200);
    return idOk && (scope === 'turn' || scope === 'session');
  }

  if (message.type === 'queryFileMentions') {
    if (typeof message.payload !== 'object' || message.payload === null) {
      return false;
    }
    const query = (message.payload as { query?: unknown }).query;
    return typeof query === 'string' && query.length <= 200;
  }

  if (message.type === 'sendToTerminal'
    || message.type === 'insertCodeAtCursor'
    || message.type === 'applyCodeToFile') {
    return isBoundedCodePayload(message.payload);
  }

  if (message.type === 'createFileFromCode') {
    if (!isBoundedCodePayload(message.payload)) {
      return false;
    }
    const language = (message.payload as { language?: unknown }).language;
    return language === undefined || (typeof language === 'string' && language.length <= 40);
  }

  if (message.type === 'openFileReference') {
    // Bounded here rather than only at the resolver: the payload is markdown a
    // model wrote, so its length is not something the panel controls.
    return typeof message.payload === 'string'
      && message.payload.length > 0
      && message.payload.length <= 500;
  }

  return (message.type === 'selectSession'
    || message.type === 'deleteSession'
    || message.type === 'openProjectRun'
    || message.type === 'openProjectRunCenter'
    || message.type === 'attachOpenFile'
    || message.type === 'removeAttachment'
    || message.type === 'importSessionContext'
    || message.type === 'deleteMessage')
    && typeof message.payload === 'string';
}
