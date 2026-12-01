import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

// Mocked vscode whose fs.writeFile actually persists to disk so the module's
// node:fs reads can observe what was written (idempotency checks).
vi.mock('vscode', () => ({
  workspace: {
    fs: {
      writeFile: async (uri: { fsPath: string }, data: Uint8Array) => {
        mkdirSync(path.dirname(uri.fsPath), { recursive: true });
        writeFileSync(uri.fsPath, Buffer.from(data));
      },
    },
  },
  Uri: { file: (p: string) => ({ path: p, fsPath: p }) },
  default: {},
}));

import {
  buildTestingProtocolsMarkdown,
  syncTestingProtocols,
  MANAGED_BLOCK_START,
  MANAGED_BLOCK_END,
  buildDebtMarkerMarkdown,
  buildRoadmapSyncMarkdown,
  DEBT_MARKER_BLOCK_START,
  ROADMAP_SYNC_BLOCK_START,
  syncRoadmapInstructions,
  buildMemorySsotMarkdown,
  MEMORY_SSOT_BLOCK_START,
  MEMORY_SSOT_BLOCK_END,
  syncMemorySsotInstructions,
} from '../../src/utils/testingProtocolSync.ts';
import { isSafeRelativePath } from '../../src/utils/aiInstructionSync.ts';
import type { AgentDefinition, ProjectTestingConfig } from '../../src/types.ts';
import { removeTempDir } from '../helpers/tempDir';

function makeConfig(overrides: ProjectTestingConfig['methodologies'] = [
  { id: 'unit', enabled: true, assignedAgentId: 'agent-qa', assignedModelId: 'claude-opus-4-8', notes: 'Cover the auth module' },
  { id: 'e2e', enabled: true },
  { id: 'bdd', enabled: false },
]): ProjectTestingConfig {
  return { version: 1, updatedAt: '2026-01-01T00:00:00.000Z', methodologies: overrides };
}

const agents: AgentDefinition[] = [
  { id: 'agent-qa', name: 'QA Specialist', role: 'tester', description: '', systemPrompt: '' } as AgentDefinition,
];

let workspace: string;

beforeEach(() => {
  workspace = mkdtempSync(path.join(os.tmpdir(), 'atlas-protocol-'));
});

afterEach(() => {
  removeTempDir(workspace);
});

describe('buildTestingProtocolsMarkdown', () => {
  it('renders only enabled methodologies with their fields', () => {
    const md = buildTestingProtocolsMarkdown(makeConfig(), agents);
    expect(md).toContain('### Unit Testing');
    expect(md).toContain('### End-to-End');
    expect(md).not.toContain('### BDD'); // disabled
    expect(md).toContain('**Primary owner:** QA Specialist'); // resolved from agents
    expect(md).toContain('`claude-opus-4-8`');
    expect(md).toContain('Cover the auth module');
  });

  it('reports no methodologies when none are enabled', () => {
    const md = buildTestingProtocolsMarkdown(
      makeConfig([{ id: 'unit', enabled: false }]),
      agents,
    );
    expect(md).toContain('No testing methodologies are currently enabled');
  });

  it('falls back to the raw agent id when the agent is not in the registry', () => {
    const md = buildTestingProtocolsMarkdown(
      makeConfig([{ id: 'unit', enabled: true, assignedAgentId: 'ghost-agent' }]),
      agents,
    );
    expect(md).toContain('**Primary owner:** ghost-agent');
  });
});

describe('syncTestingProtocols', () => {
  it('injects the managed block into a detected file, preserving surrounding content', async () => {
    const claudePath = path.join(workspace, 'CLAUDE.md');
    writeFileSync(claudePath, '# My Project\n\nExisting guidance.\n');

    const result = await syncTestingProtocols(workspace, makeConfig(), agents);

    expect(result.success).toBe(true);
    expect(result.updated).toContain('CLAUDE.md');
    const content = readFileSync(claudePath, 'utf8');
    expect(content).toContain('# My Project');
    expect(content).toContain('Existing guidance.');
    expect(content).toContain(MANAGED_BLOCK_START);
    expect(content).toContain(MANAGED_BLOCK_END);
    expect(content).toContain('### Unit Testing');
    expect(content).toContain(ROADMAP_SYNC_BLOCK_START);
    expect(content).toContain('project_memory/roadmap/improvement-plan.md');
  });

  it('uses the configured memory root in the roadmap block', async () => {
    const agentsPath = path.join(workspace, 'AGENTS.md');
    writeFileSync(agentsPath, '# Agent rules\n');

    await syncTestingProtocols(workspace, makeConfig(), agents, [], undefined, 'workspace_memory');

    const content = readFileSync(agentsPath, 'utf8');
    expect(content).toContain('workspace_memory/roadmap/improvement-plan.md');
    expect(content).not.toContain('project_memory/roadmap/improvement-plan.md');
  });

  it('is idempotent — re-running replaces the block instead of duplicating it', async () => {
    const copilotPath = path.join(workspace, '.github', 'copilot-instructions.md');
    mkdirSync(path.dirname(copilotPath), { recursive: true });
    writeFileSync(copilotPath, 'Copilot rules.\n');

    await syncTestingProtocols(workspace, makeConfig(), agents);
    const first = readFileSync(copilotPath, 'utf8');
    await syncTestingProtocols(workspace, makeConfig(), agents);
    const second = readFileSync(copilotPath, 'utf8');

    expect(second).toBe(first);
    expect(second.match(new RegExp(MANAGED_BLOCK_START, 'g'))).toHaveLength(1);
    expect(second.match(new RegExp(MANAGED_BLOCK_END, 'g'))).toHaveLength(1);
  });

  it('refreshes the block contents when the config changes', async () => {
    const agentsPath = path.join(workspace, 'AGENTS.md');
    writeFileSync(agentsPath, 'Agents doc.\n');

    await syncTestingProtocols(workspace, makeConfig(), agents);
    expect(readFileSync(agentsPath, 'utf8')).toContain('### End-to-End');

    await syncTestingProtocols(
      workspace,
      makeConfig([{ id: 'unit', enabled: true }]),
      agents,
    );
    const updated = readFileSync(agentsPath, 'utf8');
    expect(updated).toContain('### Unit Testing');
    expect(updated).not.toContain('### End-to-End');
  });

  it('only writes to files that already exist (does not create new ones)', async () => {
    // No instruction files present in the workspace.
    const result = await syncTestingProtocols(workspace, makeConfig(), agents);

    expect(result.success).toBe(false);
    expect(result.updated).toHaveLength(0);
    expect(existsSync(path.join(workspace, 'CLAUDE.md'))).toBe(false);
    expect(existsSync(path.join(workspace, 'AGENTS.md'))).toBe(false);
  });

  it('reports JSON-config tools as skipped rather than corrupting them', async () => {
    const continuePath = path.join(workspace, '.continue', 'config.json');
    mkdirSync(path.dirname(continuePath), { recursive: true });
    writeFileSync(continuePath, '{"systemMessage":"hi"}');

    const result = await syncTestingProtocols(workspace, makeConfig(), agents);

    expect(result.skipped.some(s => s.path === '.continue/config.json')).toBe(true);
    // The JSON file is left byte-for-byte intact.
    expect(readFileSync(continuePath, 'utf8')).toBe('{"systemMessage":"hi"}');
  });
});

describe('roadmap instruction sync', () => {
  it('names the configurable canonical roadmap and the same-change rule', () => {
    const markdown = buildRoadmapSyncMarkdown('workspace_memory');
    expect(markdown).toContain('`workspace_memory/roadmap/improvement-plan.md`');
    expect(markdown).toContain('In the same change');
    expect(markdown).toContain('Apply linked roadmap sync to propagate an edit to a registered view');
    expect(markdown).toContain('Resolve conflicts before syncing the affected item');
  });

  it('falls back to the default path when a configured path is unsafe markdown or traversal', () => {
    expect(buildRoadmapSyncMarkdown('../outside`oops')).toContain('`project_memory/roadmap/improvement-plan.md`');
    expect(buildRoadmapSyncMarkdown('../outside`oops')).not.toContain('outside');
  });

  it('seeds AGENTS.md and preserves existing agent instruction content', async () => {
    const result = await syncRoadmapInstructions(workspace, 'project_memory');
    expect(result.success).toBe(true);
    expect(result.updated).toContain('AGENTS.md');
    const content = readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8');
    expect(content).toContain(ROADMAP_SYNC_BLOCK_START);

    writeFileSync(path.join(workspace, 'CLAUDE.md'), '# Existing Claude rules\n');
    await syncRoadmapInstructions(workspace, 'project_memory');
    const claude = readFileSync(path.join(workspace, 'CLAUDE.md'), 'utf8');
    expect(claude).toContain('# Existing Claude rules');
    expect(claude).toContain(ROADMAP_SYNC_BLOCK_START);
  });
});

describe('Project Memory SSOT instruction sync', () => {
  it('tells every agent to read memory first, keep it current in the same change, and write answers back', () => {
    const markdown = buildMemorySsotMarkdown('workspace_memory');
    expect(markdown).toContain('`workspace_memory/` is this project\'s single source of truth');
    expect(markdown).toContain('Read Project Memory before code');
    expect(markdown).toContain('`## Maintained Pages`');
    expect(markdown).toContain('`workspace_memory/domain/product-facts.md`');
    expect(markdown).toContain('in the same change');
    expect(markdown).toContain('settle it in the code once and record the');
    expect(markdown).toContain('`workspace_memory/index/import-freshness.md`');
    // The fact that makes the rule necessary at all.
    expect(markdown).toContain('AtlasMind\'s memory agent only runs on AtlasMind chat turns');
    // Contradictions: a defined way to handle them, not a judgement call.
    expect(markdown).toContain('Settle or record every contradiction');
    expect(markdown).toContain('code is what the product does today');
    expect(markdown).toContain('`workspace_memory/operations/contradictions.md`');
    expect(markdown).toContain('do not guess');
  });

  it('falls back to the default path when a configured path is unsafe', () => {
    const markdown = buildMemorySsotMarkdown('../outside`oops');
    expect(markdown).toContain('`project_memory/project_soul.md`');
    expect(markdown).not.toContain('outside');
  });

  it('is written alongside the testing block, in its own delimiters', async () => {
    const claudePath = path.join(workspace, 'CLAUDE.md');
    writeFileSync(claudePath, '# Rules\n');
    await syncTestingProtocols(workspace, makeConfig(), agents);
    await syncTestingProtocols(workspace, makeConfig(), agents);
    const content = readFileSync(claudePath, 'utf8');
    expect(content.split(MEMORY_SSOT_BLOCK_START)).toHaveLength(2);
    expect(content).toContain(MEMORY_SSOT_BLOCK_END);
    expect(MEMORY_SSOT_BLOCK_START).not.toBe(ROADMAP_SYNC_BLOCK_START);
  });

  it('seeds AGENTS.md on its own and preserves existing content', async () => {
    writeFileSync(path.join(workspace, 'CLAUDE.md'), '# Existing Claude rules\n');
    const result = await syncMemorySsotInstructions(workspace, 'project_memory');
    expect(result.success).toBe(true);
    expect(result.updated).toEqual(expect.arrayContaining(['AGENTS.md', 'CLAUDE.md']));
    expect(readFileSync(path.join(workspace, 'AGENTS.md'), 'utf8')).toContain(MEMORY_SSOT_BLOCK_START);
    const claude = readFileSync(path.join(workspace, 'CLAUDE.md'), 'utf8');
    expect(claude).toContain('# Existing Claude rules');
    expect(claude).toContain(MEMORY_SSOT_BLOCK_START);
    expect(claude).not.toContain(ROADMAP_SYNC_BLOCK_START);
  });
});

describe('path-safety guard (shared with aiInstructionSync)', () => {
  it('rejects traversal and absolute paths', () => {
    expect(isSafeRelativePath('../../etc/passwd')).toBe(false);
    expect(isSafeRelativePath('/etc/passwd')).toBe(false);
    expect(isSafeRelativePath('C:/Windows/system32')).toBe(false);
    expect(isSafeRelativePath('a/../../b')).toBe(false);
    expect(isSafeRelativePath('foo\0bar')).toBe(false);
  });

  it('accepts well-formed workspace-relative paths', () => {
    expect(isSafeRelativePath('CLAUDE.md')).toBe(true);
    expect(isSafeRelativePath('.github/copilot-instructions.md')).toBe(true);
  });
});

describe('debt markers reach external agents too', () => {
  it('writes its own managed block, separate from the testing one', () => {
    // Separate because the two answer different questions and change at
    // different times — and a file with one block and not the other should keep
    // what it has rather than have it rewritten by a sync about something else.
    expect(DEBT_MARKER_BLOCK_START).not.toBe(MANAGED_BLOCK_START);
    const body = buildDebtMarkerMarkdown([]);
    expect(body).toContain('Technical debt markers');
    expect(body).toContain('TODO');
  });

  it('names the project\'s own markers in the block', () => {
    const body = buildDebtMarkerMarkdown([{ marker: 'REVISIT', severity: 'high' }]);
    expect(body).toContain('REVISIT');
  });
});
