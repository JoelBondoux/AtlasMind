import { randomUUID } from 'node:crypto';
import { lstat, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { interceptDryRun } from './dryRunHost.js';

export const ROADMAP_SYNC_BLOCK = 'atlasmind:roadmap-sync';
export const ROADMAP_SYNC_CONFIG = 'sync.json';
const BACKLOG_BLOCK = 'atlasmind:roadmap-items';
const STATE_FILE = 'sync-state.json';
const ID = /^[a-z0-9][a-z0-9-]{0,79}$/;
const REPO = /^[\w.-]+\/[\w.-]+$/;
const ROW = /^- \[([ xX])\] (.+?)\s+<!-- rm:([a-z0-9][a-z0-9-]{0,79}) -->[ \t]*$/;
const MAX_FILE = 1_000_000;

interface Item {
  text: string;
  completed: boolean;
}
interface Mirror {
  path: string;
  items?: string[];
}
interface Manifest {
  files: Mirror[];
  issues: Array<{ id: string; number: number }>;
  repository?: string;
}
type IssueStatus = 'open' | 'completed' | 'not-planned';
export interface RoadmapIssueChange {
  id: string;
  number: number;
  before: IssueStatus;
  after: 'open' | 'completed';
}
export interface RoadmapIssueSync {
  repo(): Promise<string>;
  read(number: number): Promise<IssueStatus>;
  write(change: RoadmapIssueChange): Promise<void>;
}

interface FileSnapshot {
  path: string;
  raw: string | undefined;
}
interface RoadmapDocument extends FileSnapshot {
  raw: string;
  items: Map<string, Item>;
  start: number;
  end: number;
  eol: string;
}
interface SyncState {
  items: Map<string, Item>;
  issues: Map<string, boolean>;
}
export interface RoadmapSyncPlan {
  root: string;
  state: FileSnapshot;
  inputs: FileSnapshot[];
  files: Array<FileSnapshot & { next: string; edits: string[] }>;
  issues: RoadmapIssueChange[];
  issueReads: Array<{ number: number; status: IssueStatus }>;
  conflicts: string[];
  stateChanged: boolean;
  nextState: string;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function manifestOf(text: string): Manifest {
  const value: unknown = JSON.parse(text);
  if (!isObject(value) || value.version !== 1 || !Array.isArray(value.files)
    || value.files.length > 30 || (value.issues !== undefined && !isObject(value.issues))) {
    throw new Error('Expected sync.json version 1, a files array and an optional issues map.');
  }
  const files = value.files.map((file: unknown): Mirror => {
    if (!isObject(file) || typeof file.path !== 'string'
      || (file.items !== undefined && (!Array.isArray(file.items)
        || !file.items.every((item: unknown) => typeof item === 'string' && ID.test(item))))) {
      throw new Error('Each sync file needs a path and may list its roadmap item IDs.');
    }
    return { path: file.path, ...(file.items === undefined ? {} : { items: file.items as string[] }) };
  });
  const seen = new Set<number>();
  const issues = Object.entries(value.issues ?? {}).map(([id, number]) => {
    if (!ID.test(id) || typeof number !== 'number' || !Number.isSafeInteger(number)
      || number <= 0 || seen.has(number)) {
      throw new Error('Issue links need a durable roadmap item ID and a unique positive issue number.');
    }
    seen.add(number);
    return { id, number };
  });
  if (issues.length > 100) throw new Error('Link at most 100 issues per roadmap.');
  if (issues.length && (typeof value.repository !== 'string' || !REPO.test(value.repository))) {
    throw new Error('Declare the GitHub repository as owner/name when linking issues.');
  }
  return { files, issues, ...(typeof value.repository === 'string' ? { repository: value.repository } : {}) };
}

// Resolve every file through its workspace root. Refuse nested repositories,
// symlinks, and alternate path syntax so a manifest cannot target another project.
async function safePath(root: string, relative: string): Promise<string> {
  const parts = relative.split('/');
  if (!parts.length || parts.some(part => !part || /^\.+$/.test(part)
    || /[\\:<>|"*?\u0000-\u001f]/.test(part) || /[. ]$/.test(part)
    || /^\.git$/i.test(part) || /^(?:con|aux|prn|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part))) {
    throw new Error('Use a workspace-relative path with forward slashes for roadmap sync.');
  }
  let directory = root;
  for (const part of parts.slice(0, -1)) {
    directory = path.join(directory, part);
    if (!(await lstat(directory)).isDirectory()) throw new Error('A roadmap sync path crosses a symbolic link.');
    const nested = await lstat(path.join(directory, '.git')).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
    if (nested) throw new Error('Use the linked repository’s own roadmap sync manifest.');
  }
  return path.join(directory, parts[parts.length - 1]!);
}

async function readSnapshot(file: string): Promise<FileSnapshot> {
  const info = await lstat(file).catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  });
  if (!info) return { path: file, raw: undefined };
  if (!info.isFile() || info.size > MAX_FILE) throw new Error('Roadmap sync needs regular files under 1 MB.');
  return { path: file, raw: await readFile(file, 'utf8') };
}

function documentOf(snapshot: FileSnapshot, block: string): RoadmapDocument {
  if (snapshot.raw === undefined) throw new Error('A configured roadmap file is missing.');
  const raw = snapshot.raw;
  const openMarker = '<!-- ' + block + ':start -->';
  const closeMarker = '<!-- ' + block + ':end -->';
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  const starts: number[] = [];
  const ends: number[] = [];
  let fence = '';
  for (const [index, line] of lines.entries()) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (marker) {
      if (!fence) fence = marker[1]!;
      else if (marker[1]!.startsWith(fence) && !marker[2]!.trim()) fence = '';
      continue;
    }
    if (fence) continue;
    if (line === openMarker) starts.push(index);
    if (line === closeMarker) ends.push(index);
  }
  const [startLine] = starts;
  const [endLine] = ends;
  if (starts.length !== 1 || ends.length !== 1 || startLine === undefined
    || endLine === undefined || endLine <= startLine) {
    throw new Error('Expected exactly one pair of roadmap sync block markers in ' + path.basename(snapshot.path) + '.');
  }
  const items = new Map<string, Item>();
  for (const line of lines.slice(startLine + 1, endLine)) {
    if (line.trim() === '') continue;
    const match = ROW.exec(line);
    if (!match || !match[2]!.trim() || items.has(match[3]!)) {
      throw new Error('Each row in a synced block needs one unique roadmap ID and a checkbox.');
    }
    items.set(match[3]!, { text: match[2]!.trim(), completed: match[1] !== ' ' });
  }
  const breaks = [...raw.matchAll(/\r?\n/g)];
  const start = breaks[startLine]!.index! + breaks[startLine]![0].length;
  const end = breaks[endLine - 1]!.index! + breaks[endLine - 1]![0].length;
  return { path: snapshot.path, raw, items, start, end, eol };
}

function stateOf(raw: string | undefined, repo: string): SyncState {
  if (raw === undefined) return { items: new Map(), issues: new Map() };
  const value: unknown = JSON.parse(raw);
  if (!isObject(value) || value.version !== 1 || !isObject(value.items) || !isObject(value.issues)
    || typeof value.repo !== 'string') throw new Error('Roadmap sync state is unreadable or newer than this extension.');
  const items = new Map<string, Item>();
  for (const [id, item] of Object.entries(value.items)) {
    if (!ID.test(id) || !isObject(item) || typeof item.text !== 'string' || typeof item.completed !== 'boolean') {
      throw new Error('Roadmap sync state contains an invalid item.');
    }
    items.set(id, { text: item.text, completed: item.completed });
  }
  const issues = new Map<string, boolean>();
  if (value.repo === repo) {
    for (const [key, completed] of Object.entries(value.issues)) {
      if (typeof completed !== 'boolean') throw new Error('Roadmap sync state contains an invalid issue status.');
      issues.set(key, completed);
    }
  }
  return { items, issues };
}

function reconcile<T>(values: T[], baseline: T | undefined): T | undefined {
  const variants = [...new Set(values)];
  if (variants.length === 1) return variants[0];
  const edits = variants.filter(value => value !== baseline);
  return baseline !== undefined && edits.length === 1 ? edits[0] : undefined;
}

function updateDocument(doc: RoadmapDocument, nextItems: Map<string, Item>, include: (id: string) => boolean) {
  const edits: string[] = [];
  const changes = new Map<string, string>();
  const additions: string[] = [];
  for (const [id, after] of nextItems) {
    if (!include(id)) continue;
    const before = doc.items.get(id);
    if (before?.text === after.text && before.completed === after.completed) continue;
    const row = '- [' + (after.completed ? 'x' : ' ') + '] ' + after.text + ' <!-- rm:' + id + ' -->';
    if (before) changes.set(id, row);
    else additions.push(row);
    const action = before
      ? [before.text === after.text ? '' : 'edit text', before.completed === after.completed ? '' : after.completed ? 'complete' : 'reopen']
        .filter(Boolean).join(', ')
      : 'add (' + (after.completed ? 'complete' : 'open') + ')';
    edits.push(id + ' · ' + action);
  }
  if (!edits.length) return [];
  const entered = doc.raw.slice(doc.start, doc.end).replace(/^[^\r\n]+/gm, line => {
    const match = ROW.exec(line);
    return (match && changes.get(match[3]!)) || line;
  });
  const added = additions.length ? additions.join(doc.eol) + doc.eol : '';
  return [{ path: doc.path, raw: doc.raw, next: doc.raw.slice(0, doc.start) + entered + added + doc.raw.slice(doc.end), edits }];
}

export async function readRoadmapSyncPlan(
  workspace: string,
  ssot: string,
  issueSync?: RoadmapIssueSync,
): Promise<RoadmapSyncPlan | undefined> {
  const root = await realpath(workspace);
  const directory = ssot.replace(/\\/g, '/') + '/roadmap/';
  const configuration = await safePath(root, directory + ROADMAP_SYNC_CONFIG)
    .then(readSnapshot).catch(error => {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    });
  if (configuration?.raw === undefined) return undefined;
  const manifest = manifestOf(configuration.raw);
  const repo = manifest.issues.length ? ((await issueSync?.repo()) ?? '').toLowerCase() : '';
  if (manifest.issues.length && (!REPO.test(repo) || repo.toLowerCase() !== manifest.repository!.toLowerCase())) {
    throw new Error('Linked GitHub issues belong to a different repository than this workspace.');
  }
  const state = await readSnapshot(await safePath(root, directory + STATE_FILE));
  const previous = stateOf(state.raw, repo);
  const backlog = documentOf(await readSnapshot(await safePath(root, directory + 'improvement-plan.md')), BACKLOG_BLOCK);
  const pairs: Array<{ doc: RoadmapDocument; include: (id: string) => boolean }> =
    [{ doc: backlog, include: () => true }];
  const seen = new Set([backlog.path.toLowerCase()]);
  for (const mirror of manifest.files) {
    if (!/\.md$/i.test(mirror.path)) throw new Error('Linked roadmap files must be Markdown.');
    const filename = await safePath(root, mirror.path);
    if (seen.has(filename.toLowerCase())) throw new Error('A roadmap file was registered twice.');
    seen.add(filename.toLowerCase());
    const doc = documentOf(await readSnapshot(filename), ROADMAP_SYNC_BLOCK);
    const selection = mirror.items === undefined ? undefined : new Set(mirror.items);
    if (selection && [...doc.items.keys()].some(id => !selection.has(id))) {
      throw new Error('A roadmap block contains an item outside its configured selection.');
    }
    pairs.push({ doc, include: id => selection?.has(id) ?? true });
  }
  const results = new Map<string, Item>();
  const conflicts: string[] = [];
  const issues: RoadmapIssueChange[] = [];
  const issueReads: RoadmapSyncPlan['issueReads'] = [];
  const next = { ...previous, items: new Map(previous.items), issues: new Map<string, boolean>() };
  const byId = new Map(manifest.issues.map(issue => [issue.id, issue.number]));
  const ids = new Set(pairs.flatMap(({ doc }) => [...doc.items.keys()])
    .filter(id => byId.has(id) || pairs.slice(1).some(pair => pair.include(id))));
  for (const id of byId.keys()) {
    if (!ids.has(id)) conflicts.push(id + ': linked issue has no roadmap item.');
  }
  for (const id of ids) {
    const readings = pairs.flatMap(({ doc }) => {
      const item = doc.items.get(id);
      return item === undefined ? [] : [item];
    });
    const old = previous.items.get(id);
    const number = byId.get(id);
    const statuses = readings.map(item => item.completed);
    let before: IssueStatus | undefined;
    const issueKey = number === undefined ? undefined : id + '#' + number;
    const lastIssue = issueKey === undefined ? undefined : previous.issues.get(issueKey);
    if (number !== undefined) {
      before = await issueSync!.read(number);
      issueReads.push({ number, status: before });
      if (issueKey !== undefined && lastIssue !== undefined) next.issues.set(issueKey, lastIssue);
      if (before === 'not-planned') {
        conflicts.push(id + ': issue #' + number + ' was closed without completion.');
        continue;
      }
      const issueCompleted = before === 'completed';
      // A newly linked issue may disagree with the roadmap. Require alignment
      // before accepting either direction as the baseline.
      if (lastIssue === undefined && statuses.some(value => value !== issueCompleted)) {
        conflicts.push(id + ': align the newly linked issue #' + number + ' before syncing.');
        continue;
      }
      statuses.push(issueCompleted);
    }
    const text = reconcile(readings.map(item => item.text), old?.text);
    const completed = reconcile(statuses, old?.completed);
    if (text === undefined || completed === undefined) {
      conflicts.push(id + ': conflicting ' + (text === undefined ? 'text' : 'status') + ' edits.');
      continue;
    }
    const result = { text, completed };
    results.set(id, result);
    next.items.set(id, result);
    if (issueKey !== undefined) next.issues.set(issueKey, completed);
    const after = completed ? 'completed' : 'open';
    if (number !== undefined && before !== undefined && before !== after) {
      issues.push({ id, number, before, after });
    }
  }
  // Missing replicas do not delete an item. Prune old baselines once every
  // Markdown replica has removed it so a future item cannot inherit stale edits.
  for (const id of next.items.keys()) if (!ids.has(id)) next.items.delete(id);
  const files = pairs.flatMap(({ doc, include }) => updateDocument(doc, results, include));
  if (files.some(file => Buffer.byteLength(file.next) > MAX_FILE)) {
    throw new Error('The updated roadmap file would exceed 1 MB.');
  }
  const nextState = JSON.stringify({
    version: 1, repo,
    items: Object.fromEntries([...next.items].sort(([a], [b]) => a.localeCompare(b))),
    issues: Object.fromEntries([...next.issues].sort(([a], [b]) => a.localeCompare(b))),
  }, null, 2) + '\n';
  if (Buffer.byteLength(nextState) > MAX_FILE) throw new Error('Roadmap sync state exceeds 1 MB.');
  return {
    root, state, inputs: [configuration, ...pairs.map(pair => pair.doc)], files, issues, issueReads, conflicts,
    stateChanged: state.raw?.replace(/\r\n/g, '\n') !== nextState, nextState,
  };
}

async function verifyInput(root: string, input: FileSnapshot): Promise<void> {
  const relative = path.relative(root, input.path).split(path.sep).join('/');
  const fresh = await readSnapshot(await safePath(root, relative));
  if (fresh.raw !== input.raw) throw new Error('A roadmap file changed during review. Run sync again.');
}

async function replace(root: string, file: FileSnapshot, content: string): Promise<void> {
  if (Buffer.byteLength(content) > MAX_FILE) throw new Error('The updated roadmap file would exceed 1 MB.');
  const temp = file.path + '.' + randomUUID() + '.tmp';
  try {
    await writeFile(temp, content, { flag: 'wx' });
    await verifyInput(root, file);
    await rename(temp, file.path);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

export async function applyRoadmapSyncPlan(plan: RoadmapSyncPlan, issueSync?: RoadmapIssueSync): Promise<boolean> {
  if (interceptDryRun({
    surface: 'roadmap-sync', kind: 'source-edit', summary: 'Apply linked roadmap sync', userInitiated: true,
    details: { files: plan.files.length, issues: plan.issues.length },
  })) return false;
  const lock = plan.state.path + '.lock';
  await verifyInput(plan.root, plan.state);
  const handle = await open(lock, 'wx').catch(error => {
    if (error.code === 'EEXIST') throw new Error('Another sync is applying changes. If VS Code was interrupted, close every window for this project before removing sync-state.json.lock.');
    throw error;
  });
  try {
    await verifyInput(plan.root, plan.state);
    for (const file of plan.inputs) await verifyInput(plan.root, file);
    for (const { number, status } of plan.issueReads) {
      if (!issueSync || await issueSync.read(number) !== status) {
        throw new Error('A GitHub issue changed during review. Run sync again.');
      }
    }
    for (const issue of plan.issues) {
      for (const file of plan.inputs) await verifyInput(plan.root, file);
      if (await issueSync!.read(issue.number) !== issue.before) {
        throw new Error('A GitHub issue changed during review. Run sync again.');
      }
      await issueSync!.write(issue);
      if (await issueSync!.read(issue.number) !== issue.after) {
        throw new Error('GitHub did not confirm the new issue status. Run sync again.');
      }
    }
    for (const file of plan.files) await replace(plan.root, file, file.next);
    if (plan.stateChanged) await replace(plan.root, plan.state, plan.nextState);
    return true;
  } finally {
    await handle.close();
    await unlink(lock);
  }
}
