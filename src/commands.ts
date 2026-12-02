import * as vscode from 'vscode';
import * as path from 'path';
import { pathToFileURL } from 'node:url';
import type { AtlasMindContext } from './extension.js';
import { describeLocalModel, getConfiguredLocalEndpoints, resetAcpProbeCache, type LocalEchoAdapter } from './providers/index.js';
import { describeUnslothHeldBack } from './providers/unslothStudio.js';
import type { AgentDefinition, McpServerConfig, ProviderId, SkillDefinition, SkillScanResult } from './types.js';
import type { SettingsPageId, SettingsPanelTarget } from './views/settingsPanel.js';
import { TaskProfiler } from './core/taskProfiler.js';
import { RECOMMENDED_MCP_SERVERS, getRecommendedMcpStarterDetails } from './constants.js';
import { buildSkillDraftPrompt, extractGeneratedSkillCode, toSuggestedSkillId } from './core/skillDrafting.js';
import { formatCostAdaptive } from './core/currencyFormatter.js';
import { pickWorkspaceFolder } from './utils/workspacePicker.js';
import { ssotHomeForWrite, ssotHomeRoot } from './utils/workspaceRoots.js';
import { hasAiInstructionSyncFile, scanAiInstructionFiles, syncAiInstructionFiles } from './utils/aiInstructionSync.js';
import { getSelectedSessionRenameTarget, postSidebarSummaryToChat } from './views/treeViews.js';
import { checkStarterRuntime, runRuntimeInstallPlan } from './mcp/mcpRuntime.js';
import type { AcpBridgeTreeItem, ChatSessionTreeItem, DiscoveryFinderItem, McpServerTreeItem, ModelProviderTreeItem, ModelTreeItem, SessionFolderTreeItem, SkillFolderTreeItem, SkillTreeItem } from './views/treeViews.js';
import { parseCustomDebtMarkers } from './core/debtRegister.js';
import { readDryRunSetting } from './core/dryRun.js';
import { describeInstallPlan } from './ard/ardInstaller.js';
import { hideModelSidebarEntry, type ModelSidebarHiddenEntry } from './views/modelSidebarVisibility.js';
import { resolveAgentSkillPolicy } from './core/skillsRegistry.js';
import { PROJECT_DASHBOARD_VIEW_TYPE } from './views/webviewUtils.js';
import {
  readStartupApprovalMode,
  SESSION_APPROVAL_LEVELS,
  SESSION_APPROVAL_MODES,
  type SessionApprovalMode,
} from './core/approvalModes.js';

const SKILL_LEARNING_WARNING =
  'Experimental skill learning uses model tokens and may generate incorrect or unsafe code. ' +
  'Atlas will security-scan generated drafts and any imported draft stays disabled until you review it.';

const FALLBACK_EXTENSION_ID = 'JoelBondoux.atlasmind';
const GETTING_STARTED_WALKTHROUGH_ID = 'atlasmind.getStarted';
const MEMORY_NEEDS_UPDATE_CONTEXT_KEY = 'atlasmind.memoryNeedsUpdate';
const SSOT_PRESENT_CONTEXT_KEY = 'atlasmind.ssotPresent';
const DISABLED_SKILL_IDS_STORAGE_KEY = 'atlasmind.disabledSkillIds';
const CUSTOM_SKILLS_STORAGE_KEY = 'atlasmind.customSkills';
const CUSTOM_SKILL_FOLDERS_STORAGE_KEY = 'atlasmind.customSkillFolders';
const ATLASMIND_COLLAPSIBLE_TREE_VIEW_IDS = [
  'atlasmind.projectRunsView',
  'atlasmind.sessionsView',
  'atlasmind.memoryView',
  'atlasmind.agentsView',
  'atlasmind.skillsView',
  'atlasmind.mcpServersView',
  'atlasmind.discoveryView',
  'atlasmind.modelsView',
  'atlasmind.projectDirectorView',
] as const;

type SessionFolderQuickPickItem = vscode.QuickPickItem & {
  folderId?: string;
  createNew?: boolean;
  clearFolder?: boolean;
};

type RecommendedMcpServerSelection = typeof RECOMMENDED_MCP_SERVERS[number];

type RecommendedMcpRuntimeBootstrapResult = {
  ready: boolean;
  message?: string;
  installedRuntime?: string;
};

export function getGettingStartedWalkthroughTarget(context: vscode.ExtensionContext): string {
  const extensionPackage = context.extension.packageJSON as { publisher?: unknown; name?: unknown };
  const publisher = typeof extensionPackage.publisher === 'string'
    ? extensionPackage.publisher
    : 'JoelBondoux';
  const name = typeof extensionPackage.name === 'string'
    ? extensionPackage.name
    : 'atlasmind';
  const extensionId = publisher && name ? `${publisher}.${name}` : FALLBACK_EXTENSION_ID;
  return `${extensionId}#${GETTING_STARTED_WALKTHROUGH_ID}`;
}

export async function collapseAtlasMindSidebarTrees(): Promise<void> {
  for (const viewId of ATLASMIND_COLLAPSIBLE_TREE_VIEW_IDS) {
    try {
      await vscode.commands.executeCommand(`workbench.actions.treeView.${viewId}.collapseAll`);
    } catch {
      // Ignore missing built-in collapse actions so one view does not block the rest.
    }
  }
}

async function resolveRecommendedMcpServerSelection(initialSelection?: { id?: unknown; name?: unknown; description?: unknown }): Promise<RecommendedMcpServerSelection | undefined> {
  const presetId = typeof initialSelection?.id === 'string' ? initialSelection.id : undefined;
  const selectedServer = presetId
    ? RECOMMENDED_MCP_SERVERS.find(server => server.id === presetId)
    : undefined;

  if (selectedServer) {
    return selectedServer;
  }

  const selection = await vscode.window.showQuickPick(
    RECOMMENDED_MCP_SERVERS.map(server => ({
      label: server.name,
      description: server.id,
      detail: server.description,
      server,
    })),
    {
      title: 'Add a recommended MCP server',
      placeHolder: 'Choose a curated MCP server to install or prefill.',
      ignoreFocusOut: true,
      matchOnDescription: true,
      matchOnDetail: true,
    },
  );

  return selection?.server;
}

function buildRecommendedMcpInstallConfig(server: RecommendedMcpServerSelection): Omit<McpServerConfig, 'id'> | undefined {
  const starter = getRecommendedMcpStarterDetails(server.id);
  if (starter.setupMode !== 'prefill') {
    return undefined;
  }
  // Servers that need required inputs (credentials, connection URLs) cannot be
  // one-click installed from the quick pick — route them to the guided wizard.
  if (starter.inputs?.some(input => input.required)) {
    return undefined;
  }

  if (starter.transport === 'http' && starter.url) {
    return {
      name: server.name,
      transport: 'http',
      url: starter.url,
      enabled: true,
    };
  }

  if (starter.transport === 'stdio' && starter.command) {
    return {
      name: server.name,
      transport: 'stdio',
      command: starter.command,
      args: starter.args ?? [],
      enabled: true,
    };
  }

  return undefined;
}

async function openRecommendedMcpAddWorkspace(atlas: AtlasMindContext, server: RecommendedMcpServerSelection, statusMessage: string, statusKind: 'info' | 'success' | 'warning' | 'error' = 'info'): Promise<void> {
  const { McpPanel } = await import('./views/mcpPanel.js');
  McpPanel.createOrShow(
    atlas.extensionContext,
    atlas.mcpServerRegistry,
    () => atlas.skillsRefresh.fire(),
    {
      page: statusKind === 'success' ? 'servers' : 'add',
      recommendedServerId: server.id,
      statusKind,
      statusMessage,
    },
    { toolGrants: atlas },
  );
}

async function ensureRecommendedMcpRuntimeAvailable(
  server: RecommendedMcpServerSelection,
  config: Omit<McpServerConfig, 'id'>,
): Promise<RecommendedMcpRuntimeBootstrapResult> {
  const runtimeCommand = config.transport === 'stdio' ? config.command : undefined;
  const check = checkStarterRuntime(server.id, runtimeCommand);

  if (check.status === 'ready') {
    return { ready: true };
  }

  if (check.status === 'manual') {
    return { ready: false, message: `${server.name} still needs setup. ${check.message}` };
  }

  // Confirm before installing anything (AtlasMind confirm-before-install policy).
  const installLabel = `Install ${check.plan.displayName}`;
  const choice = await vscode.window.showInformationMessage(
    `${server.name} needs ${check.plan.displayName}, which is not installed yet.`,
    {
      modal: true,
      detail: `AtlasMind will run:\n\n${check.plan.humanCommand}\n\nNothing is installed until you choose "${installLabel}".`,
    },
    installLabel,
  );

  if (choice !== installLabel) {
    return {
      ready: false,
      message: `${server.name} still needs ${check.plan.displayName}. AtlasMind did not install anything. You can run "${check.plan.humanCommand}" yourself, reload VS Code, and try again.`,
    };
  }

  const result = await vscode.window.withProgress(
    {
      location: vscode.ProgressLocation.Notification,
      title: `AtlasMind: installing ${check.plan.displayName}`,
      cancellable: false,
    },
    async progress => runRuntimeInstallPlan(check.runtimeCommand, check.plan, message => progress.report({ message })),
  );

  if (result.ok) {
    return { ready: true, installedRuntime: check.plan.displayName, message: `${result.message} for ${server.name}.` };
  }
  return { ready: false, message: result.message };
}

/**
 * Registers all AtlasMind commands declared in package.json.
 */
export function registerCommands(
  context: vscode.ExtensionContext,
  getAtlas: () => AtlasMindContext | undefined,
  getStartupStatusMessage: () => string = () => 'AtlasMind is still activating. Try again in a moment.',
): void {
  const requireAtlas = (): AtlasMindContext | undefined => {
    const atlas = getAtlas();
    if (!atlas) {
      void vscode.window.showInformationMessage(getStartupStatusMessage());
      return undefined;
    }
    return atlas;
  };

  const syncProjectMemoryFreshnessContext = async (
    workspaceFolder: vscode.WorkspaceFolder | undefined,
  ): Promise<{ hasImportedEntries: boolean; isStale: boolean; staleEntryCount: number }> => {
    if (!workspaceFolder) {
      await vscode.commands.executeCommand('setContext', SSOT_PRESENT_CONTEXT_KEY, false);
      await vscode.commands.executeCommand('setContext', MEMORY_NEEDS_UPDATE_CONTEXT_KEY, false);
      return { hasImportedEntries: false, isStale: false, staleEntryCount: 0 };
    }

    const { getProjectMemoryFreshness } = await import('./bootstrap/bootstrapper.js');
    const status = await getProjectMemoryFreshness(workspaceFolder.uri);
    await vscode.commands.executeCommand('setContext', SSOT_PRESENT_CONTEXT_KEY, true);
    await vscode.commands.executeCommand('setContext', MEMORY_NEEDS_UPDATE_CONTEXT_KEY, status.isStale);
    return {
      hasImportedEntries: status.hasImportedEntries,
      isStale: status.isStale,
      staleEntryCount: status.staleEntryCount,
    };
  };

  const runProjectMemoryImport = async (
    workspaceFolder: vscode.WorkspaceFolder,
    successPrefix: string,
  ): Promise<void> => {
    const atlas = requireAtlas();
    if (!atlas) {
      return;
    }

    const { importProject } = await import('./bootstrap/bootstrapper.js');
    const result = await importProject(workspaceFolder.uri, atlas);
    await syncProjectMemoryFreshnessContext(workspaceFolder);
    const typeNote = result.projectType ? ` Detected type: ${result.projectType}.` : '';

    // Auto-sync any AI instruction files found in the workspace (CLAUDE.md, .cursorrules, etc.)
    const workspaceRoot = workspaceFolder.uri.fsPath;
    let instructionNote = '';
    if (!hasAiInstructionSyncFile(workspaceRoot)) {
      const instructionFiles = scanAiInstructionFiles(workspaceRoot);
      if (instructionFiles.length > 0) {
        const syncResult = await syncAiInstructionFiles(
          workspaceRoot,
          instructionFiles.map(f => f.relativePath),
        );
        instructionNote = syncResult.success
          ? ` AI instructions synced from ${syncResult.synced.length} file${syncResult.synced.length === 1 ? '' : 's'}.`
          : ` AI instruction sync failed: ${syncResult.summary}`;
      }
    }

    vscode.window.showInformationMessage(
      `${successPrefix}: ${result.entriesCreated} memory entries created, ${result.entriesSkipped} skipped.${typeNote}${instructionNote}`,
    );
  };

  /**
   * Write the producer's report into the repository.
   *
   * Each register is read in its own try/catch, and a failure leaves that
   * section `undefined` rather than empty — the report then states the gap
   * instead of implying there is nothing to report. A single wrapper would make
   * one unreadable register look like a project with no risks.
   */
  const generateProducerReport = async (): Promise<void> => {
    const atlas = requireAtlas();
    if (!atlas) { return; }
    // The report is read from and written into project memory: the SSOT home.
    const target = ssotHomeForWrite('Open a project folder before generating a producer report.');
    if ('message' in target) {
      void (target.refused ? vscode.window.showWarningMessage(target.message) : vscode.window.showInformationMessage(target.message));
      return;
    }
    const folder = target.folder;

    const [{ buildProducerReportInput }, { buildProducerReport }, fs, path] = await Promise.all([
      import('./core/producerReportGather.js'),
      import('./core/producerReport.js'),
      import('node:fs/promises'),
      import('node:path'),
    ]);

    const root = folder.uri.fsPath;
    const ssotPath = vscode.workspace.getConfiguration('atlasmind').get<string>('ssotPath', 'project_memory');

    let roadmapMarkdown: string | undefined;
    try {
      roadmapMarkdown = await fs.readFile(path.join(root, ssotPath, 'roadmap', 'improvement-plan.md'), 'utf8');
    } catch { roadmapMarkdown = undefined; }

    let version: string | undefined;
    try {
      version = (JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as { version?: string }).version;
    } catch { version = undefined; }

    const { modelCatalogFreshness } = await import('./providers/modelCatalogFreshness.js');

    // A comparison is only made when one is nominated. AtlasMind choosing a
    // flagship on the user's behalf would be deciding what their saving is a
    // saving *against*, which is the substance of the claim rather than a
    // default.
    const costRecords = atlas.costTracker.getWorkspaceRecords();
    let comparisonNote: string | undefined;
    const comparisonModelId = vscode.workspace.getConfiguration('atlasmind')
      .get<string>('cost.comparisonModel', '').trim();
    if (comparisonModelId) {
      const { describeCounterfactual, summarizeCounterfactual } =
        await import('./core/counterfactualPricing.js');
      const info = atlas.modelRouter.getModelInfo(comparisonModelId);
      comparisonNote = info
        ? describeCounterfactual(summarizeCounterfactual(costRecords, {
            modelId: comparisonModelId,
            displayName: info.name || comparisonModelId,
            inputPricePer1k: info.inputPricePer1k,
            outputPricePer1k: info.outputPricePer1k,
            // The router's own cache-read rate, rather than a rate invented
            // here. A model with no cache-write price simply refuses records
            // that used one.
            cachedInputPricePer1k: atlas.modelRouter.cacheReadPricePer1k(info),
            ...(info.cachedInputPricePer1k !== undefined
              ? { cacheWritePricePer1k: info.cachedInputPricePer1k }
              : {}),
          }))
        : `No comparison was made: "${comparisonModelId}" is not a model AtlasMind knows the price of.`;
    }

    const input = buildProducerReportInput({
      projectName: folder.name,
      generatedAt: new Date(),
      // Every cost figure below is arithmetic against a committed price table, so
      // the report states how old that table is rather than leaving a reader to
      // assume the numbers are current.
      pricingNote: modelCatalogFreshness(new Date()).note,
      ...(comparisonNote ? { comparisonNote } : {}),
      ...(version ? { version } : {}),
      ...(roadmapMarkdown !== undefined ? { roadmapMarkdown } : {}),
      ...(atlas.riskOversightManager.getConfig() ? { riskConfig: atlas.riskOversightManager.getConfig()! } : {}),
      ...(atlas.deliveryManager.getConfig() ? { deliveryConfig: atlas.deliveryManager.getConfig()! } : {}),
      costRecords: atlas.costTracker.getWorkspaceRecords(),
    });

    const artifacts = buildProducerReport(input);
    // `operations/`, not a new `reports/`: SSOT_FOLDERS is a declared set, and a
    // folder outside it is not something the memory manager or a purge knows
    // about. A status report is an operational artefact, alongside delivery.json
    // and project-director.json.
    const outDir = path.join(root, ssotPath, 'operations');
    await fs.mkdir(outDir, { recursive: true });
    const mdPath = path.join(outDir, 'producer-report.md');
    await Promise.all([
      fs.writeFile(mdPath, artifacts.markdown, 'utf8'),
      fs.writeFile(path.join(outDir, 'producer-report.html'), artifacts.html, 'utf8'),
      // The model, for a portal or an MCP server to consume without a second
      // gatherer. Written every time, so the three never drift apart.
      fs.writeFile(path.join(outDir, 'producer-report.json'), artifacts.json, 'utf8'),
    ]);

    const open = await vscode.window.showInformationMessage(
      `Producer report written to ${ssotPath}/operations/ (markdown, HTML and JSON).`,
      'Open report',
    );
    if (open === 'Open report') {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(vscode.Uri.file(mdPath)));
    }
  };

  /**
   * Prepare the report for GitHub Pages.
   *
   * Deliberately two commands rather than one flag on the first: generating a
   * report for yourself and preparing one for the open internet are different
   * decisions, and a single command with a setting would let the second happen
   * because of a checkbox somebody ticked weeks ago.
   */
  const publishProducerReport = async (): Promise<void> => {
    const atlas = requireAtlas();
    if (!atlas) { return; }
    const target = ssotHomeForWrite('Open a project folder before publishing a producer report.');
    if ('message' in target) {
      void (target.refused ? vscode.window.showWarningMessage(target.message) : vscode.window.showInformationMessage(target.message));
      return;
    }
    const folder = target.folder;

    const config = vscode.workspace.getConfiguration('atlasmind');
    const [{ decidePublication, buildPublishableReport }, { renderProducerReportHtml, renderProducerReportMarkdown }, fs, path] =
      await Promise.all([
        import('./core/producerReportPublication.js'),
        import('./core/producerReport.js'),
        import('node:fs/promises'),
        import('node:path'),
      ]);

    const root = folder.uri.fsPath;
    const ssotPath = config.get<string>('ssotPath', 'project_memory');
    const dataPath = path.join(root, ssotPath, 'operations', 'producer-report.json');

    let data;
    try {
      data = JSON.parse(await fs.readFile(dataPath, 'utf8'));
    } catch {
      void vscode.window.showWarningMessage(
        'No producer report to publish yet. Run "AtlasMind: Generate Producer Report" first.',
      );
      return;
    }

    // Asked at the moment it matters rather than cached: a repository can be
    // made public between one publication and the next, and the warning is only
    // worth anything if it describes the repository as it is now.
    let visibility: 'public' | 'private' | 'unknown' = 'unknown';
    try {
      const { runGhOrThrow } = await import('./core/ghClient.js');
      const raw = (await runGhOrThrow(root, ['repo', 'view', '--json', 'visibility', '-q', '.visibility'])).trim().toLowerCase();
      visibility = raw === 'public' ? 'public' : raw === 'private' || raw === 'internal' ? 'private' : 'unknown';
    } catch { visibility = 'unknown'; }

    const decision = decidePublication(
      {
        enabled: config.get<boolean>('producerReport.publishEnabled', false),
        sections: {
          risks: config.get<boolean>('producerReport.publishRisks', false),
          cost: config.get<boolean>('producerReport.publishCost', false),
        },
      },
      visibility,
    );

    if (!decision.publish) {
      void vscode.window.showInformationMessage(
        `${decision.reason ?? 'Nothing to publish.'} Turn on "atlasmind.producerReport.publishEnabled" to prepare a page.`,
      );
      return;
    }

    const confirmed = await vscode.window.showWarningMessage(
      `Prepare a public status page for ${folder.name}?`,
      {
        modal: true,
        detail: [
          ...decision.warnings,
          '',
          `Will publish: ${decision.publishedSections.join(', ')}.`,
          decision.withheldSections.length > 0
            ? `Withheld: ${decision.withheldSections.join(', ')}.`
            : 'Nothing withheld.',
        ].join('\n'),
      },
      'Prepare page',
    );
    if (confirmed !== 'Prepare page') { return; }

    const publishable = buildPublishableReport(data, decision);
    const siteDir = path.join(root, ssotPath, 'operations', 'producer-site');
    await fs.mkdir(siteDir, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(siteDir, 'index.html'), renderProducerReportHtml(publishable.data), 'utf8'),
      fs.writeFile(path.join(siteDir, 'index.md'), renderProducerReportMarkdown(publishable.data), 'utf8'),
      fs.writeFile(path.join(siteDir, 'producer-report.json'), `${JSON.stringify(publishable.data, null, 2)}\n`, 'utf8'),
    ]);

    void vscode.window.showInformationMessage(
      `Public page prepared in ${ssotPath}/operations/producer-site/. `
      + 'Point GitHub Pages at that folder, or copy it into your Pages source, to serve it.',
    );
  };

  /**
   * Write the Pages deploy workflow, once, after saying what it means.
   *
   * GitHub Pages cannot serve an arbitrary folder, so the prepared site needs a
   * workflow to upload it. Three properties matter and all three are visible in
   * the code rather than only in the dialog: the YAML is a **constant** in
   * `producerPortalPlan` (executable content with permission to publish is not
   * something a model should be writing), the write is **create-only** (an
   * existing file is somebody's, possibly edited, and is never overwritten),
   * and the workflow runs on **manual dispatch only** — adding it publishes
   * nothing, and each publication stays an act.
   */
  const addProducerPortalWorkflow = async (): Promise<void> => {
    // The workflow uploads a folder inside project memory, so it belongs to the
    // repository that holds project memory — the SSOT home.
    const home = ssotHomeForWrite('Open a project folder first.');
    if ('message' in home) {
      void (home.refused ? vscode.window.showWarningMessage(home.message) : vscode.window.showInformationMessage(home.message));
      return;
    }
    const folder = home.folder;
    const [{ producerPortalWorkflow, PRODUCER_PORTAL_WORKFLOW_PATH }, fs, path] = await Promise.all([
      import('./core/producerPortalPlan.js'),
      import('node:fs/promises'),
      import('node:path'),
    ]);
    const root = folder.uri.fsPath;
    const config = vscode.workspace.getConfiguration('atlasmind');
    const sitePath = `${config.get<string>('ssotPath', 'project_memory')}/operations/producer-site`;
    const target = path.join(root, PRODUCER_PORTAL_WORKFLOW_PATH);

    try {
      await fs.stat(target);
      void vscode.window.showInformationMessage(
        `${PRODUCER_PORTAL_WORKFLOW_PATH} already exists and was left alone. Delete it first if you want a fresh copy.`,
      );
      return;
    } catch { /* absent, which is the case this command is for. */ }

    const confirmed = await vscode.window.showWarningMessage(
      `Add ${PRODUCER_PORTAL_WORKFLOW_PATH}?`,
      {
        modal: true,
        detail: [
          'It uploads the prepared report folder to GitHub Pages when you run it manually. It has no push trigger, so adding it publishes nothing.',
          '',
          `Uploads: ${sitePath}`,
          '',
          'A GitHub Pages site is public even when the repository is private, unless you are on Enterprise Cloud. Turning Pages on stays your decision, on GitHub.',
        ].join('\n'),
      },
      'Write the workflow',
    );
    if (confirmed !== 'Write the workflow') { return; }

    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, producerPortalWorkflow(sitePath), 'utf8');
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(target));
    await vscode.window.showTextDocument(document, { preview: false });
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('atlasmind.generateProducerReport', generateProducerReport),
    vscode.commands.registerCommand('atlasmind.publishProducerReport', publishProducerReport),
    vscode.commands.registerCommand('atlasmind.addProducerPortalWorkflow', addProducerPortalWorkflow),

    vscode.commands.registerCommand('atlasmind.openGettingStarted', async () => {
      await vscode.commands.executeCommand(
        'workbench.action.openWalkthrough',
        getGettingStartedWalkthroughTarget(context),
        false,
      );
    }),

    vscode.commands.registerCommand('atlasmind.openSettings', async (target?: SettingsPageId | SettingsPanelTarget) => {
      const { SettingsPanel } = await import('./views/settingsPanel.js');
      SettingsPanel.createOrShow(context, target, getAtlas());
    }),

    vscode.commands.registerCommand('atlasmind.openSettingsChat', async () => {
      const { SettingsPanel } = await import('./views/settingsPanel.js');
      SettingsPanel.createOrShow(context, 'chat', getAtlas());
    }),

    vscode.commands.registerCommand('atlasmind.openSettingsModels', async () => {
      const { SettingsPanel } = await import('./views/settingsPanel.js');
      SettingsPanel.createOrShow(context, 'models', getAtlas());
    }),

    vscode.commands.registerCommand('atlasmind.openSettingsSafety', async () => {
      const { SettingsPanel } = await import('./views/settingsPanel.js');
      SettingsPanel.createOrShow(context, 'safety', getAtlas());
    }),

    vscode.commands.registerCommand('atlasmind.openSettingsProject', async () => {
      const { SettingsPanel } = await import('./views/settingsPanel.js');
      SettingsPanel.createOrShow(context, 'project', getAtlas());
    }),

    vscode.commands.registerCommand('atlasmind.openSettingsTesting', async () => {
      const { SettingsPanel } = await import('./views/settingsPanel.js');
      SettingsPanel.createOrShow(context, 'testing', getAtlas());
    }),

    vscode.commands.registerCommand('atlasmind.localCi.patchRepository', async () => {
      const { patchRepositoryForReviewedPrLocalCi } = await import('./views/reviewedPrLocalCiCommands.js');
      await patchRepositoryForReviewedPrLocalCi();
    }),

    vscode.commands.registerCommand('atlasmind.localCi.runReviewedPullRequest', async () => {
      const { runReviewedPullRequestOnLocalCi } = await import('./views/reviewedPrLocalCiCommands.js');
      await runReviewedPullRequestOnLocalCi();
    }),

    vscode.commands.registerCommand('atlasmind.syncTestingProtocols', async () => {
      // The testing matrix and the workflow are project memory, so they are read
      // from — and the managed blocks written into — the SSOT home.
      const target = ssotHomeForWrite('No workspace open — open a folder first.');
      if ('message' in target) {
        void (target.refused ? vscode.window.showWarningMessage(target.message) : vscode.window.showInformationMessage(target.message));
        return;
      }
      const workspaceRoot = target.fsPath;
      const { readProjectTestingConfig } = await import('./core/testingConfigLoader.js');
      const config = readProjectTestingConfig(workspaceRoot);
      if (!config) {
        void vscode.window.showInformationMessage('No testing configuration saved yet — open Settings → Testing and save the matrix first.');
        return;
      }
      const { syncTestingProtocols, readWorkflowGuidanceInput } = await import('./utils/testingProtocolSync.js');
      const agents = getAtlas()?.agentRegistry?.listAgents() ?? [];
      const result = await syncTestingProtocols(
        workspaceRoot,
        config,
        agents,
        parseCustomDebtMarkers(
          vscode.workspace.getConfiguration('atlasmind').get<string[]>('debt.markers', []),
        ),
        readWorkflowGuidanceInput(workspaceRoot),
        vscode.workspace.getConfiguration('atlasmind').get<string>('ssotPath', 'project_memory'),
      );
      if (result.success) {
        void vscode.window.showInformationMessage(result.summary);
      } else {
        void vscode.window.showWarningMessage(result.summary);
      }
    }),

    vscode.commands.registerCommand('atlasmind.scaffoldTestingFramework', async () => {
      // Delegates rather than reimplementing. This command used to scaffold the
      // files and stop — no outbound protocol sync — so running it from the
      // palette left every external AI tool reading the previous methodology
      // set while the repository had just been scaffolded for the new one, and
      // its dialog never mentioned a sync so nothing looked wrong.
      const { runTestingScaffoldWithSync } = await import('./views/settingsPanel.js');
      await runTestingScaffoldWithSync(getAtlas());
    }),

    vscode.commands.registerCommand('atlasmind.compareModels', async () => {
      const { ModelComparisonPanel } = await import('./views/modelComparisonPanel.js');
      ModelComparisonPanel.createOrShow(getAtlas());
    }),

    vscode.commands.registerCommand('atlasmind.collapseAllSidebarTrees', async () => {
      await collapseAtlasMindSidebarTrees();
    }),

    vscode.commands.registerCommand('atlasmind.generateCommitMessage', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { generateCommitMessage } = await import('./views/commitMessageCommand.js');
      await generateCommitMessage(atlas);
    }),

    vscode.commands.registerCommand('atlasmind.openPersonalityProfile', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { PersonalityProfilePanel } = await import('./views/personalityProfilePanel.js');
      await PersonalityProfilePanel.createOrShow(context, atlas);
    }),

    vscode.commands.registerCommand('atlasmind.openChatPanel', async (target?: string | import('./views/chatPanel.js').ChatPanelTarget) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { ChatPanel } = await import('./views/chatPanel.js');
      ChatPanel.createOrShow(context, atlas, target);
    }),

    /**
     * Open chat wherever this user keeps it.
     *
     * Every hand-off — a dashboard button, a register finding, a roadmap pill —
     * means "put this in front of me", not "open a detached editor tab". They all
     * called `openChatPanel`, which always creates the tab, so a prompt sent from
     * a panel landed in the viewport while the user's actual chat sat in the
     * sidebar. `revealPreferredChatSurface` already encoded the right rule and
     * only a handful of callers used it.
     *
     * `openChatPanel` and `openChatView` stay as they are: they name a specific
     * surface and are the only way to ask for one deliberately.
     */
    vscode.commands.registerCommand('atlasmind.openChat', async (target?: string | import('./views/chatPanel.js').ChatPanelTarget) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { revealPreferredChatSurface } = await import('./views/chatPanel.js');
      await revealPreferredChatSurface(target);
    }),

    /**
     * Open a setup walkthrough, **rendered without a model**.
     *
     * The obvious implementation — open chat with `/acp` and submit it — does
     * not work, and fails silently. Slash commands are dispatched only by the
     * VS Code chat participant; the AtlasMind chat panel has no such handling,
     * so the text went to the orchestrator as an ordinary prompt. On a machine
     * with no provider configured, routing lands on the built-in echo model,
     * which answered "Answered from context." — teaching the user that setup
     * guides are broken, at the exact moment they most need one.
     *
     * Setup plans are **derived from observed configuration, never generated**,
     * so no model is needed to produce one. Rendering the plan directly and
     * posting it as an assistant message makes the guide work on a fresh
     * install with nothing configured at all, which is the only state in which
     * it is genuinely load-bearing.
     */
    vscode.commands.registerCommand('atlasmind.openSetupGuide', async (guide?: string) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }

      const [{ findSetupGuide, SETUP_GUIDES }, walkthrough, participant, { postSidebarSummaryToChat }] = await Promise.all([
        import('./core/setupGuideRegistry.js'),
        import('./core/setupWalkthrough.js'),
        import('./chat/participant.js'),
        import('./views/treeViews.js'),
      ]);

      const raw = (guide ?? '').trim().replace(/^\//, '').toLowerCase();
      const summary = findSetupGuide(raw);

      // No guide named, or one we do not have: show the index rather than
      // nothing. Someone who reached here wants to set *something* up.
      if (!summary) {
        const entries = await Promise.all(SETUP_GUIDES.map(async candidate => {
          const steps = await collectSetupSteps(candidate.id, atlas, participant).catch(() => []);
          const progress = walkthrough.summarizeSetupProgress(steps, candidate.stepIds);
          const next = walkthrough.nextSetupStep(steps, candidate.stepIds);
          return { guide: candidate, progress, ...(next ? { nextTitle: next.title } : {}) };
        }));
        await postSidebarSummaryToChat(atlas, 'Setup guides', walkthrough.renderSetupIndexMarkdown(entries));
        return;
      }

      const steps = await collectSetupSteps(summary.id, atlas, participant).catch(() => []);
      if (steps.length === 0) {
        await postSidebarSummaryToChat(
          atlas,
          `${summary.label} setup`,
          `AtlasMind could not read enough of this workspace's configuration to work out where you are with ${summary.label} setup. `
          + 'That is usually a permissions problem on the workspace folder rather than anything to do with the feature itself.',
        );
        return;
      }

      const progress = walkthrough.summarizeSetupProgress(steps, summary.stepIds);
      await postSidebarSummaryToChat(
        atlas,
        `${summary.label} setup`,
        walkthrough.renderSetupGuideMarkdown(summary, steps, progress),
      );
    }),

    /**
     * Finish setting up the ACP route for one vendor, from the Models tree.
     *
     * The sidebar could report that a subscription route was unfinished but
     * offered no way to finish it — the provider-level actions it inherited all
     * pointed at the vendor's *API* provider, so there was no control on the row
     * that did what the row was about.
     *
     * Whatever is missing, this is the single next step: not configured runs the
     * install-and-sign-in check (offering the walkthrough when the adapter is
     * absent), provider off turns it on, and a configured agent with no
     * discovered model refreshes.
     */
    vscode.commands.registerCommand('atlasmind.acp.setUpBridge', async (item?: { vendorId?: string; agentId?: string }) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const vendorId = typeof item?.vendorId === 'string' ? item.vendorId : '';
      if (!vendorId) {
        await vscode.commands.executeCommand('atlasmind.openModelProviders');
        return;
      }

      const acpProvider = atlas.modelRouter.listProviders().find(provider => provider.id === 'acp');
      const { parseAcpAgentSettings, findAcpBridge } = await import('./providers/acp.js');
      const bridge = findAcpBridge(vendorId);
      const configured = bridge
        ? parseAcpAgentSettings(vscode.workspace.getConfiguration('atlasmind').get<unknown>('acp.agents'))
          .some(agent => agent.id === bridge.agentId)
        : false;
      if (configured) {
        const { chooseAcpConsoleMode } = await import('./views/modelProviderPanel.js');
        if (!await chooseAcpConsoleMode(false)) {
          return;
        }
      }

      // Already configured and merely switched off: flipping it is the whole
      // job, and routing through the probe would re-ask a question already
      // answered.
      if (configured && acpProvider && !acpProvider.enabled) {
        await atlas.setProviderEnabled('acp', true);
        await atlas.refreshProviderModels(true);
        await atlas.refreshProviderHealth();
        atlas.modelsRefresh.fire();
        void vscode.window.showInformationMessage('ACP is enabled. Its models are now available to the router.');
        return;
      }

      if (configured && acpProvider?.enabled) {
        await atlas.refreshProviderModels(true);
        await atlas.refreshProviderHealth();
        atlas.modelsRefresh.fire();
        return;
      }

      const { useSubscriptionForProvider } = await import('./views/modelProviderPanel.js');
      await useSubscriptionForProvider(atlas, vendorId as ProviderId);
      atlas.modelsRefresh.fire();
    }),

    vscode.commands.registerCommand('atlasmind.acp.chooseConsoleMode', async () => {
      const { chooseAcpConsoleMode } = await import('./views/modelProviderPanel.js');
      await chooseAcpConsoleMode(true);
    }),

    vscode.commands.registerCommand('atlasmind.openChatView', async (target?: string | import('./views/chatPanel.js').ChatPanelTarget) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { ChatViewProvider } = await import('./views/chatPanel.js');
      await ChatViewProvider.open(target);
    }),

    vscode.commands.registerCommand('atlasmind.sessions.rename', async (item?: ChatSessionTreeItem | SessionFolderTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas) {
        return;
      }

      const target = item ?? getSelectedSessionRenameTarget();
      if (!target) {
        return;
      }

      if ('folder' in target && target.folder?.id) {
        const nextFolderName = await vscode.window.showInputBox({
          prompt: 'Rename session folder',
          value: target.folder.name,
          valueSelection: [0, target.folder.name.length],
          validateInput: value => value.trim().length > 0 ? undefined : 'Folder name is required.',
        });
        if (typeof nextFolderName !== 'string') {
          return;
        }

        atlas.sessionConversation.renameFolder(target.folder.id, nextFolderName);
        return;
      }

      if (!('session' in target) || !target.session?.id) {
        return;
      }

      const nextTitle = await vscode.window.showInputBox({
        prompt: 'Rename session',
        value: target.session.title,
        valueSelection: [0, target.session.title.length],
        validateInput: value => value.trim().length > 0 ? undefined : 'Session name is required.',
      });
      if (typeof nextTitle !== 'string') {
        return;
      }

      atlas.sessionConversation.renameSession(target.session.id, nextTitle);
    }),

    vscode.commands.registerCommand('atlasmind.sessions.createFolder', async () => {
      const atlas = requireAtlas();
      if (!atlas) {
        return;
      }

      const folderName = await vscode.window.showInputBox({
        prompt: 'Create a session folder',
        placeHolder: 'Release planning',
        validateInput: value => value.trim().length > 0 ? undefined : 'Folder name is required.',
      });
      if (typeof folderName !== 'string') {
        return;
      }

      atlas.sessionConversation.createFolder(folderName);
    }),

    vscode.commands.registerCommand('atlasmind.sessions.moveToFolder', async (item?: ChatSessionTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item?.session?.id) {
        return;
      }

      const folderItems: SessionFolderQuickPickItem[] = atlas.sessionConversation.listFolders().map(folder => ({
        label: folder.name,
        description: `${folder.sessionCount} session${folder.sessionCount === 1 ? '' : 's'}`,
        folderId: folder.id,
      }));
      const selection = await vscode.window.showQuickPick<SessionFolderQuickPickItem>([
        { label: '$(new-folder) New Folder', description: 'Create a new session folder', createNew: true },
        { label: '$(close) No Folder', description: 'Keep this session at the top level', clearFolder: true },
        ...folderItems,
      ], {
        placeHolder: `File "${item.session.title}" into a session folder`,
      });
      if (!selection) {
        return;
      }

      if (selection.createNew) {
        const folderName = await vscode.window.showInputBox({
          prompt: 'Create a session folder',
          placeHolder: 'Release planning',
          validateInput: value => value.trim().length > 0 ? undefined : 'Folder name is required.',
        });
        if (typeof folderName !== 'string') {
          return;
        }
        const folderId = atlas.sessionConversation.createFolder(folderName);
        if (folderId) {
          atlas.sessionConversation.assignSessionToFolder(item.session.id, folderId);
        }
        return;
      }

      if (selection.clearFolder) {
        atlas.sessionConversation.assignSessionToFolder(item.session.id, undefined);
        return;
      }

      atlas.sessionConversation.assignSessionToFolder(item.session.id, selection.folderId);
    }),

    vscode.commands.registerCommand('atlasmind.sessions.archive', async (item?: ChatSessionTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item?.session?.id) {
        return;
      }

      atlas.sessionConversation.archiveSession(item.session.id);
    }),

    vscode.commands.registerCommand('atlasmind.sessions.restore', async (item?: ChatSessionTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item?.session?.id) {
        return;
      }

      if (atlas.sessionConversation.unarchiveSession(item.session.id)) {
        atlas.sessionConversation.assignSessionToFolder(item.session.id, undefined);
      }
    }),

    vscode.commands.registerCommand('atlasmind.openModelProviders', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { ModelProviderPanel } = await import('./views/modelProviderPanel.js');
      ModelProviderPanel.createOrShow(context, atlas);
    }),

    vscode.commands.registerCommand('atlasmind.openSpecialistIntegrations', async () => {
      const { SpecialistIntegrationsPanel } = await import('./views/specialistIntegrationsPanel.js');
      SpecialistIntegrationsPanel.createOrShow(context);
    }),

    vscode.commands.registerCommand('atlasmind.openToolWebhooks', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { ToolWebhookPanel } = await import('./views/toolWebhookPanel.js');
      ToolWebhookPanel.createOrShow(context, atlas);
    }),

    vscode.commands.registerCommand('atlasmind.openAgentPanel', async (selectedAgentId?: string) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { AgentManagerPanel } = await import('./views/agentManagerPanel.js');
      AgentManagerPanel.createOrShowWithSelection(context, atlas, typeof selectedAgentId === 'string' ? selectedAgentId : null);
    }),

    vscode.commands.registerCommand('atlasmind.agents.toggleEnabled', async (agent?: AgentDefinition) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      if (!agent?.id) {
        return;
      }

      if (!atlas.agentRegistry.get(agent.id)) {
        return;
      }

      if (atlas.agentRegistry.isEnabled(agent.id)) {
        atlas.agentRegistry.disable(agent.id);
      } else {
        atlas.agentRegistry.enable(agent.id);
      }

      await atlas.extensionContext.globalState.update(
        'atlasmind.disabledAgentIds',
        atlas.agentRegistry.getDisabledIds(),
      );
      atlas.agentsRefresh.fire();
    }),

    vscode.commands.registerCommand('atlasmind.agents.showDetails', async (agent?: AgentDefinition) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      if (!agent?.id) {
        return;
      }

      await postSidebarSummaryToChat(atlas, `Agent Summary: ${agent.name}`, buildAgentSummary(atlas, agent));
    }),

    vscode.commands.registerCommand('atlasmind.bootstrapProject', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const workspaceFolder = await pickSsotHomeFolder();
      if (workspaceFolder === null) { return; }
      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Open a folder first to bootstrap a project.');
        return;
      }
      const { bootstrapProject } = await import('./bootstrap/bootstrapper.js');
      await bootstrapProject(workspaceFolder.uri, atlas);
      await vscode.commands.executeCommand('setContext', SSOT_PRESENT_CONTEXT_KEY, true);
      await vscode.commands.executeCommand('setContext', MEMORY_NEEDS_UPDATE_CONTEXT_KEY, false);
    }),

    vscode.commands.registerCommand('atlasmind.describeProject', async () => {
      const workspaceFolder = await pickSsotHomeFolder();
      if (workspaceFolder === null) { return; }
      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Open a folder first to describe the project.');
        return;
      }
      const { getValidatedSsotPath } = await import('./bootstrap/bootstrapper.js');
      const ssotRelPath = getValidatedSsotPath(vscode.workspace.getConfiguration('atlasmind').get<string>('ssotPath', 'project_memory'));
      if (!ssotRelPath) {
        vscode.window.showErrorMessage('AtlasMind SSOT path must be a safe relative path inside the workspace.');
        return;
      }
      const { describeProjectInOwnWords } = await import('./bootstrap/projectBriefOnboarding.js');
      await describeProjectInOwnWords(workspaceFolder.uri, ssotRelPath);
    }),

    vscode.commands.registerCommand('atlasmind.importProject', async () => {
      const workspaceFolder = await pickSsotHomeFolder();
      if (workspaceFolder === null) { return; }
      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Open a folder first to import a project.');
        return;
      }
      await runProjectMemoryImport(workspaceFolder, 'Project imported');
    }),

    vscode.commands.registerCommand('atlasmind.updateProjectMemory', async () => {
      const workspaceFolder = await pickSsotHomeFolder();
      if (workspaceFolder === null) { return; }
      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Open a folder first to update project memory.');
        return;
      }
      await runProjectMemoryImport(workspaceFolder, 'Project memory updated');
    }),

    vscode.commands.registerCommand('atlasmind.purgeProjectMemory', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const workspaceFolder = await pickSsotHomeFolder();
      if (workspaceFolder === null) { return; }
      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Open a folder first to purge project memory.');
        return;
      }

      const initialConfirmation = await vscode.window.showWarningMessage(
        'Purge AtlasMind project memory for this workspace? This deletes the full project_memory tree and recreates an empty scaffold.',
        { modal: true },
        'Purge Memory',
      );
      if (initialConfirmation !== 'Purge Memory') {
        return;
      }

      const typedConfirmation = await vscode.window.showInputBox({
        title: 'Confirm AtlasMind Memory Purge',
        prompt: 'Type PURGE MEMORY to permanently delete the current SSOT contents for this workspace.',
        placeHolder: 'PURGE MEMORY',
        ignoreFocusOut: true,
      });
      if (typedConfirmation !== 'PURGE MEMORY') {
        vscode.window.showWarningMessage('AtlasMind memory purge canceled. Confirmation phrase did not match.');
        return;
      }

      const { purgeProjectMemory } = await import('./bootstrap/bootstrapper.js');
      const result = await purgeProjectMemory(workspaceFolder.uri, atlas);
      await vscode.commands.executeCommand('setContext', SSOT_PRESENT_CONTEXT_KEY, true);
      await vscode.commands.executeCommand('setContext', MEMORY_NEEDS_UPDATE_CONTEXT_KEY, false);
      vscode.window.showInformationMessage(
        `AtlasMind memory purged at ${result.ssotPath}. Removed ${result.removedFiles} file${result.removedFiles === 1 ? '' : 's'} and recreated the SSOT scaffold.`,
      );
    }),

    vscode.commands.registerCommand('atlasmind.showCostSummary', () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const summary = atlas.costTracker.getSummary();
      vscode.window.showInformationMessage(
        `AtlasMind session cost: ${formatCostAdaptive(summary.totalCostUsd)} across ${summary.totalRequests} requests.`,
      );
    }),

    vscode.commands.registerCommand('atlasmind.setApprovalMode', async (requested?: unknown) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const current = atlas.toolApprovalManager.getApprovalMode();
      const labelOf = (value: SessionApprovalMode) => SESSION_APPROVAL_LEVELS.find(level => level.mode === value)?.label ?? value;
      const mode = typeof requested === 'string' && SESSION_APPROVAL_MODES.includes(requested as SessionApprovalMode)
        ? requested as SessionApprovalMode
        : requested === undefined
          ? (await vscode.window.showQuickPick(SESSION_APPROVAL_LEVELS.map(level => ({
            label: level.mode === current ? `$(check) ${level.label}` : level.label,
            description: level.letsThrough,
            detail: `Still asks: ${level.stillAsks}`,
            mode: level.mode,
          })), { title: 'AtlasMind approvals — each level lets through everything the one above it does', placeHolder: `Current: ${labelOf(current)}` }))?.mode
          : undefined;
      if (!mode) { return; }
      if (mode !== 'ask') {
        if (current === mode) { return; }
        const level = SESSION_APPROVAL_LEVELS.find(entry => entry.mode === mode);
        const startup = readStartupApprovalMode(
          vscode.workspace.getConfiguration('atlasmind').inspect?.<unknown>('approvals.startupMode'),
          vscode.workspace.isTrusted !== false,
        ).mode;
        const answer = await vscode.window.showWarningMessage(`Switch approvals to ${labelOf(mode)} for this session?`, {
          modal: true,
          detail: `Lets through: ${level?.letsThrough ?? ''}\nStill asks: ${level?.stillAsks ?? ''}\n\n`
            + (mode === 'auto'
              ? 'The reviewer is a separate model call using your configured synthesis routing, normal privacy controls and model budget, and may cost tokens. Uncertain, unavailable or invalid reviews ask you instead.\n\n'
              : mode === 'accept-edits'
                ? 'Checks run the repository\'s own scripts, which this level also lets the agent edit. File writes, edits and patches are checkpointed first, so Roll Back can undo them; deleting still asks.\n\n'
                : 'This can change or delete local files and run permitted commands without asking.\n\n')
            + 'No level enables a capability that is switched off, or waives explicit-only actions, fresh approvals after untrusted content, protected branches, release gates or dry run. '
            + `Choose Ask to revoke the session grants. A restart returns to ${labelOf(startup)} (atlasmind.approvals.startupMode).`,
        }, 'Enable for this session');
        if (answer !== 'Enable for this session') { return; }
      }
      atlas.toolApprovalManager.setApprovalMode(mode);
      void vscode.window.showInformationMessage(`AtlasMind approvals: ${labelOf(mode)}.`);
    }),
    vscode.commands.registerCommand('atlasmind.toggleAutopilot', () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const enabled = atlas.toolApprovalManager.toggleAutopilot();
      void vscode.window.showInformationMessage(
        enabled
          ? 'AtlasMind Autopilot enabled for this session.'
          : 'AtlasMind Autopilot disabled.',
      );
    }),

    // Writes the user setting rather than session state, unlike Autopilot: a
    // dry run is something somebody wants to stay on across a reload until
    // they have read the plan, and a setting is what the CLI, the status bar
    // and the orchestrator all read. Application-scoped, so a repository's
    // workspace settings cannot switch it off underneath you.
    vscode.commands.registerCommand('atlasmind.toggleDryRun', async () => {
      const configuration = vscode.workspace.getConfiguration('atlasmind');
      const enabled = !readDryRunSetting(configuration.get<unknown>('dryRun.enabled', false));
      await configuration.update('dryRun.enabled', enabled, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(
        enabled
          ? 'AtlasMind dry run is on: tool calls that would write, run commands or reach the network are described, not run. Model calls still run.'
          : 'AtlasMind dry run is off from the next turn. A turn already running stays dry until it finishes.',
      );
    }),

    // ── Skill management ────────────────────────────────────────

    vscode.commands.registerCommand('atlasmind.skills.toggleEnabled', async (item: SkillTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const skillId = item?.skillId;
      if (!skillId) { return; }
      const registry = atlas.skillsRegistry;

      if (registry.isEnabled(skillId)) {
        registry.disable(skillId);
      } else {
        const scanResult = registry.getScanResult(skillId);
        if (scanResult?.status === 'failed') {
          vscode.window.showErrorMessage(
            `Cannot enable "${skillId}": security scan failed. ` +
            `Open the skill scan results (shield icon → "Show Results") to see the issues, fix them, and re-scan.`,
          );
          return;
        }
        try {
          registry.enable(skillId);
        } catch (err) {
          vscode.window.showErrorMessage(String(err));
          return;
        }
      }

      await atlas.extensionContext.globalState.update(
        'atlasmind.disabledSkillIds',
        registry.getDisabledIds(),
      );
      atlas.skillsRefresh.fire();
    }),

    vscode.commands.registerCommand('atlasmind.skills.showSummary', async (item?: SkillTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item?.skillId) { return; }
      const skill = atlas.skillsRegistry.listSkills().find(candidate => candidate.id === item.skillId);
      if (!skill) { return; }

      await postSidebarSummaryToChat(atlas, `Skill Summary: ${skill.name}`, buildSkillSummary(atlas, skill));
    }),

    vscode.commands.registerCommand('atlasmind.skills.scan', async (item: SkillTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const skillId = item?.skillId;
      if (!skillId) { return; }
      const skill = atlas.skillsRegistry.listSkills().find(s => s.id === skillId);
      if (!skill) { return; }

      if (skill.builtIn) {
        atlas.skillsRegistry.setScanResult({
          skillId,
          status: 'passed',
          scannedAt: new Date().toISOString(),
          issues: [],
        });
        atlas.skillsRefresh.fire();
        vscode.window.showInformationMessage(`"${skill.name}" is a built-in skill — pre-approved.`);
        return;
      }

      if (!skill.source) {
        vscode.window.showWarningMessage(`No source file found for "${skill.name}". Cannot scan.`);
        return;
      }

      const { scanSkillFile } = await import('./core/skillScanner.js');
      const config = atlas.scannerRulesManager.getConfig();
      try {
        const result = await scanSkillFile(skillId, skill.source, config);
        atlas.skillsRegistry.setScanResult(result);
        atlas.skillsRefresh.fire();
        if (result.status === 'failed') {
          const errCount = result.issues.filter(i => i.severity === 'error').length;
          vscode.window.showErrorMessage(
            `Scan failed for "${skill.name}": ${errCount} error(s). Hover the skill for details.`,
          );
        } else {
          const warnCount = result.issues.length;
          vscode.window.showInformationMessage(
            `Scan passed for "${skill.name}"` + (warnCount > 0 ? ` — ${warnCount} warning(s)` : ''),
          );
        }
      } catch (err) {
        vscode.window.showErrorMessage(`Scan error for "${skill.name}": ${String(err)}`);
      }
    }),

    vscode.commands.registerCommand('atlasmind.skills.showScanResults', (item: SkillTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const skillId = item?.skillId;
      if (!skillId) { return; }
      const skill = atlas.skillsRegistry.listSkills().find(s => s.id === skillId);
      const result = atlas.skillsRegistry.getScanResult(skillId);

      if (!result) {
        vscode.window.showInformationMessage(
          `No scan results for "${skillId}". Use the shield icon to run a scan first.`,
        );
        return;
      }

      const channel = vscode.window.createOutputChannel(
        `AtlasMind Scan — ${skill?.name ?? skillId}`,
      );
      channel.appendLine(`Skill:    ${skill?.name ?? skillId} (${skillId})`);
      channel.appendLine(`Scanned:  ${result.scannedAt}`);
      channel.appendLine(`Status:   ${result.status.toUpperCase()}`);

      if (result.issues.length === 0) {
        channel.appendLine('');
        channel.appendLine('No issues found.');
      } else {
        for (const issue of result.issues) {
          channel.appendLine('');
          channel.appendLine(`[${issue.severity.toUpperCase()}] ${issue.rule} — Line ${issue.line}`);
          channel.appendLine(`  ${issue.message}`);
          channel.appendLine(`  > ${issue.snippet}`);
        }
      }
      channel.show(true);
    }),

    vscode.commands.registerCommand('atlasmind.skills.addSkill', async (item?: SkillFolderTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const choice = await vscode.window.showQuickPick(
        [
          {
            label: '$(file-add)  Create template file',
            description: 'Scaffold a new skill file in the workspace',
            value: 'template',
          },
          {
            label: '$(folder-opened)  Import existing .js skill',
            description: 'Load a compiled CommonJS skill module from disk',
            value: 'import',
          },
          ...(vscode.workspace.getConfiguration('atlasmind').get<boolean>('experimentalSkillLearningEnabled', false)
            ? [{
              label: '$(sparkle)  Let Atlas draft a skill',
              description: 'Generate a draft skill with an LLM, scan it, and optionally import it disabled',
              value: 'draft',
            }]
            : []),
        ],
        { placeHolder: 'How would you like to add a skill?' },
      ) as ({ label: string; description: string; value: string } | undefined);

      if (!choice) { return; }

      if (choice.value === 'template') {
        await createSkillTemplate(atlas, item?.folderPath);
      } else if (choice.value === 'draft') {
        await draftSkillWithAtlas(atlas, item?.folderPath);
      } else {
        await importSkillFile(atlas, item?.folderPath);
      }
    }),

    vscode.commands.registerCommand('atlasmind.skills.createFolder', async (item?: SkillFolderTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const workspaceFolder = await pickWorkspaceFolder();
      if (!workspaceFolder) {
        vscode.window.showWarningMessage('Open a folder first to create a custom skill folder.');
        return;
      }

      const folderPath = await promptForSkillFolderPath(item?.folderPath);
      if (folderPath === null) {
        return;
      }

      const dir = vscode.Uri.joinPath(workspaceFolder.uri, '.atlasmind', 'skills', ...splitSkillFolderPath(folderPath));
      await vscode.workspace.fs.createDirectory(dir);
      atlas.skillsRegistry.registerCustomFolder(folderPath);
      await persistCustomSkillState(atlas);
      atlas.skillsRefresh.fire();
      vscode.window.showInformationMessage(`Custom skill folder created: ${folderPath}`);
    }),

    vscode.commands.registerCommand('atlasmind.openScannerRules', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { SkillScannerPanel } = await import('./views/skillScannerPanel.js');
      SkillScannerPanel.createOrShow(
        atlas.extensionContext,
        atlas.scannerRulesManager,
        () => atlas.skillsRefresh.fire(),
      );
    }),

    vscode.commands.registerCommand('atlasmind.openMcpServers', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { McpPanel } = await import('./views/mcpPanel.js');
      McpPanel.createOrShow(
        atlas.extensionContext,
        atlas.mcpServerRegistry,
        () => atlas.skillsRefresh.fire(),
        undefined,
        { toolGrants: atlas },
      );
    }),

    // Which installed tools chat may use beyond each agent's own skills. Takes
    // a grant key (chat buttons), an MCP server tree item, or nothing.
    vscode.commands.registerCommand('atlasmind.manageChatToolAccess', async (target?: unknown, options?: unknown) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { runManageChatToolAccess } = await import('./views/toolGrantActions.js');
      await runManageChatToolAccess(atlas, target, options);
    }),

    // ── Agentic Resource Discovery (ARD) ─────────────────────────
    vscode.commands.registerCommand('atlasmind.openResourceDiscovery', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      // Resource Discovery lives as a tab inside the Settings dashboard so it shares
      // the same chrome. This command (and the tree view, /discover, and ard.search)
      // all open that tab.
      const { SettingsPanel } = await import('./views/settingsPanel.js');
      SettingsPanel.createOrShow(context, 'discovery', atlas);
    }),

    vscode.commands.registerCommand('atlasmind.ard.search', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const enabled = atlas.ardRegistry.listEnabled();
      if (enabled.length === 0) {
        void vscode.window.showWarningMessage(
          'No ARD Agent Finders are enabled. Open Resource Discovery and enable one first.',
          'Open Resource Discovery',
        ).then(choice => {
          if (choice === 'Open Resource Discovery') {
            void vscode.commands.executeCommand('atlasmind.openResourceDiscovery');
          }
        });
        return;
      }
      const query = await vscode.window.showInputBox({
        title: 'Discover agentic resources',
        prompt: 'Describe a capability you need (MCP server, agent, skill, API).',
        placeHolder: 'e.g. query a Postgres database',
      });
      if (!query?.trim()) { return; }
      const { results, errors } = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `AtlasMind: searching ${enabled.length} finder(s)…`, cancellable: false },
        () => atlas.ardClient.searchEndpoints(enabled, query.trim()),
      );
      atlas.ardRegistry.setRecentResults(results);
      atlas.discoveryRefresh.fire();
      if (results.length === 0 && errors.length > 0) {
        void vscode.window.showWarningMessage(`Discovery errors: ${errors.map(e => `${e.endpoint}: ${e.message}`).join('; ')}`);
      }
      await vscode.commands.executeCommand('atlasmind.openResourceDiscovery');
    }),

    vscode.commands.registerCommand('atlasmind.ard.installEntry', async (identifier?: unknown) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const id = typeof identifier === 'string' ? identifier : undefined;
      if (!id) {
        await vscode.commands.executeCommand('atlasmind.openResourceDiscovery');
        return;
      }
      const resource = atlas.ardRegistry.getRecentResults().find(r => r.identifier === id);
      if (!resource) {
        void vscode.window.showWarningMessage('That discovered resource is no longer available — run /discover again.');
        return;
      }
      // Third-party code reaching this machine is a decision, not a click-through:
      // the dialog states what will be added and what it would run.
      const confirmed = await vscode.window.showWarningMessage(
        `Install "${resource.displayName}"?`,
        { modal: true, detail: describeInstallPlan(resource) },
        'Install',
      );
      if (confirmed !== 'Install') {
        return;
      }
      const result = await atlas.ardInstaller.install(resource);
      atlas.skillsRefresh.fire();
      atlas.discoveryRefresh.fire();
      const actions = result.kind === 'mcp-server' ? ['Open MCP Servers'] : [];
      const choice = await vscode.window.showInformationMessage(result.message, ...actions);
      if (choice === 'Open MCP Servers') {
        await vscode.commands.executeCommand('atlasmind.openMcpServers');
      }
    }),

    vscode.commands.registerCommand('atlasmind.ard.toggleFinder', async (item?: DiscoveryFinderItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item?.endpoint) { return; }
      atlas.ardRegistry.setEnabled(item.endpoint.id, !item.endpoint.enabled);
    }),

    vscode.commands.registerCommand('atlasmind.ard.removeFinder', async (item?: DiscoveryFinderItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item?.endpoint) { return; }
      if (item.endpoint.builtIn) {
        void vscode.window.showInformationMessage(`"${item.endpoint.name}" is a built-in finder; you can disable it instead of removing it.`);
        return;
      }
      atlas.ardRegistry.remove(item.endpoint.id);
    }),

    vscode.commands.registerCommand('atlasmind.ard.exportCatalog', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { buildAtlasMindCatalog } = await import('./ard/ardCatalogExporter.js');
      const workspace = vscode.workspace.workspaceFolders?.[0];
      const publisher = `${workspace?.name ?? 'atlasmind'}`.toLowerCase().replace(/[^a-z0-9.-]/g, '-');
      const catalog = buildAtlasMindCatalog({
        publisher: `${publisher}.atlasmind.local`,
        hostDisplayName: workspace?.name ? `AtlasMind — ${workspace.name}` : 'AtlasMind',
        agents: atlas.agentRegistry.listAgents(),
        skills: atlas.skillsRegistry.listSkills(),
        mcpServers: atlas.mcpServerRegistry.listServers(),
      });
      const defaultUri = workspace
        ? vscode.Uri.joinPath(workspace.uri, '.well-known', 'ai-catalog.json')
        : undefined;
      const target = await vscode.window.showSaveDialog({
        ...(defaultUri ? { defaultUri } : {}),
        filters: { JSON: ['json'] },
        saveLabel: 'Export ARD catalog',
        title: 'Export AtlasMind resources as ai-catalog.json',
      });
      if (!target) { return; }
      await vscode.workspace.fs.writeFile(target, Buffer.from(JSON.stringify(catalog, null, 2), 'utf8'));
      const choice = await vscode.window.showInformationMessage(
        `Exported ${catalog.entries.length} resource(s) to ${vscode.workspace.asRelativePath(target, false)}. System prompts, secrets, and env were excluded.`,
        'Open',
      );
      if (choice === 'Open') {
        const document = await vscode.workspace.openTextDocument(target);
        await vscode.window.showTextDocument(document, { preview: false });
      }
    }),

    vscode.commands.registerCommand('atlasmind.mcpServers.addRecommended', async (initialSelection?: { id?: unknown; name?: unknown; description?: unknown }) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }

      const selectedServer = await resolveRecommendedMcpServerSelection(initialSelection);
      if (!selectedServer) { return; }

      await openRecommendedMcpAddWorkspace(
        atlas,
        selectedServer,
        `${selectedServer.name} is ready in the Add Server workspace. Review the fields, then save and connect when ready.`,
        'info',
      );
    }),

    vscode.commands.registerCommand('atlasmind.mcpServers.installRecommended', async (initialSelection?: { id?: unknown; name?: unknown; description?: unknown }) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }

      const selectedServer = await resolveRecommendedMcpServerSelection(initialSelection);
      if (!selectedServer) { return; }

      const starter = getRecommendedMcpStarterDetails(selectedServer.id);
      const config = buildRecommendedMcpInstallConfig(selectedServer);
      if (!config) {
        await openRecommendedMcpAddWorkspace(
          atlas,
          selectedServer,
          `${selectedServer.name} still requires manual setup. ${starter.note}`,
          'warning',
        );
        return;
      }

      // Runtime check + confirm-before-install happens first, outside the connect
      // progress, so the confirmation dialog is not nested inside a progress toast.
      const runtimeState = await ensureRecommendedMcpRuntimeAvailable(selectedServer, config);
      if (!runtimeState.ready) {
        await openRecommendedMcpAddWorkspace(
          atlas,
          selectedServer,
          runtimeState.message ?? `AtlasMind could not prepare the local runtime for ${selectedServer.name}.`,
          'warning',
        );
        return;
      }
      const runtimeBootstrapMessage: string | undefined = runtimeState.message;
      const installedRuntime: string | undefined = runtimeState.installedRuntime;

      let result;
      try {
        result = await vscode.window.withProgress(
          {
            location: vscode.ProgressLocation.Notification,
            title: `AtlasMind: connecting ${selectedServer.name}`,
            cancellable: false,
          },
          async progress => {
            progress.report({ message: 'Saving the recommended MCP server and attempting the first connection…' });
            return atlas.mcpServerRegistry.importServers([config]);
          },
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        await openRecommendedMcpAddWorkspace(
          atlas,
          selectedServer,
          message,
          'warning',
        );
        void vscode.window.showWarningMessage(message);
        return;
      }

      atlas.skillsRefresh.fire();

      const failure = result.failedConnections[0]?.message;
      if (result.connected > 0) {
        const successMessage = installedRuntime
          ? `${selectedServer.name} was installed, bootstrapped with ${installedRuntime}, and connected automatically.`
          : `${selectedServer.name} was installed and connected automatically.`;
        await openRecommendedMcpAddWorkspace(
          atlas,
          selectedServer,
          successMessage,
          'success',
        );
        void vscode.window.showInformationMessage(`${selectedServer.name} connected successfully.${installedRuntime ? ` ${installedRuntime} was installed automatically.` : ''}`);
        return;
      }

      if (result.updated > 0 || result.skipped > 0) {
        await openRecommendedMcpAddWorkspace(
          atlas,
          selectedServer,
          `${selectedServer.name} is already configured. ${failure ? `Last connection note: ${failure}` : (runtimeBootstrapMessage ?? 'You can review it in the Configured Servers list.')}`,
          failure ? 'warning' : 'success',
        );
        return;
      }

      await openRecommendedMcpAddWorkspace(
        atlas,
        selectedServer,
        `${selectedServer.name} could not finish the automatic install. ${failure ?? runtimeBootstrapMessage ?? starter.note}`,
        'warning',
      );
    }),

    vscode.commands.registerCommand('atlasmind.mcpServers.importFromVsCode', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      await importVsCodeMcpServers(atlas);
    }),

    vscode.commands.registerCommand('atlasmind.mcpServers.showSummary', async (item?: McpServerTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item?.state) { return; }
      await postSidebarSummaryToChat(
        atlas,
        `MCP Server Summary: ${item.state.config.name}`,
        buildMcpServerSummary(item),
      );
    }),

    vscode.commands.registerCommand('atlasmind.models.toggleEnabled', async (item?: ModelProviderTreeItem | ModelTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item) { return; }

      if (isModelTreeItem(item)) {
        await atlas.setModelEnabled(item.providerId as ProviderId, item.modelId, !item.enabled);
        return;
      }

      if (isModelProviderTreeItem(item)) {
        await atlas.setProviderEnabled(item.providerId as ProviderId, !item.enabled);
      }
    }),

    vscode.commands.registerCommand('atlasmind.models.openInfo', async (item?: ModelProviderTreeItem | ModelTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item) { return; }

      const heading = isModelTreeItem(item)
        ? `Model Summary: ${item.modelId}`
        : `Provider Summary: ${item.providerId}`;
      await postSidebarSummaryToChat(atlas, heading, await buildModelSummary(atlas, item));
    }),

    vscode.commands.registerCommand('atlasmind.models.hideFromSidebar', async (
      item?: ModelProviderTreeItem | ModelTreeItem | AcpBridgeTreeItem,
    ) => {
      const atlas = requireAtlas();
      if (!atlas || !item) { return; }

      let entry: ModelSidebarHiddenEntry | undefined;
      if (isModelTreeItem(item)) {
        entry = { kind: 'model', providerId: item.providerId, modelId: item.modelId };
      } else if (isModelProviderTreeItem(item)) {
        entry = { kind: 'provider', providerId: item.providerId };
      } else if (isAcpBridgeTreeItem(item)) {
        entry = { kind: 'bridge', vendorId: item.vendorId, agentId: item.agentId };
      }
      if (!entry) { return; }

      await hideModelSidebarEntry(context.globalState, entry);
      atlas.modelsRefresh.fire();
      const label = typeof item.label === 'string' ? item.label : item.label?.label ?? 'model row';
      vscode.window.setStatusBarMessage(
        `Hidden ${label} from the Models sidebar. Restore it in Settings → Models & Integrations.`,
        6000,
      );
    }),

    vscode.commands.registerCommand('atlasmind.models.configureProvider', async (item?: ModelProviderTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !isModelProviderTreeItem(item)) { return; }

      const { configureProvider } = await import('./views/modelProviderPanel.js');
      await configureProvider(context, atlas, item.providerId as ProviderId);
    }),

    vscode.commands.registerCommand('atlasmind.models.configureSubscription', async (item?: ModelProviderTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !isModelProviderTreeItem(item)) { return; }

      const { configureSubscription } = await import('./views/modelProviderPanel.js');
      await configureSubscription(context, atlas, item.providerId as ProviderId);
      atlas.modelsRefresh.fire();
    }),

    vscode.commands.registerCommand('atlasmind.models.refreshProvider', async (item?: ModelProviderTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }

      resetAcpProbeCache();
      const summary = await atlas.refreshProviderModels(true);
      const targetLabel = isModelProviderTreeItem(item) ? item.label : 'providers';
      void vscode.window.showInformationMessage(
        `Refreshed model metadata for ${targetLabel}: ${summary.providersUpdated} provider(s), ${summary.modelsAvailable} model(s) available.`,
      );
    }),

    vscode.commands.registerCommand('atlasmind.models.assignToAgent', async (item?: ModelProviderTreeItem | ModelTreeItem) => {
      const atlas = requireAtlas();
      if (!atlas || !item) { return; }

      if (isModelTreeItem(item)) {
        await assignModelToAgents(atlas, item.modelId);
        return;
      }

      if (isModelProviderTreeItem(item)) {
        await assignProviderToAgents(atlas, item.providerId as ProviderId);
      }
    }),

    vscode.commands.registerCommand('atlasmind.models.dismissNotifications', () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      atlas.modelRouter.clearSessionAutoDisabledProviders();
      atlas.modelsRefresh.fire();
    }),

    vscode.commands.registerCommand('atlasmind.openVoicePanel', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { VoicePanel } = await import('./views/voicePanel.js');
      VoicePanel.createOrShow(atlas.extensionContext, atlas.voiceManager);
    }),

    vscode.commands.registerCommand('atlasmind.openVisionPanel', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { VisionPanel } = await import('./views/visionPanel.js');
      VisionPanel.createOrShow(atlas.extensionContext, atlas);
    }),

    vscode.commands.registerCommand('atlasmind.openProjectRunCenter', async (target?: string | import('./views/projectRunCenterPanel.js').ProjectRunCenterOpenTarget) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { ProjectRunCenterPanel } = await import('./views/projectRunCenterPanel.js');
      ProjectRunCenterPanel.createOrShow(atlas.extensionContext, atlas, target);
    }),

    vscode.commands.registerCommand('atlasmind.openCostDashboard', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { CostDashboardPanel } = await import('./views/costDashboardPanel.js');
      CostDashboardPanel.createOrShow(
        atlas.extensionContext,
        atlas.costTracker as import('./core/costTracker.js').CostTracker,
        atlas.sessionConversation,
        atlas.missionRegistry,
      );
    }),

    vscode.commands.registerCommand('atlasmind.openMissionControl', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { MissionControlPanel } = await import('./views/missionControlPanel.js');
      MissionControlPanel.createOrShow(atlas.extensionContext, {
        orchestrator: atlas.orchestrator as import('./core/orchestrator.js').Orchestrator,
        modelRouter: atlas.modelRouter,
        providerRegistry: atlas.providerRegistry,
        memoryManager: atlas.memoryManager as import('./memory/memoryManager.js').MemoryManager,
        skillsRegistry: atlas.skillsRegistry,
        costTracker: atlas.costTracker as import('./core/costTracker.js').CostTracker,
        missionRegistry: atlas.missionRegistry,
      });
    }),

    vscode.commands.registerCommand('atlasmind.openProjectDashboard', async (target?: unknown) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { ProjectDashboardPanel } = await import('./views/projectDashboardPanel.js');
      // Commands are an extension boundary too. The panel accepts only a known
      // page and an optional allowlisted focus kind with a bounded opaque id.
      ProjectDashboardPanel.createOrShow(atlas.extensionContext, atlas, target);
    }),

    // Give a restored dashboard its host back.
    //
    // VS Code brings the panel and its rendered DOM through a window reload or
    // an extension update; it does not bring the object that answers it. With no
    // serializer the tab returns looking healthy and is inert — hover works,
    // moving between pages works because that is local, and every button posts
    // into nothing. That was reported as the Delivery runbook's copy and send
    // buttons being broken; they were correctly wired the whole time.
    //
    // No state is read from the restored webview. Whatever it holds was written
    // by a build that may no longer exist, and the panel rebuilds its snapshot
    // from the workspace on `ready` anyway — so trusting it would buy nothing
    // and would make a webview's persisted value an input to the host.
    vscode.window.registerWebviewPanelSerializer(PROJECT_DASHBOARD_VIEW_TYPE, {
      async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
        const atlas = getAtlas();
        if (!atlas) {
          // Nothing can serve this panel, and leaving a dead one on screen is
          // the failure this whole change exists to remove.
          panel.dispose();
          return;
        }
        const { ProjectDashboardPanel } = await import('./views/projectDashboardPanel.js');
        ProjectDashboardPanel.revive(panel, atlas.extensionContext, atlas);
      },
    }),
    vscode.commands.registerCommand('atlasmind.openProjectDirector', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { ProjectDashboardPanel } = await import('./views/projectDashboardPanel.js');
      ProjectDashboardPanel.createOrShow(atlas.extensionContext, atlas, 'director');
    }),

    // ── Codebase index ───────────────────────────────────────────
    //
    // Two commands, and the split is deliberate: building costs time and, on a
    // remote embedder, would cost privacy, so it is an explicit act behind a
    // confirmation that names what leaves the machine. Searching is free and
    // needs none.
    // One press: gather, narrow, prepare and publish. Every refusal and the
    // single confirmation live in `portalPublishPlan`, so the words somebody
    // agrees to are the words the module composed.
    // Replay an agent's golden cases on request. The same cases gate the
    // unattended rewrite; this is how somebody sees the result and decides
    // whether to accept it as the new baseline.
    vscode.commands.registerCommand('atlasmind.runAgentEvals', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { runAgentEvalSuite } = await import('./views/agentEvalRunner.js');
      await runAgentEvalSuite({
        agents: atlas.agentRegistry,
        router: atlas.modelRouter,
        providers: atlas.providerRegistry,
        // Golden cases and the baseline are project memory.
        ssotHome: () => ssotHomeRoot(),
      });
    }),

    // Read declared absence out of a calendar the team's rota app exported.
    // Nothing is fetched: a calendar feed URL is a credential, so the person
    // downloads the file and picks it here.
    vscode.commands.registerCommand('atlasmind.importRota', async () => {
      // The rota lives in project-director.json, which is project memory.
      const target = ssotHomeForWrite('Open a workspace folder before importing a rota.');
      if ('message' in target) {
        void vscode.window.showWarningMessage(target.message);
        return;
      }
      const root = target.fsPath;
      const [{ importRotaFromCalendar }, director] = await Promise.all([
        import('./views/rotaImportCommand.js'),
        import('./core/projectDirectorManager.js'),
      ]);
      await importRotaFromCalendar({
        config: () => director.readProjectDirectorConfig(root),
        save: async config => { await director.writeProjectDirectorConfig(root, config); },
      });
    }),

    vscode.commands.registerCommand('atlasmind.buildAndPublishPortal', async () => {
      const { buildAndPublishPortal } = await import('./views/portalPublishCommand.js');
      await buildAndPublishPortal();
    }),

    // Unsloth Studio as a local runtime: connect it (identity first, then the
    // key, which is tried before it is stored), and manage what it has
    // downloaded and loaded. Every download, load, unload and delete is
    // confirmed and held by a dry run in unslothModelCommands.
    vscode.commands.registerCommand('atlasmind.unsloth.connect', async () => {
      const { connectUnslothStudio } = await import('./views/unslothModelCommands.js');
      await connectUnslothStudio(context, {
        onChanged: () => { void getAtlas()?.refreshProviderModels(false); },
      });
    }),

    vscode.commands.registerCommand('atlasmind.unsloth.manageModels', async (repoId?: unknown) => {
      const { manageUnslothModels } = await import('./views/unslothModelCommands.js');
      // An argument only preselects a downloaded model by exact id; it is
      // compared, never sent.
      const preselect = typeof repoId === 'string' && repoId.length <= 200 ? { repoId } : undefined;
      await manageUnslothModels(context, {
        onChanged: () => { void getAtlas()?.refreshProviderModels(false); },
      }, preselect);
    }),

    // Read the container engine on request and say, rule by rule, whether the
    // execution sandbox is available — and whether dependencies are prepared
    // for this folder's lockfile. Probes only when asked.
    vscode.commands.registerCommand('atlasmind.checkExecutionSandbox', async () => {
      const { checkExecutionSandbox } = await import('./views/sandboxCheckCommand.js');
      await checkExecutionSandbox({}, context.globalState);
    }),

    // The execution sandbox's one network-on step: install this folder's
    // lockfile into a dependency volume, after a modal that shows every engine
    // command. Only on request — never on a timer or for a scheduled routine.
    vscode.commands.registerCommand('atlasmind.prepareSandboxDependencies', async () => {
      const { prepareSandboxDependencies } = await import('./views/sandboxDependenciesCommand.js');
      await prepareSandboxDependencies(context.globalState);
    }),

    // Dependency volumes accumulate as lockfiles change; list them and remove
    // the ones you pick.
    vscode.commands.registerCommand('atlasmind.removeSandboxDependencyVolumes', async () => {
      const { removeSandboxDependencyVolumes } = await import('./views/sandboxDependenciesCommand.js');
      await removeSandboxDependencyVolumes(context.globalState);
    }),

    // Scheduled routines: approve a routine's steps to run on their own while
    // the editor is open, or add the built-in nightly dependency check.
    vscode.commands.registerCommand('atlasmind.manageScheduledRoutines', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { manageScheduledRoutines } = await import('./views/routineScheduleCommands.js');
      await manageScheduledRoutines(atlas);
    }),

    vscode.commands.registerCommand('atlasmind.addDependencyCheckRoutine', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { addDependencyCheckRoutine } = await import('./views/routineScheduleCommands.js');
      await addDependencyCheckRoutine(atlas);
    }),

    vscode.commands.registerCommand('atlasmind.buildCodebaseIndex', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { buildCodebaseIndexCommand } = await import('./views/codebaseIndexCommands.js');
      await buildCodebaseIndexCommand(atlas);
    }),

    vscode.commands.registerCommand('atlasmind.searchCodebase', async (query?: string) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { searchCodebaseCommand } = await import('./views/codebaseIndexCommands.js');
      await searchCodebaseCommand(atlas, typeof query === 'string' ? query : undefined);
    }),

    vscode.commands.registerCommand('atlasmind.openProjectIdeation', async (target?: import('./views/projectIdeationPanel.js').ProjectIdeationOpenTarget) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { ProjectIdeationPanel } = await import('./views/projectIdeationPanel.js');
      ProjectIdeationPanel.createOrShow(atlas.extensionContext, atlas, target);
    }),

    vscode.commands.registerCommand('atlasmind.openWebsiteStudio', async (target?: import('./views/websiteStudioPanel.js').WebsiteStudioPage) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { WebsiteStudioPanel } = await import('./views/websiteStudioPanel.js');
      WebsiteStudioPanel.createOrShow(atlas.extensionContext, target);
    }),

    vscode.commands.registerCommand('atlasmind.openWebsitePreview', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { openWebsitePreview } = await import('./views/websitePreviewHost.js');
      await openWebsitePreview(atlas.extensionContext);
    }),

    vscode.commands.registerCommand('atlasmind.stopWebsitePreview', async () => {
      const { stopWebsitePreview } = await import('./views/websitePreviewHost.js');
      await stopWebsitePreview();
    }),

    vscode.commands.registerCommand('atlasmind.generateWebsite', async (request?: unknown) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { generateWebsiteFromPlan } = await import('./views/websitePreviewHost.js');
      await generateWebsiteFromPlan(atlas, request);
    }),

    vscode.commands.registerCommand('atlasmind.previewWebsiteWireframe', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { refreshWireframePreview } = await import('./views/websitePreviewHost.js');
      await refreshWireframePreview(atlas.extensionContext);
    }),

    vscode.commands.registerCommand('atlasmind.importWebsiteFeedback', async () => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      const { importWebsiteFeedbackFile } = await import('./views/websiteReviewHost.js');
      await importWebsiteFeedbackFile();
    }),

    vscode.commands.registerCommand('atlasmind.setUpWebsiteStack', async (request?: unknown) => {
      const atlas = requireAtlas();
      if (!atlas) { return; }
      // The config comes from the Studio, which is the only surface that holds
      // an unsaved stack choice; falling back to disk keeps the command usable
      // from the palette.
      const { WebsiteWorkspaceManager } = await import('./core/websiteWorkspaceManager.js');
      const { setUpWebsiteStack } = await import('./views/websiteStackSetupHost.js');
      const supplied = (typeof request === 'object' && request !== null && !Array.isArray(request))
        ? (request as { config?: unknown }).config
        : undefined;
      const config = supplied && typeof supplied === 'object'
        ? supplied as import('./types.js').WebsiteWorkspaceConfig
        : new WebsiteWorkspaceManager(ssotHomeRoot().fsPath).load();
      await setUpWebsiteStack(config);
    }),
  );
}

/**
 * These identify a tree item by shape, and the shape is not unique.
 *
 * `AcpBridgeTreeItem` once carried a `providerId` holding the *vendor* it sits
 * beneath, which made it indistinguishable from a provider row: the visibility
 * toggle on "Anthropic — Claude subscription" flipped Anthropic's API provider,
 * and the info action reported on it. That row no longer has the property, but
 * relying on its absence alone is how the bug happened, so both guards also
 * require the `model-` context value — the same namespace the `when` clauses in
 * `package.json` use to decide these commands are offered at all.
 */
/**
 * The derived state for one guide.
 *
 * Reuses the participant's collectors rather than re-deriving: two readings of
 * "is ACP set up" that could disagree is exactly the drift the shared
 * walkthrough module exists to prevent.
 */
async function collectSetupSteps(
  guideId: string,
  atlas: AtlasMindContext,
  participant: typeof import('./chat/participant.js'),
): Promise<import('./core/setupWalkthrough.js').SetupStep[]> {
  if (guideId === 'acp') {
    return participant.collectAcpSetupSteps(atlas);
  }
  if (guideId === 'buzz') {
    return participant.collectBuzzSetupSteps(atlas);
  }
  return [];
}

function isModelContextValue(item: unknown): boolean {
  const contextValue = (item as { contextValue?: unknown } | null)?.contextValue;
  return typeof contextValue === 'string' && contextValue.startsWith('model-');
}

function isModelProviderTreeItem(item: unknown): item is ModelProviderTreeItem {
  return typeof item === 'object' && item !== null
    && 'providerId' in item && !('modelId' in item) && isModelContextValue(item);
}

function isModelTreeItem(item: unknown): item is ModelTreeItem {
  return typeof item === 'object' && item !== null
    && 'providerId' in item && 'modelId' in item && isModelContextValue(item);
}

function isAcpBridgeTreeItem(item: unknown): item is AcpBridgeTreeItem {
  const candidate = item as { contextValue?: unknown; vendorId?: unknown; agentId?: unknown } | null;
  return candidate !== null
    && typeof candidate === 'object'
    && typeof candidate.contextValue === 'string'
    && candidate.contextValue.startsWith('acp-bridge-')
    && typeof candidate.vendorId === 'string'
    && typeof candidate.agentId === 'string';
}

function buildAgentSummary(atlas: AtlasMindContext, agent: AgentDefinition): string {
  const enabled = atlas.agentRegistry.isEnabled(agent.id);
  const performance = atlas.agentRegistry.getPerformance(agent.id);
  const skillNames = agent.skills
    .map(skillId => atlas.skillsRegistry.listSkills().find(skill => skill.id === skillId)?.name ?? skillId)
    .slice(0, 8);
  const successRate = performance && performance.totalTasks > 0
    ? `${Math.round((performance.successes / performance.totalTasks) * 100)}% success across ${performance.totalTasks} run${performance.totalTasks === 1 ? '' : 's'}`
    : 'No execution history recorded yet';
  const allowedModels = agent.allowedModels && agent.allowedModels.length > 0
    ? agent.allowedModels.join(', ')
    : 'Any routed model that matches the task';
  const skillPolicy = resolveAgentSkillPolicy(agent);
  const skillPolicyLabel = skillPolicy === 'task-scoped'
    ? 'Task-scoped (up to 12 relevant eligible tools)'
    : skillPolicy === 'allowlist'
      ? 'Exact allowlist'
      : 'All enabled skills (advanced)';

  return [
    agent.description,
    '',
    `**Role:** ${agent.role}`,
    `**Status:** ${enabled ? 'Enabled' : 'Disabled'}`,
    `**Type:** ${agent.builtIn ? 'Built-in' : 'Custom'}`,
    `**Allowed models:** ${allowedModels}`,
    `**Skill policy:** ${skillPolicyLabel}`,
    `**Eligible skills:** ${skillNames.length > 0 ? skillNames.join(', ') : skillPolicy === 'task-scoped' ? 'Enabled built-in skills' : skillPolicy === 'all' ? 'Every enabled skill' : 'None'}`,
    `**Performance:** ${successRate}`,
  ].join('\n');
}

function buildSkillSummary(atlas: AtlasMindContext, skill: SkillDefinition): string {
  const enabled = atlas.skillsRegistry.isEnabled(skill.id);
  const scanResult = atlas.skillsRegistry.getScanResult(skill.id);
  const properties = skill.parameters?.properties;
  const parameterNames = properties && typeof properties === 'object'
    ? Object.keys(properties)
    : [];
  const source = skill.builtIn
    ? 'Built-in skill'
    : skill.source ?? 'No source path recorded';
  const kind = skill.builtIn ? 'Built-in' : isMcpSkill(skill) ? 'MCP-backed' : 'Custom';
  const folder = Array.isArray(skill.panelPath) && skill.panelPath.length > 0
    ? skill.panelPath.join(' / ')
    : 'Top level';
  const scanLabel = !scanResult
    ? 'Not scanned yet'
    : scanResult.status === 'passed'
      ? `Passed${scanResult.issues.length > 0 ? ` with ${scanResult.issues.length} warning(s)` : ''}`
      : scanResult.status === 'failed'
        ? `Failed with ${scanResult.issues.filter(issue => issue.severity === 'error').length} error(s)`
        : 'Not scanned yet';

  return [
    skill.description,
    '',
    `**Status:** ${enabled ? 'Enabled' : 'Disabled'}`,
    `**Type:** ${kind}`,
    `**Folder:** ${folder}`,
    `**Security scan:** ${scanLabel}`,
    `**Parameters:** ${parameterNames.length > 0 ? parameterNames.join(', ') : 'No declared parameters'}`,
    `**Source:** ${source}`,
  ].join('\n');
}

// ── Provider & model knowledge base ──────────────────────────────
// Static profiles used by buildModelSummary() to give users enough context
// to make an informed decision about signing up for a provider.

interface ProviderProfile {
  tagline: string;
  strengths: string[];
  weaknesses: string[];
  notable: string;
}

const PROVIDER_PROFILES: Record<string, ProviderProfile> = {
  anthropic: {
    tagline: 'The maker of Claude — strong reasoning, safety, and 200 K context across all models.',
    strengths: [
      'Consistently top-ranked on coding and reasoning benchmarks',
      'All models share a 200 K token context window',
      'Strong safety and constitutional AI approach reduces harmful outputs',
      'Tool use and vision are available on most models',
    ],
    weaknesses: [
      'No free tier on the direct API',
      'Higher per-token cost than many alternatives',
      'Data processed on Anthropic servers (US-based)',
    ],
    notable: 'Claude Sonnet 4 is the sweet spot for cost/quality. Opus 4 is Anthropic\'s most capable model and competes with the strongest frontier models.',
  },
  openai: {
    tagline: 'The largest AI ecosystem — GPT and o-series models with unmatched third-party integrations.',
    strengths: [
      'Widest ecosystem: plugins, SDKs, and tooling built around OpenAI first',
      'GPT-4.1 and GPT-5 series are strong all-rounders',
      'o-series models excel at complex multi-step reasoning',
      'Reliable uptime and well-documented APIs',
    ],
    weaknesses: [
      'Higher prices than many comparable providers',
      'Privacy concerns: data may be used for model improvements unless opted out',
      'US-based servers only (no regional data residency on standard plans)',
    ],
    notable: 'GPT-4o and GPT-4.1 are included in GitHub Copilot paid plans. o3 and o4-mini are the strongest reasoning models in the portfolio.',
  },
  google: {
    tagline: 'Gemini models with the largest available context window (up to 2M tokens) and multimodal capability.',
    strengths: [
      'Gemini 2.5 Pro supports a 1M+ token context — ideal for large codebases or documents',
      'Free tier available on Google AI Studio',
      'Strong multimodal capability (text, image, video, audio)',
      'Competitive pricing on Flash variants',
    ],
    weaknesses: [
      'API stability and latency can be less consistent than Anthropic/OpenAI',
      'Content safety filters may refuse more edge-case prompts',
      'Quota limits on free tier are restrictive',
    ],
    notable: 'Gemini 2.5 Flash is one of the cheapest capable models available. Gemini 2.5 Pro is the best choice when you need to process very large files or codebases in one shot.',
  },
  azure: {
    tagline: 'OpenAI models hosted in your own Azure region — the enterprise option for data residency and compliance.',
    strengths: [
      'Data stays in your Azure region — critical for regulated industries',
      'Enterprise SLA, private endpoints, and Azure RBAC integration',
      'Same GPT models as OpenAI direct, without data training by default',
    ],
    weaknesses: [
      'Complex setup: requires creating deployments per model',
      'Adds infrastructure cost and management overhead',
      'Model availability lags behind OpenAI direct by weeks to months',
    ],
    notable: 'Best if your organisation already uses Azure and needs GDPR, HIPAA, or SOC 2 compliance guarantees. Overkill for personal or small-team use.',
  },
  mistral: {
    tagline: 'A European AI lab — competitive models with GDPR-friendly EU data processing.',
    strengths: [
      'EU-based company and servers — strong choice for GDPR compliance',
      'Codestral is purpose-built for code and outperforms many larger models on coding tasks',
      'Competitive pricing, especially on the Mistral Small tier',
      'Strong multilingual capability across European languages',
    ],
    weaknesses: [
      'Smaller model portfolio than OpenAI or Anthropic',
      'Context window (128K max) trails Google Gemini',
      'Less community tooling compared to the biggest providers',
    ],
    notable: 'If EU data residency matters to you, Mistral is currently the strongest option. Mistral Large and Magistral Medium are competitive with frontier models for reasoning tasks.',
  },
  deepseek: {
    tagline: 'Chinese AI lab offering frontier-level reasoning at a fraction of the price — with important privacy caveats.',
    strengths: [
      'DeepSeek R1 matches or exceeds OpenAI o1 on many reasoning benchmarks at ~10× lower cost',
      'DeepSeek V3 is one of the cheapest capable general-purpose models available',
      'Open-weight versions of R1 can be self-hosted',
    ],
    weaknesses: [
      'Company and servers are based in China — data is subject to Chinese law',
      'Known to filter responses on politically sensitive topics (Tiananmen Square, Taiwan, etc.)',
      'No guarantees of data privacy for proprietary code sent via the API',
    ],
    notable: 'Exceptional value for cost-sensitive workloads where data sensitivity is low. Not recommended for proprietary code, customer data, or regulated environments.',
  },
  zai: {
    tagline: 'z.ai (GLM) — Chinese provider offering GLM-4 models optimised for Chinese-language tasks.',
    strengths: [
      'Strong Chinese-language performance',
      'Competitive pricing for GLM-4 models',
    ],
    weaknesses: [
      'Primarily targeted at Chinese-language applications and Chinese market users',
      'Smaller international community and fewer integrations',
      'Data hosted in China',
    ],
    notable: 'Best suited to Chinese-language workflows or users already integrated into the Zhipu AI ecosystem.',
  },
  bedrock: {
    tagline: 'AWS-managed access to multiple frontier models — best if you are already deep in the AWS ecosystem.',
    strengths: [
      'Access Claude, Llama, Amazon Nova, Cohere, and others through one managed service',
      'Data stays in your AWS region with VPC and PrivateLink support',
      'Integrated with AWS IAM, CloudWatch, and billing',
    ],
    weaknesses: [
      'Requires an AWS account with Bedrock access enabled per region',
      'More complex setup than direct provider APIs',
      'Pricing adds an AWS margin on top of base model costs',
      'Model availability varies by region',
    ],
    notable: 'The right choice if your team is already on AWS and needs a single managed endpoint. Nova Micro and Haiku on Bedrock are among the cheapest capable models.',
  },
  xai: {
    tagline: 'xAI\'s Grok models — real-time data access via X and a multi-million token context window.',
    strengths: [
      'Grok 4 has a 2M token context window — one of the largest available',
      'Can access real-time information from X (Twitter) when enabled',
      'Competitive performance on reasoning and coding tasks',
    ],
    weaknesses: [
      'Smaller ecosystem than OpenAI or Anthropic',
      'Fewer third-party integrations and limited community tooling',
      'API is newer and has had occasional stability issues',
    ],
    notable: 'Grok 4 competes directly with frontier models. The real-time X data access is a unique differentiator for tasks requiring current news or social trends.',
  },
  cohere: {
    tagline: 'Canadian AI company specialising in retrieval-augmented generation and enterprise search.',
    strengths: [
      'Command-R+ is purpose-built for RAG — excellent at grounded, citation-backed responses',
      'Canadian company — strong privacy position and GDPR-friendly',
      'Competitive enterprise pricing and contract options',
    ],
    weaknesses: [
      'Less capable than frontier models for creative or complex reasoning tasks',
      'Smaller community and fewer integrations than OpenAI/Anthropic',
      'Not the best choice for general-purpose chat or code generation',
    ],
    notable: 'If your primary use case is search, document retrieval, or building a RAG pipeline, Cohere is among the best specialised options.',
  },
  perplexity: {
    tagline: 'AI search assistant — every response includes live web citations by default.',
    strengths: [
      'Built-in real-time web search included in every Sonar model response',
      'Ideal for research, fact-checking, and current-events queries',
      'Sonar Deep Research produces detailed multi-source reports',
    ],
    weaknesses: [
      'Not suited for code generation, long document processing, or creative tasks',
      'Context window is smaller than general-purpose models',
      'Pricing is per-request, not per-token — can be expensive at high volume',
    ],
    notable: 'Use Perplexity when you need factual, cited, up-to-date answers. Not a general coding or reasoning model — pair with Anthropic or OpenAI for those workloads.',
  },
  huggingface: {
    tagline: 'Access to thousands of open-source and research models via the HuggingFace Inference API.',
    strengths: [
      'Enormous model variety — many niche, fine-tuned, and research-only models',
      'Access to models not available anywhere else',
      'Free tier available for low-volume use',
    ],
    weaknesses: [
      'Performance and reliability vary significantly across models',
      'Cold-start delays on less popular models',
      'Not suitable for production workloads without a Pro or Enterprise plan',
    ],
    notable: 'Best for experimentation and accessing specialised fine-tuned models. Not recommended as your primary provider for production tasks.',
  },
  nvidia: {
    tagline: 'NVIDIA NIM — optimised inference microservices for open models, runnable on-premises or via NVIDIA cloud.',
    strengths: [
      'Highly optimised inference using TensorRT-LLM',
      'Self-hostable via NVIDIA GPU infrastructure',
      'Wide selection of open-weight models with enterprise support',
    ],
    weaknesses: [
      'Requires an NVIDIA account and NGC API key',
      'Cloud credits can be expensive',
      'Primarily aimed at enterprise/on-premises deployments',
    ],
    notable: 'Best for teams that need GPU-accelerated inference on-premises or want NVIDIA\'s enterprise support tier. The cloud API is a convenient way to evaluate before deploying on your own hardware.',
  },
  openrouter: {
    tagline: 'One API key for 200+ models — the easiest way to experiment across providers without managing multiple subscriptions.',
    strengths: [
      'Single API key provides access to models from OpenAI, Anthropic, Google, Meta, Mistral, and many more',
      'Transparent pricing comparison — see cost per model before choosing',
      'Easy to switch models without code changes',
      'Some models available at no cost (rate-limited free tier)',
    ],
    weaknesses: [
      'Adds a small markup over direct provider pricing (typically 5–10%)',
      'One additional network hop introduces a few milliseconds of extra latency',
      'Requires a credit card even for the free tier; credits are pre-purchased',
      'Cannot access provider-specific features not exposed via the OpenAI-compat API',
    ],
    notable: 'Ideal for prototyping, benchmarking, or running experiments across many models without separate accounts. For production with a specific model, connecting directly to that provider is usually cheaper.',
  },
  groq: {
    tagline: 'Ultra-fast inference using custom LPU hardware — often 10× faster than GPU-based providers.',
    strengths: [
      'Dramatically lower latency than GPU-based inference — typically 200–500 tokens/second',
      'Competitive pricing for fast inference',
      'Strong selection of Llama and Mixtral models',
      'Free tier available with generous rate limits',
    ],
    weaknesses: [
      'Limited to a curated set of open-weight models — no proprietary frontier models',
      'Context windows are often smaller than those offered by the upstream model provider',
      'Rate limits can be restrictive on the free tier',
    ],
    notable: 'Best when response speed is the primary concern — real-time chat, voice interfaces, or low-latency pipelines. Not the right choice when you need GPT-4 or Claude.',
  },
  together: {
    tagline: 'Cloud inference for open-weight models — wide selection with competitive pricing and fine-tuning support.',
    strengths: [
      'Large catalogue of open-weight models including Llama, Qwen, Mistral, DeepSeek, and more',
      'Supports fine-tuned model deployment alongside the base catalogue',
      'Competitive pricing, especially on Turbo variants',
    ],
    weaknesses: [
      'Inference speed is not the fastest — Groq and Fireworks are generally quicker',
      'Fewer enterprise features than AWS Bedrock or Azure',
      'Quality of less popular models can be inconsistent',
    ],
    notable: 'A good middle-ground provider for open-weight models. Turbo variants offer the best speed/cost ratio. Also worth considering if you plan to fine-tune a model on your own data.',
  },
  fireworks: {
    tagline: 'Fast, production-ready inference for open-weight models with strong uptime guarantees.',
    strengths: [
      'Among the fastest GPU inference for open-weight models',
      'Good reliability and uptime for production workloads',
      'Supports many Llama, DeepSeek, Qwen, and Mistral variants',
      'Competitive pricing at scale',
    ],
    weaknesses: [
      'Smaller model catalogue than Together AI or Hugging Face',
      'Less known — smaller community and fewer tutorials',
      'Free tier is limited',
    ],
    notable: 'A strong production choice for teams that want open-weight models with speed closer to Groq but with a wider model selection and better enterprise SLAs.',
  },
  qwen: {
    tagline: 'Alibaba\'s Qwen series — exceptional value for Asian-language tasks with an ultra-long context option.',
    strengths: [
      'Qwen-Long supports up to 10 million tokens — the largest context window available',
      'Competitive pricing, especially on Qwen-Turbo',
      'Strong performance on Chinese and other Asian languages',
      'Qwen-Max competes with frontier proprietary models on benchmarks',
    ],
    weaknesses: [
      'Servers are in China — data is subject to Chinese law',
      'Known to filter responses on politically sensitive topics',
      'International support and documentation less comprehensive than US providers',
    ],
    notable: 'An outstanding value choice when you need very long context processing and data sensitivity is low. The international endpoint (DashScope) is more accessible than the mainland endpoint.',
  },
  moonshot: {
    tagline: 'Moonshot AI\'s Kimi — a Chinese long-context specialist with strong document analysis capability.',
    strengths: [
      'Up to 128 K token context window at competitive pricing',
      'Optimised for long-form document understanding and analysis',
      'Strong Chinese language performance',
    ],
    weaknesses: [
      'Primarily designed for the Chinese market — limited international documentation',
      'Data hosted in China',
      'Smaller model range than most providers',
    ],
    notable: 'Best for lengthy document analysis tasks, especially in Chinese. If you need 128K context at lower cost than US providers, Kimi is worth evaluating — with appropriate data sensitivity considerations.',
  },
  yi: {
    tagline: '01.AI\'s Yi series — open-weight Chinese models with public API access and reasonable pricing.',
    strengths: [
      'Yi models are open-weight and available for self-hosting if needed',
      'Competitive pricing, especially Yi-Lightning',
      'Yi-Large performs well on general reasoning and coding tasks',
      'Vision capability available on Yi-Vision',
    ],
    weaknesses: [
      'Not competitive with top frontier models on complex reasoning',
      'Data hosted in China',
      'Smaller community and fewer integrations internationally',
    ],
    notable: 'A good option if you need a low-cost open-weight model via API without managing your own infrastructure. The open-weight availability means you can self-host later if needed.',
  },
  minimax: {
    tagline: 'Chinese multimodal provider — notable for the MiniMax Text-01 model with a 1M token context window.',
    strengths: [
      'MiniMax Text-01 offers a 1 million token context window — among the longest available',
      'Multimodal capabilities (text, image, audio)',
      'Competitive pricing for long-context tasks',
    ],
    weaknesses: [
      'Less proven on Western benchmarks than established providers',
      'Primarily targeted at the Chinese market',
      'Data hosted in China; limited international compliance documentation',
    ],
    notable: 'Worth evaluating specifically for long-document or multi-document workflows where 1M context is genuinely needed. For standard tasks, more established providers are a safer choice.',
  },
  local: {
    tagline: 'Locally-hosted models via Ollama, LM Studio or Unsloth Studio — no data leaves your machine.',
    strengths: [
      'Complete data privacy — nothing is sent to external servers',
      'Zero per-token cost after initial hardware investment',
      'Works fully offline',
    ],
    weaknesses: [
      'Model quality is limited by available hardware (VRAM)',
      'Setup requires installing Ollama, LM Studio or Unsloth Studio separately',
      'Slower inference than cloud providers unless you have a capable GPU',
    ],
    notable: 'The right choice when data privacy is non-negotiable (proprietary code, customer data). For best results use quantised Llama 3.x or Qwen 3 models on an 8 GB+ GPU.',
  },
  copilot: {
    tagline: 'GitHub Copilot — access premium models through your VS Code Copilot subscription, no separate API key needed.',
    strengths: [
      'Many flagship models (GPT-4.1, Claude Sonnet 4, Gemini 2.5 Pro) included in Copilot paid plans',
      'No API key management — uses your VS Code Copilot session',
      'Premium request units reset monthly, making it predictable to budget',
    ],
    weaknesses: [
      'Premium models (Claude Opus, o3) consume more request units per call',
      'Rate limits may apply during peak times',
      'Cannot use models not yet approved for Copilot',
    ],
    notable: 'If you have an active GitHub Copilot subscription, this is the most cost-efficient way to access frontier models for moderate workloads. Heavy usage is better served by direct API access.',
  },
};

/** Build a human-readable model context note based on capabilities and pricing tier. */
function buildModelContextNote(model: import('./types.js').ModelInfo): string {
  const notes: string[] = [];
  const { capabilities, contextWindow, inputPricePer1k } = model;

  if (capabilities.includes('reasoning')) {
    notes.push('Reasoning / thinking model — best for complex multi-step problems; typically slower and more expensive per call.');
  }
  if (capabilities.includes('vision')) {
    notes.push('Multimodal — can process images alongside text.');
  }
  if (contextWindow >= 500_000) {
    notes.push(`${(contextWindow / 1_000).toFixed(0)} K context window — suited for very large codebases or documents.`);
  } else if (contextWindow >= 128_000) {
    notes.push(`${(contextWindow / 1_000).toFixed(0)} K context window — comfortable for most real-world tasks.`);
  }

  const inputCostPer1M = inputPricePer1k * 1000;
  if (inputCostPer1M === 0) {
    notes.push('Free to use (locally hosted or no-cost tier).');
  } else if (inputCostPer1M < 0.1) {
    notes.push('Very cheap — suitable for high-volume automation where cost matters most.');
  } else if (inputCostPer1M > 10) {
    notes.push('Premium pricing — reserve for tasks where quality is the top priority.');
  }

  return notes.join(' ');
}

export async function buildModelSummary(
  atlas: AtlasMindContext,
  item: ModelProviderTreeItem | ModelTreeItem,
): Promise<string> {
  const provider = atlas.modelRouter.listProviders().find(candidate => candidate.id === item.providerId);
  if (!provider) {
    return 'AtlasMind could not find provider metadata for this item.';
  }

  if (isModelTreeItem(item)) {
    const model = provider.models.find(candidate => candidate.id === item.modelId);
    if (!model) {
      return `AtlasMind could not find the model metadata for \`${item.modelId}\`.`;
    }

    const docsUrl = atlas.getModelInfoUrl(item.providerId as ProviderId, item.modelId);
    const contextNote = buildModelContextNote(model);
    const profile = PROVIDER_PROFILES[item.providerId];

    const sections: string[] = [
      `**Provider:** ${provider.displayName}`,
      `**Status:** ${model.enabled ? 'Enabled' : 'Disabled'}`,
      `**Context window:** ${model.contextWindow.toLocaleString()} tokens`,
      `**Capabilities:** ${model.capabilities.join(', ')}`,
      `**Input price:** ${formatUsd(model.inputPricePer1k)}/1K tokens`,
      `**Output price:** ${formatUsd(model.outputPricePer1k)}/1K tokens`,
      ...(typeof model.premiumRequestMultiplier === 'number' ? [`**Copilot premium multiplier:** ${model.premiumRequestMultiplier}×`] : []),
    ];

    if (contextNote) {
      sections.push('', `**Notes:** ${contextNote}`);
    }

    if (profile) {
      sections.push('', `### About ${provider.displayName}`, profile.tagline);
      sections.push(
        '',
        '**Strengths**',
        ...profile.strengths.map(s => `- ${s}`),
        '',
        '**Weaknesses**',
        ...profile.weaknesses.map(w => `- ${w}`),
        '',
        `**Notable:** ${profile.notable}`,
      );
    }

    if (docsUrl) {
      sections.push('', `[Provider documentation](${docsUrl})`);
    }

    return sections.join('\n');
  }

  // ── Provider summary ─────────────────────────────────────────────
  const configured = item.configured;
  const enabledModels = provider.models.filter(model => model.enabled).length;
  const docsUrl = atlas.getModelInfoUrl(item.providerId as ProviderId);
  const liveLocalEngineModels = item.providerId === 'local' && configured
    ? await getLiveLocalEngineModels(atlas)
    : undefined;
  const profile = PROVIDER_PROFILES[item.providerId];

  const sections: string[] = [
    `**Status:** ${item.enabled ? 'Enabled' : 'Disabled'}`,
    `**Configuration:** ${configured ? 'Configured' : 'Not configured'}`,
    `**Pricing model:** ${provider.pricingModel}`,
    `**${item.providerId === 'local' ? 'Atlas routed models available' : 'Models available'}:** ${provider.models.length}`,
    `**${item.providerId === 'local' ? 'Atlas routed models enabled' : 'Models enabled'}:** ${enabledModels}`,
  ];

  if (liveLocalEngineModels && liveLocalEngineModels.length > 0) {
    sections.push(
      `**Engine models loaded:** ${liveLocalEngineModels.length}`,
      `**Live engine model list:** ${liveLocalEngineModels.map(modelId => `\`${modelId}\``).join(', ')}`,
    );
  }

  // Read after the live list, which is the listing that records them.
  const heldBack = item.providerId === 'local' && configured
    ? describeHeldBackLocalModels(atlas)
    : [];
  if (heldBack.length > 0) {
    sections.push(`**Listed but not routable:** ${heldBack.join(' ')}`);
  }

  // "Some" read as reassurance when the answer was "all": a provider whose every
  // model is switched off is enabled in name only, and the router cannot pick
  // anything on it.
  if (item.partiallyEnabled && enabledModels === 0) {
    sections.push(`**Not routable:** all ${provider.models.length} models on this provider are switched off, so AtlasMind cannot route to any of them. Switch one back on in the Models view.`);
  } else if (item.partiallyEnabled) {
    sections.push(`**Mixed state:** ${provider.models.length - enabledModels} of ${provider.models.length} models are switched off`);
  }

  if (profile) {
    sections.push(
      '',
      `### About ${provider.displayName}`,
      profile.tagline,
      '',
      '**Strengths**',
      ...profile.strengths.map(s => `- ${s}`),
      '',
      '**Weaknesses**',
      ...profile.weaknesses.map(w => `- ${w}`),
      '',
      `**Notable:** ${profile.notable}`,
    );
  }

  if (docsUrl) {
    sections.push('', `[Provider documentation](${docsUrl})`);
  }

  return sections.join('\n');
}

/**
 * What the local adapter's last listing held back, and why — models a runtime
 * lists that AtlasMind does not route to. Without this line the provider
 * summary and the local model advisor disagree with nothing to explain it: the
 * advisor calls a model installed and the routed list simply leaves it out.
 */
function describeHeldBackLocalModels(atlas: AtlasMindContext): string[] {
  const adapter = atlas.providerRegistry.get('local') as Partial<Pick<LocalEchoAdapter, 'describeHeldBackModels'>> | undefined;
  if (!adapter || typeof adapter.describeHeldBackModels !== 'function') {
    return [];
  }
  return describeUnslothHeldBack(adapter.describeHeldBackModels());
}

async function getLiveLocalEngineModels(atlas: AtlasMindContext): Promise<string[] | undefined> {
  const adapter = atlas.providerRegistry.get('local');
  if (!adapter) {
    return undefined;
  }

  try {
    const models = await adapter.listModels();
    const configuredEndpoints = getConfiguredLocalEndpoints({
      getEndpoints: () => vscode.workspace.getConfiguration('atlasmind').get<unknown>('localOpenAiEndpoints'),
      getLegacyBaseUrl: () => vscode.workspace.getConfiguration('atlasmind').get<string>('localOpenAiBaseUrl'),
    });
    const normalized = models
      .filter(modelId => typeof modelId === 'string' && modelId.trim().length > 0)
      .map(modelId => describeLocalModel(modelId, configuredEndpoints));
    return normalized.length > 0 ? normalized : undefined;
  } catch {
    return undefined;
  }
}

function buildMcpServerSummary(item: McpServerTreeItem): string {
  const { config, status, error, tools } = item.state;
  const endpoint = config.transport === 'http'
    ? config.url ?? 'No URL configured'
    : `${config.command ?? 'No command configured'}${config.args && config.args.length > 0 ? ` ${config.args.join(' ')}` : ''}`;

  return [
    `**Status:** ${status}`,
    `**Transport:** ${config.transport}`,
    `**Enabled on startup:** ${config.enabled ? 'Yes' : 'No'}`,
    `**Endpoint:** ${endpoint}`,
    `**Tools discovered:** ${tools.length}`,
    ...(tools.length > 0 ? [`**Tool list:** ${tools.map(tool => `\`${tool.name}\``).join(', ')}`] : ['**Tool list:** No tools discovered yet']),
    ...(error ? [`**Last error:** ${error}`] : []),
  ].join('\n');
}

type VsCodeMcpConfigSource = {
  label: string;
  uri: vscode.Uri;
};

type VsCodeMcpImportCandidate = {
  source: string;
  config: Omit<McpServerConfig, 'id'>;
};

type VsCodeMcpImportSkip = {
  source: string;
  serverName?: string;
  reason: string;
};

async function importVsCodeMcpServers(atlas: AtlasMindContext): Promise<void> {
  const sources = await findVsCodeMcpConfigSources(atlas.extensionContext);
  if (sources.length === 0) {
    const choice = await vscode.window.showInformationMessage(
      'No VS Code MCP configuration files were found in the current profile or workspace.',
      'Open MCP Servers',
    );
    if (choice === 'Open MCP Servers') {
      await vscode.commands.executeCommand('atlasmind.openMcpServers');
    }
    return;
  }

  const candidates: VsCodeMcpImportCandidate[] = [];
  const skips: VsCodeMcpImportSkip[] = [];
  for (const source of sources) {
    const parsed = await readVsCodeMcpConfigSource(source);
    candidates.push(...parsed.candidates);
    skips.push(...parsed.skips);
  }

  if (candidates.length === 0) {
    const choice = await vscode.window.showWarningMessage(
      buildVsCodeMcpImportFailureMessage(sources, skips),
      'Open MCP Servers',
    );
    if (choice === 'Open MCP Servers') {
      await vscode.commands.executeCommand('atlasmind.openMcpServers');
    }
    return;
  }

  const result = await atlas.mcpServerRegistry.importServers(candidates.map(candidate => candidate.config));
  atlas.skillsRefresh.fire();

  const summary = buildVsCodeMcpImportSummary(sources, result, skips.length);
  const action = await vscode.window.showInformationMessage(summary, 'Open MCP Servers');
  if (action === 'Open MCP Servers') {
    await vscode.commands.executeCommand('atlasmind.openMcpServers');
  }
}

function formatUsd(value: number): string {
  return formatCostAdaptive(value);
}

async function assignModelToAgents(atlas: AtlasMindContext, modelId: string): Promise<void> {
  const agents = atlas.agentRegistry.listAgents();
  const currentAssignments = new Set(
    agents
      .filter(agent => agent.allowedModels?.includes(modelId))
      .map(agent => agent.id),
  );

  const selectedAgentIds = await promptForAgentAssignments(
    agents,
    currentAssignments,
    `Assign ${modelId} to agents`,
  );
  if (!selectedAgentIds) {
    return;
  }

  for (const agent of agents) {
    const current = agent.allowedModels ? new Set(agent.allowedModels) : undefined;
    const shouldAssign = selectedAgentIds.has(agent.id);

    if (shouldAssign) {
      const next = current ? new Set(current) : new Set<string>();
      next.add(modelId);
      await atlas.updateAgentAllowedModels(agent.id, [...next]);
      continue;
    }

    if (!current) {
      continue;
    }

    current.delete(modelId);
    await atlas.updateAgentAllowedModels(agent.id, current.size > 0 ? [...current] : undefined);
  }

  void vscode.window.showInformationMessage(`Updated agent assignments for ${modelId}.`);
}

async function assignProviderToAgents(atlas: AtlasMindContext, providerId: ProviderId): Promise<void> {
  const provider = atlas.modelRouter.listProviders().find(candidate => candidate.id === providerId);
  if (!provider) {
    return;
  }

  const providerModelIds = provider.models.map(model => model.id);
  if (providerModelIds.length === 0) {
    void vscode.window.showInformationMessage(`No models are currently available for ${provider.displayName}.`);
    return;
  }

  const agents = atlas.agentRegistry.listAgents();
  const currentAssignments = new Set(
    agents
      .filter(agent => providerModelIds.some(modelId => agent.allowedModels?.includes(modelId)))
      .map(agent => agent.id),
  );

  const selectedAgentIds = await promptForAgentAssignments(
    agents,
    currentAssignments,
    `Assign all ${provider.displayName} models to agents`,
  );
  if (!selectedAgentIds) {
    return;
  }

  for (const agent of agents) {
    const current = agent.allowedModels ? new Set(agent.allowedModels) : undefined;
    const shouldAssign = selectedAgentIds.has(agent.id);

    if (shouldAssign) {
      const next = current ? new Set(current) : new Set<string>();
      for (const modelId of providerModelIds) {
        next.add(modelId);
      }
      await atlas.updateAgentAllowedModels(agent.id, [...next]);
      continue;
    }

    if (!current) {
      continue;
    }

    for (const modelId of providerModelIds) {
      current.delete(modelId);
    }
    await atlas.updateAgentAllowedModels(agent.id, current.size > 0 ? [...current] : undefined);
  }

  void vscode.window.showInformationMessage(`Updated agent assignments for ${provider.displayName}.`);
}

async function promptForAgentAssignments(
  agents: AgentDefinition[],
  currentAssignments: Set<string>,
  title: string,
): Promise<Set<string> | undefined> {
  const picks = agents.map(agent => ({
    label: agent.name,
    description: agent.role,
    detail: agent.allowedModels && agent.allowedModels.length > 0
      ? `${agent.allowedModels.length} explicit model assignment(s)`
      : 'Currently unrestricted',
    picked: currentAssignments.has(agent.id),
    agentId: agent.id,
  }));

  const selected = await vscode.window.showQuickPick(picks, {
    canPickMany: true,
    title,
    placeHolder: 'Select agents that should receive this explicit assignment.',
    ignoreFocusOut: true,
  });

  if (!selected) {
    return undefined;
  }

  return new Set(selected.map(item => item.agentId));
}

/**
 * The folder a project-memory command acts on: the SSOT home.
 *
 * Bootstrap, import, update, describe and purge all write project memory, so
 * they go where it lives (`ssotHomeRoot()`), never to a folder picked for the
 * occasion — a bootstrap into the second folder of a workspace whose memory is
 * in the first would create a second `project_memory/` and make the home
 * ambiguous by itself. The one exception is a workspace with no project memory
 * anywhere yet: there the person chooses where it begins, which is the decision
 * the probe will find afterwards.
 *
 * `null` means the home is ambiguous and the refusal has been shown;
 * `undefined` means no folder is open (or the pick was dismissed).
 */
async function pickSsotHomeFolder(): Promise<vscode.WorkspaceFolder | undefined | null> {
  const home = ssotHomeRoot();
  if (home.refusal) {
    void vscode.window.showWarningMessage(home.refusal);
    return null;
  }
  if (home.location.rule === 'no-ssot-first-folder') {
    return pickWorkspaceFolder();
  }
  return home.folder;
}

// ── Skill add helpers ────────────────────────────────────────────

async function createSkillTemplate(atlas: AtlasMindContext, initialFolderPath?: string): Promise<void> {
  const workspaceFolder = await pickWorkspaceFolder();
  if (!workspaceFolder) {
    vscode.window.showWarningMessage('Open a folder first to create a skill template.');
    return;
  }

  const folderPath = await resolveTargetSkillFolderPath(atlas, workspaceFolder, initialFolderPath);
  if (folderPath === null) {
    return;
  }

  const id = await vscode.window.showInputBox({
    prompt: 'Skill identifier',
    placeHolder: 'my-skill',
    validateInput(v) {
      return /^[a-z][a-z0-9-]*$/.test(v)
        ? null
        : 'Use lowercase letters, numbers, and hyphens only';
    },
  });
  if (!id) { return; }

  const dir = folderPath
    ? vscode.Uri.joinPath(workspaceFolder.uri, '.atlasmind', 'skills', ...splitSkillFolderPath(folderPath))
    : vscode.Uri.joinPath(workspaceFolder.uri, '.atlasmind', 'skills');
  const file = vscode.Uri.joinPath(dir, `${id}.js`);
  await vscode.workspace.fs.createDirectory(dir);
  if (folderPath) {
    atlas.skillsRegistry.registerCustomFolder(folderPath);
    await persistCustomSkillState(atlas);
    atlas.skillsRefresh.fire();
  }
  await vscode.workspace.fs.writeFile(file, Buffer.from(buildSkillTemplate(id), 'utf-8'));
  await vscode.window.showTextDocument(file);
  vscode.window.showInformationMessage(
    `Skill template created. Edit the file, save it, then use "Import .js skill" to register it.`,
  );
}

async function importSkillFile(atlas: AtlasMindContext, initialFolderPath?: string): Promise<void> {
  const uris = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    filters: { 'Skill modules (CommonJS .js)': ['js'] },
    title: 'Select a compiled skill .js file',
  });
  if (!uris || uris.length === 0) { return; }
  const filePath = uris[0].fsPath;
  const workspaceFolder = await pickWorkspaceFolder();
  if (!workspaceFolder) {
    vscode.window.showWarningMessage('Open a folder first to import a skill.');
    return;
  }
  const inferredFolderPath = inferSkillFolderPathFromSource(workspaceFolder, filePath);
  const folderPath = await resolveTargetSkillFolderPath(
    atlas,
    workspaceFolder,
    initialFolderPath ?? inferredFolderPath,
  );
  if (folderPath === null) {
    return;
  }

  // 1. Read source text for scanning
  const bytes = await vscode.workspace.fs.readFile(vscode.Uri.file(filePath));
  const source = Buffer.from(bytes).toString('utf-8');

  const { scanSkillSource } = await import('./core/skillScanner.js');
  const config = atlas.scannerRulesManager.getConfig();
  const tempId = path.basename(filePath, '.js');
  const scanResult = await scanSkillSource(tempId, source, config);

  if (scanResult.status === 'failed') {
    const errorLines = scanResult.issues
      .filter(i => i.severity === 'error')
      .map(i => `  Line ${i.line}: [${i.rule}] ${i.message}`)
      .join('\n');
    vscode.window.showErrorMessage(
      `Import blocked — security scan failed for "${path.basename(filePath)}":\n${errorLines}`,
      { modal: true },
    );
    return;
  }

  if (scanResult.issues.length > 0) {
    const proceed = await vscode.window.showWarningMessage(
      `"${path.basename(filePath)}" has ${scanResult.issues.length} warning(s). Proceed with import?`,
      { modal: true },
      'Import anyway',
    );
    if (proceed !== 'Import anyway') { return; }
  }

  const imported = await registerImportedSkill(atlas, filePath, scanResult, folderPath ?? inferredFolderPath);
  if (!imported) {
    return;
  }

  vscode.window.showInformationMessage(
    `Skill imported and is disabled. Enable it from the Skills panel once you have reviewed the source.`,
  );
}

async function draftSkillWithAtlas(atlas: AtlasMindContext, initialFolderPath?: string): Promise<void> {
  const workspaceFolder = await pickWorkspaceFolder();
  if (!workspaceFolder) {
    vscode.window.showWarningMessage('Open a folder first to let Atlas draft a skill.');
    return;
  }

  const folderPath = await resolveTargetSkillFolderPath(atlas, workspaceFolder, initialFolderPath);
  if (folderPath === null) {
    return;
  }

  const enabled = vscode.workspace.getConfiguration('atlasmind').get<boolean>('experimentalSkillLearningEnabled', false);
  if (!enabled) {
    vscode.window.showWarningMessage(
      'Experimental Skill Learning is not enabled. Turn it on in AtlasMind Settings → Experimental → Skill Learning.',
    );
    return;
  }

  const proceed = await vscode.window.showWarningMessage(
    SKILL_LEARNING_WARNING,
    { modal: true },
    'Generate Draft',
  );
  if (proceed !== 'Generate Draft') {
    return;
  }

  const goal = await vscode.window.showInputBox({
    prompt: 'Describe the job this new skill should do',
    placeHolder: 'Example: search the workspace for TODO comments and summarize them',
    validateInput(value) {
      return value.trim().length > 10 ? null : 'Provide a more specific skill goal.';
    },
  });
  if (!goal) {
    return;
  }

  const suggestedId = toSuggestedSkillId(goal);
  const skillId = await vscode.window.showInputBox({
    prompt: 'Skill identifier',
    value: suggestedId,
    validateInput(value) {
      return /^[a-z][a-z0-9-]*$/.test(value)
        ? null
        : 'Use lowercase letters, numbers, and hyphens only';
    },
  });
  if (!skillId) {
    return;
  }

  const configuration = vscode.workspace.getConfiguration('atlasmind');
  const taskProfile = new TaskProfiler().profileTask({
    userMessage: `Draft an AtlasMind skill: ${goal}`,
    phase: 'execution',
    requiresTools: false,
  });
  const model = atlas.modelRouter.selectModel(
    {
      budget: toBudgetMode(configuration.get<string>('budgetMode')),
      speed: toSpeedMode(configuration.get<string>('speedMode')),
      requiredCapabilities: ['code'],
    },
    undefined,
    taskProfile,
  );
  const providerId = resolveProviderIdForModel(model, atlas.modelRouter, 'local');
  const provider = atlas.providerRegistry.get(providerId);

  if (!provider) {
    vscode.window.showErrorMessage(
      `No provider adapter is registered for "${providerId}". Open Model Providers panel to configure it.`,
    );
    return;
  }

  let draftSource: string;
  try {
    const { dispatchGuardedCompletion } = await import('./core/modelEgress.js');
    const { isLocalProviderId } = await import('./core/backgroundMemoryPolicy.js');
    const response = await dispatchGuardedCompletion({
      provider,
      // The user names a goal, but the prompt around it is assembled by
      // AtlasMind, so the part carrying the goal is labelled as the operator's.
      origins: ['system-prompt', 'user-prompt'],
      external: !isLocalProviderId(providerId),
      request: {
        model,
        temperature: 0.2,
        maxTokens: 1600,
        messages: [
          {
            role: 'system',
            content: 'You write safe, minimal AtlasMind custom skill modules. Return only JavaScript source code for a CommonJS module.',
          },
          {
            role: 'user',
            content: buildSkillDraftPrompt({ skillId, goal }),
          },
        ],
      },
    });
    draftSource = extractGeneratedSkillCode(response.content);
  } catch (err) {
    vscode.window.showErrorMessage(`Atlas could not generate the skill draft: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }

  if (!draftSource.includes('exports.skill') && !draftSource.includes('module.exports.skill')) {
    vscode.window.showErrorMessage('Atlas returned a draft, but it does not look like a valid skill module.');
    return;
  }

  const dir = folderPath
    ? vscode.Uri.joinPath(workspaceFolder.uri, '.atlasmind', 'skills', ...splitSkillFolderPath(folderPath))
    : vscode.Uri.joinPath(workspaceFolder.uri, '.atlasmind', 'skills');
  const file = vscode.Uri.joinPath(dir, `${skillId}.js`);
  await vscode.workspace.fs.createDirectory(dir);
  if (folderPath) {
    atlas.skillsRegistry.registerCustomFolder(folderPath);
    await persistCustomSkillState(atlas);
    atlas.skillsRefresh.fire();
  }

  const { scanSkillSource } = await import('./core/skillScanner.js');
  const scanResult = await scanSkillSource(skillId, draftSource, atlas.scannerRulesManager.getConfig());
  await vscode.window.showTextDocument(file);

  if (scanResult.status === 'failed') {
    const errorCount = scanResult.issues.filter(issue => issue.severity === 'error').length;
    vscode.window.showErrorMessage(
      `Atlas created a draft at ${file.fsPath}, but the security scan found ${errorCount} error(s). Review and fix it before importing.`,
      { modal: true },
    );
    return;
  }

  const importChoice = await vscode.window.showInformationMessage(
    scanResult.issues.length > 0
      ? `Atlas created and scanned the draft with ${scanResult.issues.length} warning(s). Import it now as disabled?`
      : 'Atlas created and scanned the draft successfully. Import it now as disabled?',
    { modal: true },
    'Import Disabled',
  );
  if (importChoice !== 'Import Disabled') {
    return;
  }

  const imported = await registerImportedSkill(atlas, file.fsPath, scanResult, folderPath);
  if (!imported) {
    return;
  }

  vscode.window.showInformationMessage(
    `Atlas drafted and imported "${skillId}" as a disabled skill. Review the source, then enable it from the Skills panel if it looks safe.`,
  );
}

async function registerImportedSkill(
  atlas: AtlasMindContext,
  filePath: string,
  scanResult: SkillScanResult,
  folderPath?: string,
): Promise<boolean> {
  let skillDef: SkillDefinition | undefined;
  try {
    const moduleUrl = `${pathToFileURL(filePath).href}?t=${Date.now()}`;
    const mod = await import(moduleUrl) as { skill?: unknown; default?: unknown };
    skillDef = (mod.skill ?? mod.default) as SkillDefinition | undefined;
  } catch (err) {
    vscode.window.showErrorMessage(
      `Failed to load "${path.basename(filePath)}": ${String(err)}`,
    );
    return false;
  }

  if (
    !skillDef ||
    typeof skillDef !== 'object' ||
    typeof skillDef.id !== 'string' ||
    typeof skillDef.execute !== 'function'
  ) {
    vscode.window.showErrorMessage(
      `"${path.basename(filePath)}" does not export a valid SkillDefinition. ` +
      `Ensure module.exports.skill (or module.exports.default) has id, name, description, parameters, and execute.`,
    );
    return false;
  }

  const normalizedFolderPath = normalizeSkillFolderPath(folderPath);
  const registered: SkillDefinition = {
    ...skillDef,
    source: filePath,
    builtIn: false,
    panelPath: normalizedFolderPath ? splitSkillFolderPath(normalizedFolderPath) : undefined,
  };
  atlas.skillsRegistry.register(registered);
  atlas.skillsRegistry.setScanResult({ ...scanResult, skillId: registered.id });
  atlas.skillsRegistry.disable(registered.id);
  if (normalizedFolderPath) {
    atlas.skillsRegistry.registerCustomFolder(normalizedFolderPath);
  }
  await atlas.extensionContext.globalState.update(
    DISABLED_SKILL_IDS_STORAGE_KEY,
    atlas.skillsRegistry.getDisabledIds(),
  );
  await persistCustomSkillState(atlas);
  atlas.skillsRefresh.fire();

  return true;
}

async function persistCustomSkillState(atlas: AtlasMindContext): Promise<void> {
  const customSkills = atlas.skillsRegistry.listSkills()
    .filter(isPersistedCustomSkill)
    .map(skill => ({
      source: skill.source!,
      folderPath: getCustomSkillFolderPath(skill),
      scanResult: atlas.skillsRegistry.getScanResult(skill.id),
    }));

  await atlas.extensionContext.globalState.update(CUSTOM_SKILLS_STORAGE_KEY, customSkills);
  await atlas.extensionContext.globalState.update(
    CUSTOM_SKILL_FOLDERS_STORAGE_KEY,
    atlas.skillsRegistry.listCustomFolders(),
  );
}

function isPersistedCustomSkill(skill: SkillDefinition): boolean {
  return !skill.builtIn && !isMcpSkill(skill) && typeof skill.source === 'string' && skill.source.length > 0;
}

function isMcpSkill(skill: Pick<SkillDefinition, 'id' | 'source'>): boolean {
  return skill.id.startsWith('mcp:') || skill.source?.startsWith('mcp://') === true;
}

async function findVsCodeMcpConfigSources(context: vscode.ExtensionContext): Promise<VsCodeMcpConfigSource[]> {
  const sources: VsCodeMcpConfigSource[] = [];
  const seen = new Set<string>();

  const profileMcpUri = getVsCodeUserMcpConfigUri(context);
  if (profileMcpUri && await fileExists(profileMcpUri)) {
    seen.add(profileMcpUri.toString());
    sources.push({ label: 'User profile mcp.json', uri: profileMcpUri });
  }

  for (const folder of vscode.workspace.workspaceFolders ?? []) {
    const workspaceMcpUri = vscode.Uri.joinPath(folder.uri, '.vscode', 'mcp.json');
    if (!await fileExists(workspaceMcpUri)) {
      continue;
    }
    const key = workspaceMcpUri.toString();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    sources.push({ label: `Workspace ${folder.name} .vscode/mcp.json`, uri: workspaceMcpUri });
  }

  return sources;
}

function getVsCodeUserMcpConfigUri(context: vscode.ExtensionContext): vscode.Uri | undefined {
  const globalStoragePath = context.globalStorageUri.fsPath;
  if (!globalStoragePath) {
    return undefined;
  }

  const userProfileDir = path.dirname(path.dirname(globalStoragePath));
  return vscode.Uri.file(path.join(userProfileDir, 'mcp.json'));
}

async function fileExists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

async function readVsCodeMcpConfigSource(source: VsCodeMcpConfigSource): Promise<{
  candidates: VsCodeMcpImportCandidate[];
  skips: VsCodeMcpImportSkip[];
}> {
  try {
    const bytes = await vscode.workspace.fs.readFile(source.uri);
    const parsed = JSON.parse(Buffer.from(bytes).toString('utf-8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) {
      return { candidates: [], skips: [{ source: source.label, reason: 'File does not contain a JSON object.' }] };
    }

    const servers = (parsed as Record<string, unknown>)['servers'];
    if (typeof servers !== 'object' || servers === null) {
      return { candidates: [], skips: [{ source: source.label, reason: 'No servers object was found.' }] };
    }

    const candidates: VsCodeMcpImportCandidate[] = [];
    const skips: VsCodeMcpImportSkip[] = [];
    for (const [serverName, rawConfig] of Object.entries(servers)) {
      const imported = parseVsCodeMcpServer(serverName, rawConfig);
      if ('reason' in imported) {
        skips.push({ source: source.label, serverName, reason: imported.reason });
        continue;
      }
      candidates.push({ source: source.label, config: imported.config });
    }

    return { candidates, skips };
  } catch (error) {
    return {
      candidates: [],
      skips: [{ source: source.label, reason: `Failed to read or parse file: ${error instanceof Error ? error.message : String(error)}` }],
    };
  }
}

function parseVsCodeMcpServer(
  serverName: string,
  rawConfig: unknown,
): { config: Omit<McpServerConfig, 'id'> } | { reason: string } {
  if (typeof rawConfig !== 'object' || rawConfig === null) {
    return { reason: 'Server entry is not a JSON object.' };
  }

  const config = rawConfig as Record<string, unknown>;
  const type = config['type'];
  const transport = type === undefined ? 'stdio' : type;
  if (transport !== 'stdio' && transport !== 'http') {
    return { reason: `Unsupported MCP transport "${String(type)}".` };
  }

  const unsupportedKeys = Object.keys(config).filter(key => !SUPPORTED_VSCODE_MCP_KEYS.has(key));
  if (unsupportedKeys.length > 0) {
    return { reason: `Unsupported VS Code-only fields: ${unsupportedKeys.join(', ')}.` };
  }

  if (transport === 'http') {
    const url = typeof config['url'] === 'string' ? config['url'].trim() : '';
    if (!url) {
      return { reason: 'HTTP server is missing a URL.' };
    }
    if (containsVsCodeVariable(url)) {
      return { reason: 'HTTP URL uses VS Code variables that AtlasMind cannot resolve.' };
    }
    try {
      const parsedUrl = new URL(url);
      if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
        return { reason: 'Only http:// and https:// URLs are supported.' };
      }
    } catch {
      return { reason: 'HTTP URL is invalid.' };
    }
    return { config: { name: serverName, transport: 'http', url, enabled: true } };
  }

  const command = typeof config['command'] === 'string' ? config['command'].trim() : '';
  if (!command) {
    return { reason: 'stdio server is missing a command.' };
  }
  if (containsVsCodeVariable(command)) {
    return { reason: 'Command uses VS Code variables that AtlasMind cannot resolve.' };
  }

  const args = config['args'];
  if (args !== undefined && (!Array.isArray(args) || args.some(arg => typeof arg !== 'string'))) {
    return { reason: 'Args must be an array of strings.' };
  }
  const normalizedArgs = (args as string[] | undefined)?.map(arg => arg.trim()).filter(Boolean) ?? [];
  if (normalizedArgs.some(arg => containsVsCodeVariable(arg))) {
    return { reason: 'Args use VS Code variables that AtlasMind cannot resolve.' };
  }

  const env = normalizeVsCodeEnv(config['env']);
  if ('reason' in env) {
    return env;
  }

  return {
    config: {
      name: serverName,
      transport: 'stdio',
      command,
      args: normalizedArgs,
      env: env.value,
      enabled: true,
    },
  };
}

function normalizeVsCodeEnv(rawEnv: unknown): { value?: Record<string, string> } | { reason: string } {
  if (rawEnv === undefined) {
    return { value: undefined };
  }
  if (typeof rawEnv !== 'object' || rawEnv === null || Array.isArray(rawEnv)) {
    return { reason: 'Env must be a JSON object with string values.' };
  }

  const normalized: Record<string, string> = {};
  for (const [key, value] of Object.entries(rawEnv)) {
    if (typeof value !== 'string') {
      return { reason: `Env var "${key}" must have a string value.` };
    }
    if (containsVsCodeVariable(value)) {
      return { reason: `Env var "${key}" uses VS Code variables that AtlasMind cannot resolve.` };
    }
    normalized[key] = value;
  }

  return { value: Object.keys(normalized).length > 0 ? normalized : undefined };
}

function containsVsCodeVariable(value: string): boolean {
  return /\$\{[^}]+\}/.test(value);
}

function buildVsCodeMcpImportFailureMessage(
  sources: VsCodeMcpConfigSource[],
  skips: VsCodeMcpImportSkip[],
): string {
  const sourceLabel = sources.length === 1 ? sources[0].label : `${sources.length} VS Code MCP config files`;
  const example = skips[0];
  if (!example) {
    return `AtlasMind found ${sourceLabel}, but none of the entries were compatible.`;
  }
  return `AtlasMind found ${sourceLabel}, but none of the entries were compatible. Example: ${example.serverName ? `${example.serverName} from ` : ''}${example.source} was skipped because ${example.reason}`;
}

function buildVsCodeMcpImportSummary(
  sources: VsCodeMcpConfigSource[],
  result: Awaited<ReturnType<AtlasMindContext['mcpServerRegistry']['importServers']>>,
  incompatibleCount: number,
): string {
  const parts = [`Scanned ${sources.length} VS Code MCP config file${sources.length === 1 ? '' : 's'}.`];

  if (result.added > 0) {
    parts.push(`Imported ${result.added} new server${result.added === 1 ? '' : 's'}.`);
  }
  if (result.updated > 0) {
    parts.push(`Enabled ${result.updated} existing AtlasMind server${result.updated === 1 ? '' : 's'} that matched the imported config.`);
  }
  if (result.skipped > 0) {
    parts.push(`Skipped ${result.skipped} duplicate server${result.skipped === 1 ? '' : 's'} already present in AtlasMind.`);
  }
  if (incompatibleCount > 0) {
    parts.push(`Skipped ${incompatibleCount} incompatible VS Code entry${incompatibleCount === 1 ? '' : 'ies'} that rely on unsupported fields or variables.`);
  }
  if (result.connected > 0) {
    parts.push(`${result.connected} imported server${result.connected === 1 ? '' : 's'} connected successfully.`);
  }
  if (result.failedConnections.length > 0) {
    parts.push(`${result.failedConnections.length} imported server${result.failedConnections.length === 1 ? '' : 's'} could not connect immediately.`);
  }

  if (parts.length === 1) {
    parts.push('No AtlasMind MCP servers changed.');
  }

  return parts.join(' ');
}

const SUPPORTED_VSCODE_MCP_KEYS = new Set(['type', 'command', 'args', 'env', 'url']);

function getCustomSkillFolderPath(skill: SkillDefinition): string | undefined {
  return normalizeSkillFolderPath(skill.panelPath);
}

async function resolveTargetSkillFolderPath(
  atlas: AtlasMindContext,
  workspaceFolder: vscode.WorkspaceFolder,
  initialFolderPath?: string,
): Promise<string | undefined | null> {
  if (initialFolderPath !== undefined) {
    return normalizeSkillFolderPath(initialFolderPath);
  }

  const choice = await vscode.window.showQuickPick([
    { label: '$(root-folder) Workspace root', description: '.atlasmind/skills', value: '' },
    ...atlas.skillsRegistry.listCustomFolders().map(folderPath => ({
      label: `$(folder) ${folderPath}`,
      description: 'Custom skill folder',
      value: folderPath,
    })),
    { label: '$(new-folder) Create folder…', description: 'Add a new custom skill folder first', value: '__create__' },
  ], {
    title: 'Choose a Skills panel folder',
    placeHolder: 'Select where this custom skill should appear in the Skills panel.',
    ignoreFocusOut: true,
  });
  if (!choice) {
    return null;
  }
  if (choice.value === '__create__') {
    const createdFolderPath = await promptForSkillFolderPath();
    if (createdFolderPath === null) {
      return null;
    }

    const dir = vscode.Uri.joinPath(workspaceFolder.uri, '.atlasmind', 'skills', ...splitSkillFolderPath(createdFolderPath));
    await vscode.workspace.fs.createDirectory(dir);
    atlas.skillsRegistry.registerCustomFolder(createdFolderPath);
    await persistCustomSkillState(atlas);
    atlas.skillsRefresh.fire();
    return createdFolderPath;
  }

  return normalizeSkillFolderPath(choice.value);
}

async function promptForSkillFolderPath(parentFolderPath?: string): Promise<string | null> {
  const folderPath = await vscode.window.showInputBox({
    title: 'Create Custom Skill Folder',
    prompt: parentFolderPath
      ? `Enter the new folder name under "${parentFolderPath}".`
      : 'Enter a folder name or nested path for custom skills.',
    placeHolder: parentFolderPath ? 'utilities' : 'team/tools',
    ignoreFocusOut: true,
    validateInput(value) {
      const normalized = normalizeSkillFolderPath(value);
      if (!normalized) {
        return 'Enter at least one folder name.';
      }

      const invalidSegment = splitSkillFolderPath(normalized).find(segment =>
        segment === '.' || segment === '..' || /[<>:"|?*]/.test(segment),
      );
      return invalidSegment
        ? 'Folder names cannot contain path traversal segments or Windows-reserved characters.'
        : null;
    },
  });

  if (!folderPath) {
    return null;
  }

  const childPath = normalizeSkillFolderPath(folderPath);
  if (!childPath) {
    return null;
  }

  return parentFolderPath ? `${parentFolderPath}/${childPath}` : childPath;
}

function splitSkillFolderPath(folderPath: string | undefined): string[] {
  if (!folderPath) {
    return [];
  }

  return folderPath
    .split('/')
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0);
}

function normalizeSkillFolderPath(folderPath: string | string[] | undefined): string | undefined {
  if (!folderPath) {
    return undefined;
  }

  const segments = Array.isArray(folderPath)
    ? folderPath
    : folderPath.split(/[\\/]+/);
  const normalized = segments
    .map(segment => segment.trim())
    .filter(segment => segment.length > 0);

  return normalized.length > 0 ? normalized.join('/') : undefined;
}

function inferSkillFolderPathFromSource(
  workspaceFolder: vscode.WorkspaceFolder,
  filePath: string,
): string | undefined {
  const skillsRoot = path.join(workspaceFolder.uri.fsPath, '.atlasmind', 'skills');
  const relativeDir = path.relative(skillsRoot, path.dirname(filePath));
  if (!relativeDir || relativeDir === '.') {
    return undefined;
  }
  if (relativeDir.startsWith('..') || path.isAbsolute(relativeDir)) {
    return undefined;
  }
  return normalizeSkillFolderPath(relativeDir);
}

function buildSkillTemplate(id: string): string {
  const name = id.replace(/-([a-z])/g, (_, c: string) => (c as string).toUpperCase());
  return `// AtlasMind custom skill: ${id}
// Export module.exports.skill as a SkillDefinition object.
'use strict';

exports.skill = {
  id: '${id}',
  name: '${name}',
  description: 'Describe what this skill does.',
  parameters: {
    type: 'object',
    required: ['input'],
    properties: {
      input: {
        type: 'string',
        description: 'The primary input for the skill.',
      },
    },
  },
  async execute(params, context) {
    const input = String(params['input'] ?? '');
    // Replace this stub with your skill logic.
    // Use context.readFile(), context.writeFile(), context.findFiles() for workspace access.
    return \`Result for: \${input}\`;
  },
};
`;
}

function toBudgetMode(value: string | undefined): 'cheap' | 'balanced' | 'expensive' | 'auto' {
  switch (value) {
    case 'cheap':
    case 'balanced':
    case 'expensive':
    case 'auto':
      return value;
    default:
      return 'balanced';
  }
}

function toSpeedMode(value: string | undefined): 'fast' | 'balanced' | 'considered' | 'auto' {
  switch (value) {
    case 'fast':
    case 'balanced':
    case 'considered':
    case 'auto':
      return value;
    default:
      return 'balanced';
  }
}

function resolveProviderIdForModel(
  modelId: string,
  router: Pick<AtlasMindContext['modelRouter'], 'getModelInfo'>,
  fallback: string,
): string {
  const metadataProvider = router.getModelInfo(modelId)?.provider;
  if (metadataProvider) {
    return metadataProvider;
  }

  const prefix = modelId.split('/')[0]?.trim();
  return prefix && prefix.length > 0 ? prefix : fallback;
}
