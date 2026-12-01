import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DryRunHost, installDryRunHost } from '../../src/core/dryRunHost.js';
import { applyRoadmapSyncPlan, readRoadmapSyncPlan, type RoadmapIssueSync } from '../../src/core/roadmapSync.js';

const canonical = 'project_memory/roadmap/improvement-plan.md';
const mirror = 'team/planning/increment.md';
const state = 'project_memory/roadmap/sync-state.json';
const row = (title: string, complete = false, id = 'test-item') =>
  '- [' + (complete ? 'x' : ' ') + '] ' + title + ' <!-- rm:' + id + ' -->';
const doc = (block: string, rows: string[] = [], eol = '\n') =>
  ['# Existing prose', '<!-- atlasmind:' + block + ':start -->', ...rows,
    '<!-- atlasmind:' + block + ':end -->', 'Text outside the managed block.', ''].join(eol);

describe('linked roadmap synchronization', () => {
  let root: string;
  const put = (file: string, content: string) => writeFile(path.join(root, file), content);
  const get = (file: string) => readFile(path.join(root, file), 'utf8');
  const configure = (files: { path: string; items?: string[] }[], issues = {}) =>
    put('project_memory/roadmap/sync.json', JSON.stringify({ version: 1, files, issues, repository: 'owner/workspace' }));
  const plan = async (issues?: RoadmapIssueSync) =>
    (await readRoadmapSyncPlan(root, 'project_memory', issues))!;
  const sync = async (issues?: RoadmapIssueSync) => applyRoadmapSyncPlan(await plan(issues), issues);

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'atlasmind-roadmap-sync-test-'));
    await mkdir(path.join(root, 'project_memory/roadmap'), { recursive: true });
    await mkdir(path.join(root, 'team/planning'), { recursive: true });
    await put(canonical, doc('roadmap-items', [row('Existing task')]));
    await put(mirror, doc('roadmap-sync', [], '\r\n'));
    await configure([{ path: mirror }]);
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it('syncs title and checkbox edits in both directions and stays idle after replay', async () => {
    await sync();
    expect(await get(mirror)).toBe(doc('roadmap-sync', [row('Existing task')], '\r\n'));
    await put(mirror, doc('roadmap-sync', [row('Renamed in the mirror', true)]));
    await sync();
    expect(await get(canonical)).toBe(doc('roadmap-items', [row('Renamed in the mirror', true)]));
    await put(canonical, doc('roadmap-items', [row('Renamed in the mirror')]));
    await sync();
    expect(await get(mirror)).toContain(row('Renamed in the mirror'));
    await put(state, (await get(state)).replace(/\n/g, '\r\n'));
    expect(await plan()).toMatchObject({ files: [], conflicts: [], issues: [], stateChanged: false });
  });

  it('accepts a newly anchored row from a registered file and skips archives and unselected rows', async () => {
    await configure([{ path: mirror, items: ['new-item'] }]);
    await mkdir(path.join(root, 'archive'));
    await put('archive/ROADMAP.md', doc('roadmap-sync', [row('Test checklist', false, 'archive-row')]));
    await put(mirror, doc('roadmap-sync', [row('Planned in a nonstandard path', false, 'new-item')]));
    await sync();
    expect(await get(canonical)).toContain('Planned in a nonstandard path');
    expect(await get(canonical)).not.toContain('Test checklist');
    expect(await get(mirror)).not.toContain('Existing task');
  });

  it('requires the issue map to name the current GitHub repository', async () => {
    await configure([{ path: mirror }], { 'test-item': 17 });
    const read = vi.fn();
    await expect(plan({ repo: async () => 'owner/different', read, write: vi.fn() }))
      .rejects.toThrow('different repository');
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps competing edits and their baseline while reconciling agreed items', async () => {
    await sync();
    await put(canonical, doc('roadmap-items', [row('Canonical rename'), row('Second entry', true, 'second')]));
    await put(mirror, doc('roadmap-sync', [row('Mirror rename')]));
    const preview = await plan();
    expect(preview.conflicts).toEqual(['test-item: conflicting text edits.']);
    await applyRoadmapSyncPlan(preview);
    expect(await get(canonical)).toContain('Canonical rename');
    expect(await get(mirror)).toContain('Mirror rename');
    expect(await get(mirror)).toContain(row('Second entry', true, 'second'));
    expect(JSON.parse(await get(state)).items['test-item'].text).toBe('Existing task');
  });

  it('leaves managed block examples in fenced Markdown untouched', async () => {
    const example = ['', '```markdown', doc('roadmap-sync', [row('An example')]).trimEnd(), '```', ''].join('\n');
    await put(mirror, doc('roadmap-sync') + example);
    await sync();
    expect(await get(mirror)).toBe(doc('roadmap-sync', [row('Existing task')]) + example);
  });

  it('refuses unanchored rows, escapes, and nested checkouts', async () => {
    await put(mirror, doc('roadmap-sync', ['- [ ] Some prose checklist']));
    await expect(plan()).rejects.toThrow('one unique roadmap ID');
    await configure([{ path: '../elsewhere.md' }]);
    await expect(plan()).rejects.toThrow('workspace-relative path');
    await configure([{ path: mirror }]);
    await mkdir(path.join(root, 'team/.git'));
    await expect(plan()).rejects.toThrow('linked repository');
  });

  it('repairs an omitted copy while preserving its surrounding prose', async () => {
    await sync();
    const original = doc('roadmap-sync');
    await put(mirror, original);
    await sync();
    expect(await get(mirror)).toBe(doc('roadmap-sync', [row('Existing task')]));
    expect(await get(canonical)).toBe(doc('roadmap-items', [row('Existing task')]));
  });

  it('previews without changes when Dry Run is on', async () => {
    const record = vi.fn();
    const uninstall = installDryRunHost(new DryRunHost({ isEnabled: () => true, record }));
    try {
      expect(await sync()).toBe(false);
      expect(await get(mirror)).toBe(doc('roadmap-sync', [], '\r\n'));
      await expect(get(state)).rejects.toThrow();
      expect(record).toHaveBeenCalledOnce();
    } finally {
      uninstall();
    }
  });

  it('refuses to apply a stale preview before updating any peer', async () => {
    const preview = await plan();
    await put(canonical, doc('roadmap-items', [row('Concurrent edit')]));
    await expect(applyRoadmapSyncPlan(preview)).rejects.toThrow('changed during review');
    expect(await get(mirror)).toBe(doc('roadmap-sync', [], '\r\n'));
  });

  it('pulls GitHub completion and pushes a subsequent roadmap reopen', async () => {
    let status: 'open' | 'completed' = 'open';
    const issues: RoadmapIssueSync = {
      repo: async () => 'owner/workspace',
      read: async () => status,
      write: vi.fn(async change => { status = change.after; }),
    };
    await configure([{ path: mirror }], { 'test-item': 17 });
    await sync(issues);
    status = 'completed';
    await sync(issues);
    expect(await get(canonical)).toContain(row('Existing task', true));
    expect(issues.write).not.toHaveBeenCalled();
    await put(mirror, doc('roadmap-sync', [row('Existing task')]));
    await sync(issues);
    expect(issues.write).toHaveBeenCalledWith({ id: 'test-item', number: 17, before: 'completed', after: 'open' });
    expect(await get(canonical)).toContain(row('Existing task'));
  });

  it('holds a GitHub cancellation and detects an issue edited after preview', async () => {
    let status: 'open' | 'completed' | 'not-planned' = 'open';
    const issues: RoadmapIssueSync = { repo: async () => 'owner/workspace', read: async () => status, write: vi.fn() };
    await configure([{ path: mirror }], { 'test-item': 17 });
    await sync(issues);
    await put(canonical, doc('roadmap-items', [row('Existing task', true)]));
    const preview = await plan(issues);
    expect(preview.issues).toHaveLength(1);
    status = 'not-planned';
    await expect(applyRoadmapSyncPlan(preview, issues)).rejects.toThrow('changed during review');
    expect((await plan(issues)).conflicts).toContain('test-item: issue #17 was closed without completion.');
    expect(issues.write).not.toHaveBeenCalled();
  });

  it('retries after a remote write without echoing it or treating it as a new edit', async () => {
    let status: 'open' | 'completed' = 'open';
    const issues: RoadmapIssueSync = {
      repo: async () => 'owner/workspace',
      read: async () => status,
      write: vi.fn(async change => {
        status = change.after;
        throw new Error('Connection interrupted after GitHub saved');
      }),
    };
    await configure([{ path: mirror }], { 'test-item': 17 });
    await sync(issues);
    await put(canonical, doc('roadmap-items', [row('Existing task', true)]));
    await expect(sync(issues)).rejects.toThrow('Connection interrupted');
    await sync(issues);
    expect(await get(mirror)).toContain(row('Existing task', true));
    expect(issues.write).toHaveBeenCalledTimes(1);
  });
});

it('keeps the shipped AtlasMind roadmap views aligned with their committed baseline', async () => {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const publishedPlan = await readRoadmapSyncPlan(root, 'project_memory');
  expect(publishedPlan).toMatchObject({ files: [], issues: [], conflicts: [], stateChanged: false });
});
