# Developer Roadmap
This file is the developer-facing backlog AtlasMind should absorb into SSOT and consult when deciding what to tackle next.
> Priority order matters: items nearer the top receive more weight, but AtlasMind should still weigh criticality, security, architecture, delivery risk, and fresh execution evidence before choosing the next task.
## Prioritized Backlog
<!-- atlasmind:roadmap-items:start -->
- [x] We need a Project Dashboard way of reviewing the status, design plan, roadmap items, any other associated relevant data of public release versions, such as tierd value releases. Perhaps include in this page a way to generate a roadmap Gate for each version listed. A visualiser of each version, its progress to a version mvp, any other links, statistics and observed data with AI suggestions. #mvp <!-- rm:we-need-a-project-dashboard -->
- [x] On all the roadmap pages have a button to toggle visiblity of completed items (so the canvas would also show them - but colour coded accordingly. #mvp <!-- rm:on-all-the-roadmap-pages-hav -->
- [x] AM dashboard visual identity has the boxes, bubbles etc of a very similar colour to the background sometimes making it difficult to read the various parse. Perhaps run a visual accessibiliy on all the dashboards. #mvp #critical <!-- rm:am-dashboard-visual-identity -->
- [x] Roadmap nodes should have a row of dots in them to represent the various Gates that item is included in. Each gate is auto assigned a colour, but it would also mean keeping the gate selector buttons on the dash screen of the canvas pages. #mvp <!-- rm:roadmap-nodes-should-have-a -->
- [x] Roadmap Gates should have a function where there is an AM scan of the roadmap items against the Gate name and items are listed as potential candidates for inclusion. #mvp <!-- rm:roadmap-gates-should-have-a -->
- [x] Roadmap canvas for the delivered page needs the same node management controls as the other canvas pages. #mvp <!-- rm:roadmap-canvas-for-the-deliv -->
- [x] Roadmap AutoTree doesn't bring nodes together enough and keeps many spread out off screen. #mvp <!-- rm:roadmap-autotree-doesn-t-bri -->
- [ ] Team management surface to manage workload, estimated work times, rotas, and integrate with common rota management applications. <!-- rm:team-management-surface-to-m -->
- [x] expand baseline comparrison features. #mvp <!-- rm:expand-baseline-comparrison -->
- [x] When onboarding a new project an early stage user prompt should be given to write in their own words the outline, outcome or ambition of the project. This can then be parsed by AM to the Ideation board, and then to a roadmap filling out all the associated files as well. #mvp <!-- rm:when-onboarding-a-new-projec -->
- [x] The ui Studio should be able to tell where ui elements can be added and have them selectable so new or existing UI elements can be edited. #mvp <!-- rm:the-ui-studio-should-be-able -->
- [x] The UI Studio should be able to read the repo and allow the user to select any of the discovered UI surfaces and work on them directly with a rendered output to work with. #mvp <!-- rm:the-ui-studio-should-be-able-2 -->
- [ ] **Game Dev (Phase 1 delivered; Phase 2 through C2.7 game debt signals):** Unity, Unreal, Godot, Web-based — specified in [project-composition.md](project-composition.md); phased plan in [`project_memory/roadmap/game-engine-integration.md`](../project_memory/roadmap/game-engine-integration.md). #mvp <!-- rm:game-dev-unity-unreal-godot -->
- [ ] **AI/Automation:** AI SaaS, RAG, Agentic, Local Model, Orchestrator <!-- rm:ai-automation-ai-saas-rag-ag -->
- [ ] **DevOps:** Docker, Kubernetes, Serverless, Terraform <!-- rm:devops-docker-kubernetes-ser -->
- [ ] **Testing:** Full, Playwright, API <!-- rm:testing-full-playwright-api -->
- [ ] **Business Models:** Marketplace, Subscription, Booking, CRM <!-- rm:business-models-marketplace -->
- [ ] **Multi-file diff review gate + inline edit:** A review surface showing all proposed edits with per-hunk accept/reject *before* anything touches disk, plus an "AI edit at cursor" / inline-diff command. Complements the existing checkpoint/rollback safety net (the after-the-fact gate). <!-- rm:multi-file-diff-review-gate -->
- [ ] **Team layer — shared config + per-developer cost attribution:** Team-level (vs personal) settings, shared agents/skills/routines, "who spent what" attribution, and a pooled team budget cap. Strengthens the currently thinner small-teams story. <!-- rm:team-layer-shared-config-per -->
- [ ] Inline / ghost-text completion in the editor (or at minimum an "AI edit at cursor" inline-diff command) — the most obvious gap vs Copilot/Cursor. <!-- rm:inline-ghost-text-completion -->
- [x] Scheduled / background autonomous agents — cron-style and background runs that report back (e.g. nightly dependency-update + test routine), building on existing `/ship` routines. #mvp <!-- rm:scheduled-background-autonom -->
- [ ] Monorepo / multi-root workspace awareness: per-package SSOT scoping and routing. Specified in [project-composition.md](project-composition.md) — AtlasMind is single-root by construction today (123 of 130 `workspaceFolders` reads take `[0]`), and Phase 1 of the [game engine… #mvp <!-- rm:monorepo-multi-root-workspac -->
- [ ] Project templates / scaffolds beyond `/bootstrap`: pick a stack, get a working starter with tests and CI wired in (complements the Prefab Architecture Packs above). #mvp <!-- rm:project-templates-scaffolds -->
- [x] **Reasoning-budget as a first-class routing axis** — extend budget + speed routing with a third "how hard to think" axis for extended-thinking / test-time-compute models. Natural home: TaskProfiler. Builds on the existing cache-aware, capability-sourced routing work. #mvp <!-- rm:reasoning-budget-as-a-first -->
- [ ] **LLM observability (OpenTelemetry GenAI semantic conventions)** — emit standardized traces/spans for agent runs, token usage, and tool calls so dashboards plug into the ecosystem instead of a bespoke format. #mvp <!-- rm:llm-observability-openteleme -->
- [ ] **Agent-to-agent interoperability (A2A and successors)** — the layer above MCP: AtlasMind agents collaborating with external agents across tools/vendors. Keep the agent definition + messaging boundary protocol-clean. #mvp <!-- rm:agent-to-agent-interoperabil -->
- [ ] **GraphRAG / code knowledge graph** — a graph over symbols, call edges, and SSOT decisions alongside the planned vector index, enabling "what breaks if I change X" reasoning. Design the index layer so a graph can sit beside embeddings later. #mvp <!-- rm:graphrag-code-knowledge-grap -->
- [ ] Shared, syncable team config: agents, skills, routines, and personality shared via the repo, plus a team settings layer separate from personal settings. <!-- rm:shared-syncable-team-config -->
- [ ] Per-developer cost attribution and pooled team budget (see Top 3). <!-- rm:per-developer-cost-attributi -->
- [ ] Community/team marketplace for agents & skills: import/export and sharing; drives adoption network effects. <!-- rm:community-team-marketplace-f -->
- [ ] Decision/changelog provenance: link SSOT decisions to commits/PRs so the project brain is auditable across teammates. <!-- rm:decision-changelog-provenanc -->
- [ ] "Explain this codebase / this file" onboarding mode: guided tours generated from SSOT for unfamiliar code. <!-- rm:explain-this-codebase-this-f -->
- [x] Safe-by-default sandbox / dry-run mode: one-toggle "show me what would happen, nothing executes." <!-- rm:safe-by-default-sandbox-dry -->
- [ ] Guardrail nudges & learning callouts: plain-language "here's why" so novices learn rather than just accept. <!-- rm:guardrail-nudges-learning-ca -->
- [ ] **Prompt-injection & tool-poisoning defense** — highest-priority frontier item given AtlasMind combines untrusted inputs (web-fetch, MCP servers, file content, model output) with autonomous tool use. Patterns: dual-LLM/quarantine so untrusted content never reaches the privileged planner directly,… #mvp <!-- rm:prompt-injection-tool-poison -->
- [ ] **Sandboxed execution for autonomous runs** — microVM/container/WASM isolation for terminal-write and code-run so approvals can safely loosen as autonomy grows. Pairs with git-worktree-per-agent isolation for parallel fan-out. #mvp <!-- rm:sandboxed-execution-for-auto -->
- [ ] **Open Knowledge Format (OKF) interoperability** — Google Cloud's vendor-neutral markdown standard for curated agent knowledge (v0.1, 2026-06-16) is structurally what AtlasMind's SSOT already is. Rather than reformatting our own files to a two-day-old spec, add OKF **import/export** — including a… <!-- rm:open-knowledge-format-okf-in -->
- [ ] **Self-improving project model** — evolve curated-text SSOT toward a learned model of project conventions updated from accepted/rejected diffs. Capture the accept/reject training signal now (via checkpoint/run history) even before it is used. <!-- rm:self-improving-project-model -->
- [ ] **Computer-use / browser-use agents** — for E2E testing, scraping, and UI verification; slots next to the Vision panel. <!-- rm:computer-use-browser-use-age -->
- [ ] **On-device frontier-class models** — a fully private, zero-cloud agentic coding mode as local models climb. Keep the local path first-class, not a fallback (BYO + local-sync architecture already positions for this). #mvp <!-- rm:on-device-frontier-class-mod -->
- [ ] **Regulatory & AI-governance surface** — EU AI Act transparency, data residency, model provenance/cards, auditable autonomous-action logs. Generalize the planned GDPR toggle into a reusable "compliance profile" abstraction. #mvp <!-- rm:regulatory-ai-governance-sur -->
- [ ] **Multimodal-native dev loops** — video/screen-recording understanding for bug repro and audio-first pairing, building on Voice + Vision. #mvp <!-- rm:multimodal-native-dev-loops -->
- [ ] **AI supply-chain integrity** — signed/attested artifacts (SLSA-style provenance) for the future agent/skill marketplace, which is otherwise a malware vector. Ties to the marketplace backlog item. <!-- rm:ai-supply-chain-integrity-si -->
- [x] The guided GitHub workflow delivers PR drafting and creation, review feedback, and CI intelligence. Separate release-script work remains in the guided workflow plan. <!-- rm:pr-native-github-automation -->
- [ ] **Parallel "command center" UX (net-new framing).** A multi-lane view of N concurrent runs/worktrees with per-lane status and diff/approve, making parallel fan-out legible — complements the single-run Mission Control / Project Run Center. <!-- rm:parallel-command-center-ux-n -->
- [x] **Async / ambient background agents** — "works while you're away," triggered by repo events (new issue, failing CI, dependency CVE) rather than chat. Architectural ask: an event bus agents subscribe to. Seeded by the remote-control server and scheduled-agents backlog item. #mvp <!-- rm:async-ambient-background-age -->
- [x] Either have a built in gnatt progress, milestone, critical path, roadmap tracker or feed it into an automatrically created Github project tracker. #mvp <!-- rm:either-have-a-built-in-gnatt -->
- [x] We need a Bug Tracking system for the PM dash. #mvp <!-- rm:we-need-a-bug-tracking-syste -->
- [x] **Utilities:** Auth, Payments, Email, Analytics, i18n, Accessibility #mvp #critical <!-- rm:utilities-auth-payments-emai -->
- [x] The codebase index searches repository source and supports a local embedding model. It is included in v0.516.7. #mvp #critical <!-- rm:semantic-codebase-index-code -->
- [x] Eval / regression harness for agents: pin "golden" tasks and detect when an agent definition or model swap regresses quality (mitigates the risk of the auto-update cadence). <!-- rm:eval-regression-harness-for -->
- [x] Context window / token budget visualizer: show what's in context and let users prune it. #mvp <!-- rm:context-window-token-budget -->
- [x] SAST / dependency-CVE integration wired into the Security and Dependency Manager agents via an advisory feed. #mvp <!-- rm:sast-dependency-cve-integrat -->
- [x] Add an approval flow system for changes, ideas -> roadmaps, documentation, legal and commercial changes. #mvp <!-- rm:add-an-approval-flow-system -->
- [x] **Promote worktree isolation toward near-term.** AtlasMind already runs parallel subtask batches (`taskScheduler.ts`, `Promise.all`, cap 5) but on a **single shared working tree** — a latent write-race that is a correctness bug under the safety-first rule. Worktree-per-batch isolation… #mvp <!-- rm:promote-worktree-isolation-t -->
- [x] Create more smart content in commits so workflows and analytics can be mapped to them. #mvp <!-- rm:create-more-smart-content-in -->
- [x] Extend the test surface to have a test management interface for testing teams. Create test cases, have discreet context for tests assets that are name associated to testers #mvp <!-- rm:extend-the-test-surface-to-h -->
- [x] Add a built-in or utilise Git-Hub projects Kanban board. #mvp <!-- rm:add-a-built-in-or-utilise-gi -->
- [x] Add an AM logo to the generic Source Control side panel next to the icon "Create Pull Request" to have AM generate a commit message. <!-- rm:add-an-am-logo-to-the-generi -->
- [x] Sometimes when deleting all sessions in AM chat window, the chat history of an old session stays on the screen and doesn't refresh to a blank chat. #mvp #critical <!-- rm:sometimes-when-deleting-all -->
- [x] Explore a github pages hosted (within the host repo) web portal for AM Project Manager. #mvp <!-- rm:explore-a-github-pages-hoste -->
- [x] The Lens surfaces are not all accessible as they need a file selected. #mvp <!-- rm:the-lens-surfaces-are-not-al -->
- [x] On the roadmap and ideation canvases allow for a drag box to select a number of nodes to allow them all to be moved together. #mvp <!-- rm:on-the-roadmap-and-ideation -->
- [x] I think CTRL-MouseScroll on the project dashboard should zoom in/out in the same way that chromium browsers work. <!-- rm:i-think-ctrl-mousescroll-on -->
- [x] The number of agents being used (and not used) should impact the project score. The dash, should, however, identify when models and providers are having issues. #mvp <!-- rm:the-number-of-agents-being-u -->
- [x] **Offer a capability you are clearly reaching for.** When run history shows repeated use of a tool a catalogued MCP server covers — `gh` on a GitHub-heavy project, say — offer that server once. The offer is evidence-triggered, never speculative, and must **not** be framed as a cost saving: a GitHub MCP publishes ~30 tools into the same tool-context budget that already overflowed in an observed run ("Exceeded skills context budget… 25 additional skills were not included"), so it plausibly costs context rather than saving it. State what it adds and what it consumes. A refusal is remembered per server per project and never re-raised. Installs stay seeded-disabled, as `ardInstaller` already does — an offer is not trust, and installing an MCP runs third-party code (see AI supply-chain integrity). Optional second rung, off by default: when nothing in the local catalogue fits, query the enabled ARD finders. That stays a separate switch from having finders at all, sends the **category** (`"github"`) and never the goal, the repo name or anything derived from the code, and caches a miss under the same don’t-nag rule as a refusal. #mvp <!-- rm:offer-a-capability-you-are-c -->
- [x] When searching on teh canvas have the search result conclude with zooming in to fit all the active search results onto the one page where possible. #mvp <!-- rm:when-searching-on-teh-canvas -->
- [x] When auto aligning nodes on the various canvas spaces, disconnected nodes need not be so far away from the connected ones. Currently they are placed so far away it would be easy for a user to not even know they are there. #mvp <!-- rm:when-auto-aligning-nodes-on -->
- [x] On the ideation and roadmap canvases have a slight highlight on the edge of the canvas if there are nodes off screen in that direction. #mvp <!-- rm:on-the-ideation-and-roadmap -->
- [x] The Road to MVP panel on the dash lists all teh mvp roadmap items, but they're a little too closely huddled making them a little hard to read. Give them a little more breathing room. Maybe even try giving them a little more width and double their padding? #mvp <!-- rm:the-road-to-mvp-panel-on-the -->
- [x] The Overview button on the Project Dashboard navigation is not quite aligned horizontally properly as the other buttons are. Also some buttons at certain window widths overlap the edge of their wrapper box. #mvp <!-- rm:the-overview-button-on-the-p -->
- [x] When clicking on the Roadmap button on the Project Dashboard, there should be an immediate and direct way to visibly see a way to add an item to the roadmap #mvp <!-- rm:when-clicking-on-the-roadmap -->
- [x] The ACP connection to subscribed providers has stopped working. #mvp #critical <!-- rm:the-acp-connection-to-subscr -->
- [x] **The guided GitHub workflow** — one canonical, deterministic, eight-stage workflow (issue intake → branch → develop → PR → CI → release → maintenance → automation), surfaced as a teaching-and-instrumentation page on the Project Dashboard and adapting to the project's enabled testing protocols.… #mvp <!-- rm:the-guided-github-workflow-o -->
- [x] When you click Add Item in the Roadmap dassh, the focus should be taken down to the new entry form #mvp <!-- rm:when-you-click-add-item-in-t -->
- [x] The Roadmap Editable Queue panel could be larger, as it only shows a couple of entries at a time. Also, when clicking and dragging, the list should change to a title only list so it becomes easier to slide the entries in the order you want. <!-- rm:the-roadmap-editable-queue-p -->
- [x] The roadmap editable queue should be searchable. <!-- rm:the-roadmap-editable-queue-s -->
- [x] When adding an item to the roadmap, the editable queue entry form should also allow the selecting of a gate, tag, and a assigned user. Also the text box could be 400% bigger. <!-- rm:when-adding-an-item-to-the-r -->
- [x] In the Project Manager Dash, the chips at the top of teh screen showing the delivery stages and their version number. If clicked on they should invite teh user to make the current branch. If the current branch is one of these then it should be highlighted with a coloured outline. <!-- rm:in-the-project-manager-dash -->
- [x] Allow the roadmap canvas to highlight nodes based on gates and users. <!-- rm:allow-the-roadmap-canvas-to -->
- [x] If you double click on a roadmap canvas node then you zoom into it. #mvp <!-- rm:if-you-double-click-on-a-roa -->
- [x] The search functionality on the roadmap flowcharts should identify the roadmap nodes, but keep the other nodes greyted out so the user can still see dependancies. If they click on a node the same functionality as currently exists takes over. <!-- rm:the-search-functionality-on -->
- [x] The delivered Roadmap flow chart should have the exact same functgionality as the dependancy canvas. <!-- rm:the-delivered-roadmap-flow-c -->
- [x] Pay down: Property-Based is enabled with no evidence it runs <!-- rm:pay-down-property-based-is-e -->
- [x] Pay down: performance is enabled with no evidence it runs <!-- rm:pay-down-performance-is-enab -->
- [x] Pay down: mutation Testing is enabled with no evidence it runs <!-- rm:pay-down-mutation-testing-is -->
- [x] Pay down: Model-Based (MBT) is enabled with no evidence it runs <!-- rm:pay-down-model-based-mbt-is -->
- [x] Pay down: End-to-End is enabled with no evidence it runs <!-- rm:pay-down-end-to-end-is-enabl -->
- [x] Pay down: contract is enabled with no evidence it runs <!-- rm:pay-down-contract-is-enabled -->
- [x] Pay down: BDD is enabled with no evidence it runs <!-- rm:pay-down-bdd-is-enabled-with -->
- [x] Pay down: ATDD is enabled with no evidence it runs <!-- rm:pay-down-atdd-is-enabled-wit -->
- [x] Document all GDPR-related controls and override policies in user-facing and developer documentation. <!-- rm:document-all-gdpr-related-co -->
- [x] **E‑Commerce:** Shopify, WooCommerce, BigCommerce, Magento 2, Wix <!-- rm:e-commerce-shopify-woocommer -->
- [x] **SaaS/Web Apps:** Next.js, Remix, Laravel, Django, Static, Blog/CMS <!-- rm:saas-web-apps-next-js-remix -->
- [x] **Frontend:** Next.js, SvelteKit, Nuxt, React, Vue <!-- rm:frontend-next-js-sveltekit-n -->
- [x] **Mobile:** React Native, Expo, Flutter <!-- rm:mobile-react-native-expo-flu -->
- [x] AtlasMind Lens ships code navigation, execution journeys, impact and test maps, contract wiring, data trust, state and configuration reviews, and branch change stories. Commands are present in v0.516.7. <!-- rm:atlasmind-lens -->
- [x] Project-scoped cost history with selectable storage and support for re-pricing was delivered in v0.421.0–v0.426.0. <!-- rm:now-1-cost-history -->
- [x] Cost attribution to individual roadmap items was delivered in v0.422.0. <!-- rm:now-2-roadmap-spend -->
<!-- atlasmind:roadmap-items:end -->
## Prioritisation Notes
1. Critical, security, reliability, or production-blocking work.
2. Architectural integrity and changes that unlock safer future work.
3. User-facing outcomes and the manual order of this backlog.
4. Delivery hygiene such as tests, CI, release notes, and docs.


### Release gates
<!-- atlasmind:roadmap-gates:start -->
- `#mvp` — MVP
- `#critical` — Critical
<!-- atlasmind:roadmap-gates:end -->

<!-- atlasmind-import
entry-path: roadmap/improvement-plan.md
generator-version: 2
generated-at: 2026-07-31T03:25:06.200Z
source-paths: README.md | package.json
source-fingerprint: e4812cac
body-fingerprint: ffbb3f5c
-->
