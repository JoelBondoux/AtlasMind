import * as vscode from 'vscode';
import { describe, expect, it, vi } from 'vitest';
import { buildModelSummary, collapseAtlasMindSidebarTrees, registerCommands } from '../src/commands.ts';
import { RECOMMENDED_MCP_SERVERS, getRecommendedMcpStarterDetails } from '../src/constants.ts';
import { ModelProviderTreeItem } from '../src/views/treeViews.ts';
import type { ProviderConfig } from '../src/types.ts';
import { ToolApprovalManager } from '../src/core/toolApprovalManager.ts';

vi.mock('vscode');

describe('buildModelSummary', () => {
  it('includes live engine models for the local provider info summary', async () => {
    const provider: ProviderConfig = {
      id: 'local',
      displayName: 'Local Model',
      apiKeySettingKey: 'atlasmind.provider.local.apiKey',
      enabled: true,
      pricingModel: 'free',
      models: [
        {
          id: 'local/mistral:latest',
          provider: 'local',
          name: 'Mistral',
          contextWindow: 8192,
          inputPricePer1k: 0,
          outputPricePer1k: 0,
          capabilities: ['chat'],
          enabled: true,
        },
      ],
    };

    const atlas = {
      modelRouter: {
        listProviders: () => [provider],
      },
      providerRegistry: {
        get: vi.fn().mockReturnValue({
          listModels: vi.fn().mockResolvedValue(['local/ollama@@mistral:latest', 'local/lm-studio@@qwen2.5-coder:1.5b-base']),
        }),
      },
      getModelInfoUrl: () => undefined,
    } as never;

    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: ((key: string) => {
        if (key === 'localOpenAiEndpoints') {
          return [
            { id: 'ollama', label: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
            { id: 'lm-studio', label: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
          ];
        }
        return undefined;
      }) as never,
    } as never);

    const item = new ModelProviderTreeItem(
      'local',
      'Local Model',
      undefined,
      true,
      true,
      false,
      false,
      1,
    );

    const summary = await buildModelSummary(atlas, item);

    expect(summary).toContain('**Atlas routed models available:** 1');
    expect(summary).toContain('**Atlas routed models enabled:** 1');
    expect(summary).toContain('**Engine models loaded:** 2');
    expect(summary).toContain('**Live engine model list:**');
    expect(summary).toContain('`Ollama: mistral:latest`');
    expect(summary).toContain('`LM Studio: qwen2.5-coder:1.5b-base`');
  });

  // Field case: "Atlas routed models enabled: 0" beside "Mixed state: Some child
  // models are disabled" — "some" when the answer was "all", on the provider the
  // router could not use at all.
  function providerWithEnabled(enabled: boolean[]): ProviderConfig {
    return {
      id: 'openai',
      displayName: 'OpenAI',
      apiKeySettingKey: 'atlasmind.provider.openai.apiKey',
      enabled: true,
      pricingModel: 'pay-per-token',
      models: enabled.map((on, index) => ({
        id: `openai/model-${index}`,
        provider: 'openai',
        name: `Model ${index}`,
        contextWindow: 8192,
        inputPricePer1k: 0.001,
        outputPricePer1k: 0.002,
        capabilities: ['chat'],
        enabled: on,
      })),
    };
  }

  async function summarize(provider: ProviderConfig): Promise<string> {
    const atlas = {
      modelRouter: { listProviders: () => [provider] },
      providerRegistry: { get: vi.fn() },
      getModelInfoUrl: () => undefined,
    } as never;
    const item = new ModelProviderTreeItem('openai', 'OpenAI', '(⚠)', true, true, true, false, 1);
    return buildModelSummary(atlas, item);
  }

  it('says a provider with every model switched off cannot be routed to', async () => {
    const summary = await summarize(providerWithEnabled([false, false]));

    expect(summary).toContain('**Not routable:** all 2 models on this provider are switched off');
    expect(summary).not.toContain('Mixed state');
  });

  it('counts the switched-off models when only some are', async () => {
    const summary = await summarize(providerWithEnabled([true, false, false]));

    expect(summary).toContain('**Mixed state:** 2 of 3 models are switched off');
    expect(summary).not.toContain('Not routable');
  });
});

describe('collapseAtlasMindSidebarTrees', () => {
  it('runs the collapse-all command for each AtlasMind tree view', async () => {
    const executeCommand = vi.fn().mockResolvedValue(undefined);
    (vscode as { commands: { executeCommand: typeof executeCommand } }).commands = { executeCommand };

    await collapseAtlasMindSidebarTrees();

    expect(executeCommand.mock.calls.map(call => call[0])).toEqual([
      'workbench.actions.treeView.atlasmind.projectRunsView.collapseAll',
      'workbench.actions.treeView.atlasmind.sessionsView.collapseAll',
      'workbench.actions.treeView.atlasmind.memoryView.collapseAll',
      'workbench.actions.treeView.atlasmind.agentsView.collapseAll',
      'workbench.actions.treeView.atlasmind.skillsView.collapseAll',
      'workbench.actions.treeView.atlasmind.mcpServersView.collapseAll',
      'workbench.actions.treeView.atlasmind.discoveryView.collapseAll',
      'workbench.actions.treeView.atlasmind.modelsView.collapseAll',
      'workbench.actions.treeView.atlasmind.projectDirectorView.collapseAll',
    ]);
  });
});

describe('registerCommands', () => {
  it('requires activation confirmation for Auto/Bypass and can revoke them without a prompt', async () => {
    const manager = new ToolApprovalManager();
    const registerCommand = vi.fn().mockReturnValue({ dispose: () => undefined });
    (vscode as unknown as { commands: { registerCommand: typeof registerCommand } }).commands = { registerCommand };
    const warning = vi.fn().mockResolvedValue(undefined);
    const info = vi.fn();
    Object.assign(vscode.window, { showWarningMessage: warning, showInformationMessage: info });
    registerCommands({ subscriptions: [] } as never, () => ({ toolApprovalManager: manager }) as never);
    const select = registerCommand.mock.calls.find(call => call[0] === 'atlasmind.setApprovalMode')?.[1] as (mode: unknown) => Promise<void>;
    await select('auto');
    expect(manager.getApprovalMode()).toBe('ask');
    warning.mockResolvedValue('Enable for this session');
    await select('auto');
    expect(manager.getApprovalMode()).toBe('auto');
    await select('bypass');
    expect(manager.getApprovalMode()).toBe('bypass');
    const count = warning.mock.calls.length;
    await select({ mode: 'bypass' });
    await select('ask');
    expect(manager.getApprovalMode()).toBe('ask');
    expect(warning).toHaveBeenCalledTimes(count);
  });

  it('registers the recommended MCP quick-add command used by the sidebar', () => {
    const registerCommand = vi.fn().mockReturnValue({ dispose: () => undefined });
    (vscode as { commands: { registerCommand: typeof registerCommand } }).commands = { registerCommand };

    registerCommands({ subscriptions: [] } as never, () => undefined);

    expect(registerCommand.mock.calls.map(call => call[0])).toContain('atlasmind.mcpServers.addRecommended');
  });

  it('registers the one-click recommended MCP installer command', () => {
    const registerCommand = vi.fn().mockReturnValue({ dispose: () => undefined });
    (vscode as { commands: { registerCommand: typeof registerCommand } }).commands = { registerCommand };

    registerCommands({ subscriptions: [] } as never, () => undefined);

    expect(registerCommand.mock.calls.map(call => call[0])).toContain('atlasmind.mcpServers.installRecommended');
  });

  it('registers the dedicated Website Studio command', () => {
    const registerCommand = vi.fn().mockReturnValue({ dispose: () => undefined });
    (vscode as { commands: { registerCommand: typeof registerCommand } }).commands = { registerCommand };

    registerCommands({ subscriptions: [] } as never, () => undefined);

    expect(registerCommand.mock.calls.map(call => call[0])).toContain('atlasmind.openWebsiteStudio');
  });

  it('registers both reviewed-PR local-CI commands', () => {
    const registerCommand = vi.fn().mockReturnValue({ dispose: () => undefined });
    (vscode as unknown as { commands: { registerCommand: typeof registerCommand } }).commands = { registerCommand };

    registerCommands({ subscriptions: [] } as never, () => undefined);

    const commands = registerCommand.mock.calls.map(call => call[0]);
    expect(commands).toContain('atlasmind.localCi.patchRepository');
    expect(commands).toContain('atlasmind.localCi.runReviewedPullRequest');
  });

  it('toggles dry run in the user settings, and turns an unreadable value off', async () => {
    const registerCommand = vi.fn().mockReturnValue({ dispose: () => undefined });
    (vscode as unknown as { commands: { registerCommand: typeof registerCommand } }).commands = { registerCommand };
    registerCommands({ subscriptions: [] } as never, () => undefined);
    const toggle = registerCommand.mock.calls.find(call => call[0] === 'atlasmind.toggleDryRun')?.[1] as () => Promise<void>;
    expect(toggle).toBeTypeOf('function');

    const update = vi.fn().mockResolvedValue(undefined);
    let stored: unknown = undefined;
    vi.mocked(vscode.workspace.getConfiguration).mockReturnValue({
      get: (() => stored) as never,
      update,
    } as never);
    const showInformationMessage = vi.fn().mockResolvedValue(undefined);
    (vscode as unknown as { window: { showInformationMessage: typeof showInformationMessage } }).window = { showInformationMessage };
    (vscode as unknown as { ConfigurationTarget: { Global: number } }).ConfigurationTarget = { Global: 1 };

    await toggle();
    expect(update).toHaveBeenLastCalledWith('dryRun.enabled', true, 1);

    stored = 'garbled';
    await toggle();
    expect(update).toHaveBeenLastCalledWith('dryRun.enabled', false, 1);
    expect(showInformationMessage.mock.calls.at(-1)?.[0]).toContain('off from the next turn');
  });
});

describe('RECOMMENDED_MCP_SERVERS', () => {
  it('does not use the deprecated broken GitHub server slug pattern', () => {
    const brokenPattern = /github\.com\/modelcontextprotocol\/server-/i;

    for (const server of RECOMMENDED_MCP_SERVERS) {
      expect(server.installUrl).toMatch(/^https:\/\//);
      expect(server.docsUrl).toMatch(/^https:\/\//);
      expect(server.installUrl).not.toMatch(brokenPattern);
      expect(server.docsUrl).not.toMatch(brokenPattern);
    }
  });

  it('declares provenance metadata for UI badges in the MCP picker', () => {
    const allowedProvenance = new Set(['official', 'community', 'registry', 'archived']);

    for (const server of RECOMMENDED_MCP_SERVERS) {
      expect(typeof server.provenance).toBe('string');
      expect(allowedProvenance.has(server.provenance)).toBe(true);
    }

    expect(RECOMMENDED_MCP_SERVERS.find(server => server.id === 'mcp-server-github')?.provenance).toBe('official');
    expect(RECOMMENDED_MCP_SERVERS.find(server => server.id === 'mcp-server-slack')?.provenance).toBe('community');
    expect(RECOMMENDED_MCP_SERVERS.find(server => server.id === 'mcp-server-buzz')?.provenance).toBe('official');
    expect(RECOMMENDED_MCP_SERVERS.find(server => server.id === 'mcp-server-postgres')?.provenance).toBe('archived');
  });

  it('provides audited connection guidance for every recommended MCP preset', () => {
    for (const server of RECOMMENDED_MCP_SERVERS) {
      const starter = getRecommendedMcpStarterDetails(server.id);
      expect(['prefill', 'manual']).toContain(starter.setupMode);
      expect(typeof starter.note).toBe('string');
      expect(starter.note.length).toBeGreaterThan(20);
    }

    // These catalogue presets are now guided prefills — the wizard fills the
    // command and asks only for credentials (with a step-by-step how-to), so a
    // novice never lands in a blank Advanced form.
    const guidedPrefillIds = [
      // Batch 1 (platform servers)
      'mcp-server-github',
      'mcp-server-entra',
      'mcp-server-m365',
      'mcp-server-shopify',
      'mcp-server-woocommerce',
      'mcp-server-wordpress',
      'mcp-server-webflow',
      'mcp-server-wix',
      'mcp-server-youtube',
      'mcp-server-meta',
      'mcp-server-x',
      // Batch 2 (cloud / data / devops / comms / payments)
      'mcp-server-aws',
      'mcp-server-gcp',
      'mcp-server-cloudflare',
      'mcp-server-cloudflare-workers',
      'mcp-server-appledev',
      'mcp-server-mysql',
      'mcp-server-mongodb',
      'mcp-server-elasticsearch',
      'mcp-server-rabbitmq',
      'mcp-server-sqs',
      'mcp-server-sendgrid',
      'mcp-server-circleci',
      'mcp-server-grafana',
      'mcp-server-prometheus',
      'mcp-server-jira',
      'mcp-server-buzz',
      'mcp-server-trello',
      'mcp-server-stripe',
    ];
    for (const id of guidedPrefillIds) {
      const starter = getRecommendedMcpStarterDetails(id);
      expect(RECOMMENDED_MCP_SERVERS.some(server => server.id === id)).toBe(true);
      expect(starter.setupMode).toBe('prefill');
      // A prefill server must give AtlasMind an endpoint it can launch.
      expect(starter.transport === 'http' ? Boolean(starter.url) : Boolean(starter.command)).toBe(true);
    }

    // Community / low-adoption servers kept guided-manual (flagged for review) —
    // still prefilled with a pinned command + inputs so the wizard hand-holds.
    const guidedManualWithCommand = ['mcp-server-twitch', 'mcp-server-linkedin', 'mcp-server-openai', 'mcp-server-apns'];
    for (const id of guidedManualWithCommand) {
      const starter = getRecommendedMcpStarterDetails(id);
      expect(starter.setupMode).toBe('manual');
      expect(Boolean(starter.command)).toBe(true);
      expect((starter.safetyNote ?? '').length).toBeGreaterThan(0);
    }

    // Servers whose credentials must sit on the command line (no env option):
    // kept guided-manual WITHOUT a prefilled command so AtlasMind never stores a
    // secret in config — they route to Advanced with full step-by-step guidance.
    const guidedManualNoSecretInConfig = ['mcp-server-twilio', 'mcp-server-jenkins'];
    for (const id of guidedManualNoSecretInConfig) {
      const starter = getRecommendedMcpStarterDetails(id);
      expect(starter.setupMode).toBe('manual');
      expect(Boolean(starter.command)).toBe(false); // no endpoint → routes to Advanced
      expect((starter.credentialHelpUrl ?? '').length).toBeGreaterThan(0);
      expect((starter.safetyNote ?? '').length).toBeGreaterThan(0);
    }

    // Every upgraded server hand-holds: prerequisites + credential steps present.
    for (const id of [...guidedPrefillIds, ...guidedManualWithCommand, ...guidedManualNoSecretInConfig]) {
      const starter = getRecommendedMcpStarterDetails(id);
      expect((starter.prerequisites ?? []).length).toBeGreaterThan(0);
      expect((starter.credentialSteps ?? []).length).toBeGreaterThan(0);
    }

    // No recommended input stores a secret as a command-line argument (secrets
    // must go to SecretStorage via env, per the safety rule).
    for (const server of RECOMMENDED_MCP_SERVERS) {
      for (const input of getRecommendedMcpStarterDetails(server.id).inputs ?? []) {
        if (input.kind === 'secret') {
          expect(input.target).toBe('env');
        }
      }
    }

    // Spot-check batch-2 safety defaults.
    expect(getRecommendedMcpStarterDetails('mcp-server-mongodb').args).toContain('--readOnly');
    expect(getRecommendedMcpStarterDetails('mcp-server-cloudflare').args?.some(a => a.startsWith('mcp-remote'))).toBe(true);
    const awsReadOnly = getRecommendedMcpStarterDetails('mcp-server-aws').inputs?.find(i => i.key === 'READ_OPERATIONS_ONLY');
    expect(awsReadOnly?.defaultValue).toBe('true');

    // Every recommended input carries plain-language help text.
    for (const server of RECOMMENDED_MCP_SERVERS) {
      for (const input of getRecommendedMcpStarterDetails(server.id).inputs ?? []) {
        expect(typeof input.help).toBe('string');
        expect(input.help.length).toBeGreaterThan(0);
      }
    }

    expect(getRecommendedMcpStarterDetails('mcp-server-filesystem')).toMatchObject({
      setupMode: 'prefill',
      transport: 'stdio',
      command: 'npx',
    });
    expect(getRecommendedMcpStarterDetails('mcp-server-git')).toMatchObject({
      setupMode: 'prefill',
      transport: 'stdio',
      command: 'uvx',
      args: ['mcp-server-git'],
    });
    expect(getRecommendedMcpStarterDetails('mcp-server-gitkraken')).toMatchObject({
      setupMode: 'prefill',
      transport: 'stdio',
      command: 'gk',
      args: ['mcp'],
    });
    expect(getRecommendedMcpStarterDetails('mcp-server-work-timer')).toMatchObject({
      setupMode: 'prefill',
      transport: 'stdio',
      command: 'node',
      args: ['${userHome}/Work-Timer/dist/mcp/server.js'],
    });
    expect(getRecommendedMcpStarterDetails('mcp-server-contrast-checker')).toMatchObject({
      setupMode: 'prefill',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', 'contrast-checker-mcp'],
    });
    expect(RECOMMENDED_MCP_SERVERS.find(server => server.id === 'mcp-server-contrast-checker')?.provenance).toBe('community');
    expect(getRecommendedMcpStarterDetails('mcp-server-git').runtimeInstalls?.win32?.[0]?.packageId).toBe('astral-sh.uv');
    expect(getRecommendedMcpStarterDetails('mcp-server-git').runtimeInstalls?.darwin?.[0]?.packageManager).toBe('brew');
    expect(getRecommendedMcpStarterDetails('mcp-server-git').runtimeInstalls?.linux?.length).toBeGreaterThan(0);
    expect(getRecommendedMcpStarterDetails('mcp-server-gitkraken').runtimeInstalls?.win32?.[0]?.packageId).toBe('GitKraken.cli');
    expect(getRecommendedMcpStarterDetails('mcp-server-gitkraken').runtimeInstalls?.darwin?.[0]?.packageManager).toBe('brew');
    // GitHub and M365 are now guided prefills (Docker image / npx package with
    // step-by-step credential how-to), not blank-form manual setups.
    expect(getRecommendedMcpStarterDetails('mcp-server-github')).toMatchObject({
      setupMode: 'prefill',
      transport: 'stdio',
      command: 'docker',
    });
    expect(getRecommendedMcpStarterDetails('mcp-server-github').runtimeInstalls?.win32?.[0]?.packageId).toBe('Docker.DockerDesktop');
    expect(getRecommendedMcpStarterDetails('mcp-server-m365')).toMatchObject({
      setupMode: 'prefill',
      transport: 'stdio',
      command: 'npx',
    });
    // M365 defaults to read-only for novices (write is an explicit opt-in).
    expect(getRecommendedMcpStarterDetails('mcp-server-m365').args).toContain('--read-only');
  });
});
