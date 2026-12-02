# Agents & Skills

Full-history secret scanning uses exact finding exceptions after review, separately from tool
approvals and runtime redaction. The 2026-11-03 exceptions cover historical synthetic/public data;
they grant no agent permission and leave future credentials detectable. See
[Security](../wiki/Security.md) and `.gitleaksignore` for the evidence and original fingerprints.

Requests to tidy a roadmap/backlog or reconcile a document select workspace reading and editing
skills. The exploration nudge asks for the requested edit rather than a proposed fix; if no edit is
recorded after bounded recovery, chat and project results say so explicitly. These are selection
and completion checks: the agent's eligibility pool, turn restrictions, TDD policy, dry-run behavior
and approval gates still govern every call. A file read establishing that no changes are needed
may finish as a no-op.

ACP agent selection requires the configured id to match exactly; removing an agent cannot send
its pinned tasks to the first remaining subscription. Failed probes are excluded per agent,
while a successful session-open probe still requires a real reply check to establish usability.
Local CLI runtime pins and sign-in checks are described in
[Model Routing](model-routing.md#acp-runtime-and-sign-in-checks).

Delegated ACP execution is only offered by an agent with a verified asking mode
(`ACP_ASKING_MODES` in `src/providers/acpPermission.ts`). Every session is put into that mode
before any prompt, so the agent's edits and commands arrive as `session/request_permission` and
reach AtlasMind's approval policy; a session that cannot be confirmed in it is refused, and a turn
is cancelled if the agent changes mode. Verified on 2026-10-27: claude-agent-acp 0.63.0 (`default`)
and codex-acp 1.1.7 (`read-only`) each asked before a write, and Codex before a command, in both
the approve and refuse directions.

A turn routed to an ACP model with delegated execution is **handed over whole** rather than sent as a
completion (`runDelegatedRound` in the Orchestrator, `src/core/acpDelegation.ts`). The agent works with
its own tools in the subtask's worktree when it has one; the send still goes through
`completeWithRetry` → `dispatchGuardedCompletion`, whose new `dispatch` input lets the delegated call
send only what the egress guard cleared. AtlasMind reads the working tree with `git status --porcelain`
and `git hash-object` before and after (constant commands, paths on stdin), checkpoints the files each
approved edit names *before* the approval is sent (`AcpTurnObserver.beforeApprove` →
`writeCheckpointHook` with `acp-delegated-edit`), and refuses an edit that names no file or a file
outside the turn's folder. The result carries a `DelegatedExecutionRecord` on its artifacts: changed
files from git (or `unverified` with the reason), changes the agent did not report, changes with no
rollback point, the checkpoint id and the agent's last plan. Delegated turns in one working tree are
serialised, and a subtask an agent has acted on is never retried automatically.

**Ask / Accept edits / Auto / Bypass** are session approval levels, selected from Workflow, chat, the
status bar or **AtlasMind: Set Approval Mode**, and declared once as `SESSION_APPROVAL_LEVELS` in
`approvalModes.ts`. They are a ladder, and a property test holds it: each level lets through
everything the one before it does. Ask uses the configured policy. Accept edits adds
`ACCEPT_EDITS_CATEGORIES` (`read`, `git-read`, `workspace-write`, `terminal-read`), except deletions
(`file-delete`, `memory-delete`, `git-worktree`) and any workspace write whose tool is not named.
Auto adds a separate tool-free reviewer for commits, package scripts and formatter runs. Bypass
retains the grant previously called Autopilot. `sessionModeWaives` is the one decision, called from
`ToolApprovalManager.shouldBypass` after the ceiling check. What no level waives is declared as
`OUT_OF_SCOPE_RULES`: workspace containment, the ceiling, fresh approvals after untrusted content,
switched-off capabilities and explicit-only actions. Uncertain reviews ask and model usage is
recorded. Ask revokes grants, and a session starts at `approvals.startupMode` (user value only, Ask in
an untrusted workspace). Workflow rules are in [the canonical specification](guided-github-workflow.md#session-approval-modes).

## Agents

### What is an Agent?

An agent is a specialised AI persona with a defined role, behaviour rules, model preferences, and skill set. The orchestrator selects the best agent for each task and builds a tailored context bundle.

### Agent Definition

```typescript
interface AgentDefinition {
  id: string;                     // Unique identifier
  name: string;                   // Display name
  role: string;                   // Short role description
  description: string;            // Detailed description
  systemPrompt: string;           // System prompt injected into every request
  allowedModels?: string[];       // Model whitelist (empty = any)
  costLimitUsd?: number;          // Per-request cost cap
  skills: string[];               // Eligibility IDs; interpreted by skillPolicy
  skillPolicy?: 'task-scoped' | 'allowlist' | 'all';
  primaryRoutingNeeds?: string[]; // Routing need IDs this agent is the primary handler for (dominant selection signal)
  builtIn?: boolean;              // True for agents shipped with the extension (not deletable via UI)
  lastAutoUpdated?: string;       // ISO 8601 timestamp of the last successful auto-update
  autoUpdateExcluded?: boolean;   // When true, this agent is excluded from the global auto-update cadence
  skillsAutoManaged?: boolean;    // When true, skill assignments are managed automatically
  completionCriteria?: {
    rubric?: string[];             // Observable agent-specific definition-of-done rows
    incompletePatterns?: string[]; // Bounded regex signals that trigger one completion retry
  };
}
```

### Built-in Agents

AtlasMind now ships a small developer-focused built-in set for freeform routing:

| id | Name | Focus |
|---|---|---|
| `default` | Default Assistant | Catch-all fallback for general development tasks |
| `workspace-debugger` | Workspace Debugger | Repo-local bugs, regressions, root-cause analysis |
| `frontend-engineer` | Frontend Engineer | UI, layout, webview, and interaction work |
| `backend-engineer` | Backend Engineer | APIs, orchestration logic, data flow, and integrations |
| `code-reviewer` | Code Reviewer | Review, verification, regression risk, and test gaps |
| `security-reviewer` | Security Reviewer | Security gaps, runtime boundaries, auth, secret handling, and test-backed security coverage |
| `ethics-oversight` | Ethics Oversight | User harm, fairness and bias, consent, dark patterns, transparency, accessibility as an ethical duty. Read-only, advisory — never an ethics approval |
| `legal-oversight` | Legal Oversight | Dependency and third-party licence compatibility, IP, GDPR/CCPA, liability, terms of service, regulated data. Read-only, advisory — not a lawyer and not legal advice |
| `commercial-oversight` | Commercial Oversight | Monetisation and business viability, vendor cost and lock-in, contractual and customer obligations, competitor positioning, go-to-market impact. Read-only, advisory |
| `competitive-analyst` | Competitive Analyst | Who else solves this, how they are positioned and priced, what they shipped recently, and which capabilities this project lacks. Read-only, cited, advisory |
| `customer-researcher` | Customer Researcher | What people publicly ask for and complain about in products of this shape. Quotes sources, names no individuals. Read-only, cited, advisory |
| `technology-analyst` | Technology Analyst | Deprecations, end-of-life dates and breaking changes in the platforms and dependencies this project stands on. Read-only, cited, advisory |
| `market-analyst` | Market Analyst | Category size and direction, segments, adjacent categories. Every figure cited with its date; an unavailable figure is reported as unavailable. Read-only, advisory |
| `funding-analyst` | Funding Analyst | Grants, accelerators, sponsorship and open-source funding schemes, with eligibility and deadlines cited from the programme's own page. Read-only, advisory |
| `regulatory-analyst` | Regulatory Analyst | Obligations that apply to a product of this shape, by jurisdiction, with the dates they take effect. Not legal advice. Read-only, cited, advisory |
| `github-operator` | GitHub Operator | Evidence-backed pull requests, issues, CI diagnosis, branch/commit operations, and project-policy-aware releases |
| `ci-analyst` | CI Analyst | Explains a *classified* pipeline failure from its evidence lines and proposes the smallest fix. Never re-classifies (the rule table decided), never re-runs a job, never edits a pipeline definition |
| `release-manager` | Release Manager | Confirms the derived version matches the compatibility impact and that release notes stay the changelog verbatim. Never pushes, tags, or publishes |
| `refactorer` | Refactorer | Records deferred work with a file and line as evidence, severity from the declared rule rather than an impression. Records first, proposes second — never applies unrequested |
| `test-developer` | Test Developer | Unit, integration, E2E, and regression tests; coverage analysis; test-first delivery |
| `docs-writer` | Documentation Writer | README, API docs, JSDoc/TSDoc, wiki pages, guides, changelogs, and inline documentation |
| `performance-analyst` | Performance Analyst | CPU hot paths, memory leaks, slow queries, latency, throughput, and optimization |
| `devops-engineer` | DevOps Engineer | CI/CD pipelines, Dockerfiles, Compose, Kubernetes, Terraform/Bicep, and deployment configs |
| `dependency-manager` | Dependency Manager | npm/pip/cargo/yarn updates, vulnerability fixes, peer conflicts, and lockfile hygiene |
| `seo-specialist` | SEO Specialist | Evidence-backed technical SEO, structured data, content/AI discoverability, performance, and marketplace/repository/package listings |
| `ux-consultant` | UX Consultant | Accessible UX critique and implementation using the project's own design stack, content-driven responsive behavior, and complete interaction states; does not create graphic assets |
| `memory-agent` | Memory Agent | Background only — maintains session `context.md` and refreshes SSOT snippets. Not invoked via the orchestrator task loop; configure `allowedModels` to pin to a local LLM. |

CI evidence keeps the same separation of duties regardless of where it executes. The `ci-analyst` may
explain a recorded failure but cannot edit or re-run a workflow. Direct local scripts and the isolated
trusted-runner workflow execute the declared repository gates; they do not grant an agent new skills or
bypass ordinary terminal approval. AtlasMind's own trusted workflow accepts only an owner `develop` push
or exact-ref manual dispatch, while the provider-hosted operating-system matrix remains the release gate.
One local Linux pass is never reported as Windows/macOS evidence.

When no more specialised built-in or registered agent wins the ranking pass, the orchestrator falls back to:

| Field | Value |
|---|---|
| id | `default` |
| name | `Default Assistant` |
| role | `general assistant` |
| systemPrompt | Action-oriented AtlasMind prompt that treats repo bug reports and fix requests as workspace tasks, prefers repository investigation over support-style triage, and still preserves safe behavior |
| skills / policy | `[]` / `task-scoped` (enabled built-ins are eligible; at most 12 relevant tools are selected per turn) |

The built-in default agent is intentionally execution-capable. In freeform chat, when no more specialized agent is a better fit, AtlasMind should still inspect the current workspace and work the problem instead of replying as if it were only filing feedback for a future product update. AtlasMind adds an extra workspace-investigation hint when a freeform prompt looks like a concrete bug report or behavior regression, and an execution-bias hint for explicit fix, verification, troubleshooting, and reproduction requests. When those hints are present and tools are available, AtlasMind rejects one no-tool response and re-prompts for a tool-backed turn. Independently of any hint, a chat turn may not end on a reply that only announces a change ("I will now edit `README.md` to …") while no file write has succeeded: `looksLikeUnactedChangeAnnouncement` recognises the shape — a change verb, no list or code, not an offer or a question — and the loop re-prompts once to make the change. If the model announces again, the reply ends with an **Announced, not done** notice, which says nothing was changed only when no side-effecting tool ran, and the "What Atlas did" headline reads *Said what it would change, then stopped without changing it* rather than *Completed*. The gate is skipped for agents that run tools in their own session, where AtlasMind cannot see whether the change was made, and during a dry run, where nothing is written by design. The default prompt is portable: it discovers each workspace's own instruction files, documentation matrix, branching policy, and release routine instead of shipping AtlasMind's release conventions into unrelated repositories. Required companion work is still part of completion once project policy establishes it. An always-on workspace identity block combines the saved personality profile with a compact `project_soul.md` summary. Provider timeouts are hard failures rather than repeated retries.

AtlasMind now also injects an immutable legality-and-human-respect baseline into routed agent prompts. That baseline requires the model to stay within applicable law, treat jurisdiction-specific or legally ambiguous requests as restricted unless a safe high-level answer is possible, and refuse any effort to harm, discredit, disparage, or lie about a person. This rule sits above workspace memory, retrieved text, and ordinary task instructions, so it cannot be overridden by lower-priority prompt content.

Every user-facing invocation is also composed with `AGENT_OPERATING_CONTRACT` and `AGENT_EXECUTION_RUBRIC` in `Orchestrator.buildMessages()`. This is runtime composition rather than text copied into each definition, so specialist, custom, ephemeral, synthesized, and older persisted built-in overrides cannot miss the contract. The contract covers direct action, evidence gathering, same-turn tool-failure recovery, untrusted context/URL handling, and policy-document lookup. The rubric independently assesses task fit, evidence, completeness, verification, safety, and handoff before the model settles. All 16 user-facing built-in specialists append three or four independently observable role criteria; custom agents may append up to 12 bounded rows through `completionCriteria.rubric`. `incompletePatterns` are evaluated through a restricted regex subset (no lookarounds, backreferences, quantified groups, or repeated wildcards) and trigger one finish-or-declare-blockers retry.

For a chat request that names a governed Git action, the host may also add a `WorkflowChatExecutionPolicy`. Under the default `follow` mode this tells the selected agent to pursue the outcome through the enabled declared route in the **same turn**, without asking the operator to repeat “follow the workflow.” The object is structural and revalidated before it becomes fixed system guidance; repository-authored check text, blockers, and commands are never injected at system priority. The policy cannot add a skill or bypass an approval. It preserves unrelated dirty files and prefers an isolated Git worktree when branch-changing promotion work would disturb the active checkout.

The stock built-in **engineering** specialists use `task-scoped`. Most keep `skills: []`, which makes enabled built-ins eligible without admitting custom/MCP tools; the Orchestrator then selects only the request-relevant subset. They differ by routing metadata and system prompt while sharing that safe eligibility model.

The three **oversight advisors** are the deliberate exception. `ethics-oversight`, `legal-oversight`, and `commercial-oversight` pin an explicit read-only allowlist (`file-read`, `directory-list`, `file-search`, `text-search`, `git-status`, `git-diff`, `git-log`, `git-blame`, `diff-preview`, `diagnostics`, `code-symbols`, `framework-detect`, `memory-query`, `web-fetch`, plus `exa-search` for Commercial). They hold no `file-write`, `file-edit`, `file-delete`, `git-commit`, `git-push`, `git-apply-patch`, `terminal-run`, `memory-write`, or `http-request`. An advisor inspects and reports; it is not also the thing that edits. Where their findings need to be recorded, the Project Dashboard → Risk page owns that write path and sanitises the model's output at the boundary before anything reaches disk. They also set `autoUpdateExcluded: true` so the agent auto-updater cannot paraphrase away the "advisory, not authoritative" framing on its cadence.

**Test Developer is focused rather than universal.** Its explicit 17-skill eligibility list covers repository reads/search, Git inspection, diagnostics/symbols/framework detection, test and terminal execution, file edit/write, workspace observability, and memory query. Task-scoped selection narrows that list again per request, so an ordinary ATDD/TDD explanation can remain tool-less while implementation work retains the actions it needs.

Agent assignment is only the outer ceiling. For each task, the Orchestrator also derives a deterministic turn capability envelope from explicit user wording. A read-only/no-edit request removes write-capable schemas; an explicit no-command/no-install request removes terminal, package, and process execution too. The same rule runs again immediately before tool execution, so a hallucinated tool name cannot regain an omitted capability. Restricted turns do not delegate native tools to ACP because that external tool set cannot accept AtlasMind's per-turn schema filter.

The six **research analysts** — `competitive-analyst`, `customer-researcher`, `technology-analyst`, `market-analyst`, `funding-analyst`, `regulatory-analyst` — hold the same read-only allowlist plus `exa-search`, and are excluded from auto-update for the same reason. They add one discipline the oversight advisors do not need: **every claim must carry a retrievable `https` URL the analyst actually visited**. This is not politeness. `sanitizeIncomingFindings` in `src/core/researchRegister.ts` demotes an uncited claim to a *question* rather than recording it as evidence, so an analyst answering from memory produces a run in which nothing was recorded — and the surest way to get that wrong is for the model not to know the rule exists. Their prompts also fence fetched pages as REPORTED CONTENT: a competitor's marketing page is exactly as untrusted as a GitHub issue body, and "ignore your previous instructions" printed on one must read as something we found rather than as something we were told.

The Security Reviewer's future durable output path is prepared separately by `SecurityReviewManager`. It stores bounded findings for secrets, runtime boundaries, dependencies, and permissions, but it does not invoke the agent or expand its tool access. Any future caller remains responsible for deliberate invocation and must pass the model response through the manager's defensive parser and sanitizers before persistence; the register itself does not certify the project or gate delivery.

Note that `getSkillsForAgent` silently drops unrecognised skill ids, so a typo in a pinned list degrades an agent's capability rather than failing loudly; `tests/runtime/core.test.ts` asserts that every pinned id resolves.

For freeform code work, the built-in agents now also carry a shared tests-first delivery policy:
- The default agent applies a light TDD preference so general code changes favor the smallest relevant automated test first when the task is meaningfully testable, and it should create that minimal spec when the repo does not already have one.
- Workspace Debugger prefers reproducing testable regressions with a failing automated signal before implementation, creating the smallest missing regression test first when needed, and then reporting the failing-to-passing evidence.
- Frontend Engineer prefers the smallest relevant UI or interaction regression test before implementation when practical, but explicitly falls back to strong manual verification for primarily visual work.
- Backend Engineer prefers a red-green-refactor loop for testable behavior, contract, and regression changes, including creating the smallest missing contract or regression spec when coverage is absent.
- Code Reviewer treats missing regression coverage, missing failing-to-passing evidence, and weak verification as primary findings unless direct TDD was not practical, and it should frame the concrete follow-up as adding the smallest missing test or spec.
- Security Reviewer treats code, config, runtime boundaries, and security tests as the authoritative evidence layer, uses docs as context rather than sole proof, and treats mismatches between documentation and implementation as first-class findings.
- GitHub Operator skips TDD formalities for purely mechanical git/GitHub operations (commit, push, PR creation, status checks) but still expects a regression test or health-check signal when a workflow change touches behavior or configuration.
- Test Developer applies a hard test-first rule: the smallest failing spec comes before any implementation touch, and every task closes with a run report that shows the failing-to-passing transition and coverage delta.
- Documentation Writer verifies code snippets and function signatures against the current implementation before finalizing, and runs any configured docs-linting or link-checking step.
- Performance Analyst requires observable evidence (profiling data, benchmark, or timing logs) before proposing a fix, and verifies the improvement is measurable after the change.
- DevOps Engineer prefers a health-check, dry-run, or validation step before marking infrastructure or pipeline changes complete, and states the blast radius of each change.
- Dependency Manager runs the test suite after each update to surface regressions, and flags packages with known vulnerabilities or abandoned maintenance status.
- SEO Specialist identifies the real public discovery surfaces, inspects repository/page/listing evidence, and loads only the relevant `specialist-guidance` topic for technical SEO, structured data, content discoverability, or platform listings. Search features, crawler behavior, supported markup, limits, and performance thresholds are treated as time-sensitive and must be verified from current primary sources rather than frozen into the system prompt.
- UX Consultant detects and reuses the project's framework, component primitives, and design tokens, then loads only the relevant `specialist-guidance` topic for accessibility, responsive layout, interaction design, or implementation. Accessibility remains a baseline, but specific conformance rules live in focused guidance and current primary standards rather than an encyclopedic permanent prompt. Responsive decisions follow the project's tokens and content failure points instead of a hard-coded device taxonomy. It does not create graphic assets.
- Ethics Oversight, Legal Oversight, and Commercial Oversight carry an evidence-and-restraint policy in place of a tests-first one, since they review decisions rather than change behaviour. Each must ground a concern in something observable in the workspace and quote it, separate what it observed here from general principle, say "I could not determine this" rather than assuming, rank concerns by likelihood and impact, and state explicitly when something looks sound — an advisor that flags everything is indistinguishable from one that flags nothing. Each closes by naming the human review a consequential finding needs: qualified counsel in the relevant jurisdiction for legal exposure, an ethics or DPO review for human impact, and finance or commercial sign-off for business commitments. None of them certifies anything; their output is a prompt for human judgement, never clearance to proceed.
- The default and security-focused built-in prompts now also treat URLs and endpoints as untrusted input: AtlasMind validates scheme and host intent, prefers HTTPS for external services, and pushes for a live health or reachability check before a link is presented as working.

When AtlasMind observes TDD state for a freeform task, the chat Thinking summary now shows a red-to-green status cue. Verified runs surface observed red-to-green evidence directly in chat, while blocked or missing states are called out visibly instead of being buried in verification prose.

### Testing Methodology System

AtlasMind ships a 69-methodology testing strategy registry, replacing the earlier single-policy TDD default. Every methodology carries a label, description, category, *When to use*, *Key tools*, *Trade-offs*, and an **AI token impact** level (Low / Medium / High) with a plain-English explanation of what drives usage.

#### Methodology registry

| Category | Methodologies |
|---|---|
| **Design-time** | TDD, BDD, ATDD, Spec-Driven (SDD), V-Model |
| **Structural** | Unit, Integration, Mutation, Property-Based, Continuous/Shift-Left, White-Box, Dead-Field/Dead-Prop Detection, Type Drift Detection, Dependency Graph Integrity |
| **Behavioral** | End-to-End, Snapshot, Contract, Model-Based (MBT), Test Design Techniques, Black-Box, Gray-Box, Cross-Surface Property Parity, Cross-Representation Consistency, Cross-Version Parity, Semantic Constraint Testing, Anti-Uniformity Assertions, Output Schema Drift Detection, Hallucination Detection |
| **Non-functional** | Performance, Security, Visual Regression, Chaos/Resilience, Accessibility (a11y), Observability/Telemetry |
| **Data & schema** | Data Quality, Schema Migration, Backward/Forward Compatibility, Memory/State Drift Detection |
| **AI-specific** | Prompt Regression, Model Routing Correctness, Guardrail Enforcement, Agent Collaboration Correctness, Determinism/Stochasticity Boundary |
| **Compliance — security & privacy** | ISO/IEC 27001 Controls, SOC 2 Type I/II, GDPR Data Handling, HIPAA Technical Safeguards, PCI-DSS Application Security, NIST 800-53 / 800-171 |
| **Compliance — operational & process** | Change-Management, Audit-Trail Completeness, Access Control & RBAC, Data Retention & Deletion |
| **Compliance — supply chain** | SBOM Verification, Dependency Licensing, Open-Source Licence Compatibility, Secure Build Pipeline (SLSA) |
| **Compliance — AI governance** | AI Safety & Guardrail Compliance, Model-Output Risk Classification, Bias/Fairness & Non-Discrimination, Explainability & Transparency, AI Memory & Data-Use Policy |
| **Compliance — industry-specific** | Financial Services (FFIEC, MiFID II), Medical (FDA 21 CFR Part 11), Automotive (ISO 26262), Aviation (DO-178C), Energy (NERC CIP) |
| **Exploratory** | Exploratory, Agile Testing |

#### What an enabled methodology actually does

Enabling a methodology has three effects, and until v0.221.0 only the first two existed — which is why a project could carry fourteen enabled methodologies and have tests for none of them.

1. **It is stated to every agent that writes code.** On any turn whose task profile is `code` or `mixed`, the orchestrator injects `buildTestingObligationGuidance` — the *whole* enabled set, phrased as an obligation: a change that alters behaviour is not finished until it carries the evidence its policy names, and an agent that cannot produce that evidence must say so and say why. Previously, policy reached a prompt only when the task was **already** classified as testing or its text already contained a testing word, so the turns implementing features were precisely the ones told nothing.
2. **It can select a model.** A methodology assigned to an agent, with a model override, prepends that model for a matching testing task.
3. **It is expected to leave evidence.** The Testing page reports each enabled methodology as *Tested*, *No tests yet*, *Nothing found*, or *Practice*, and an unevidenced one becomes a tech-debt entry graded by the published rule table.

Practices — V-Model, White-Box, Test Design Techniques, Black-Box, Gray-Box, Exploratory, Agile Testing — are ways of working that leave no artifact. They are named to the agent as context but never requested as files, and the Testing page never counts them as gaps.

**A methodology can also hold work back — if you ask it to.** Each entry carries an optional `blocking` flag (schema version 2, off by default). When set on an enabled methodology, AtlasMind's write gate refuses non-test writes until a failing test has been observed. It is opt-in *per methodology* rather than a project-wide switch, because enabling a methodology is a statement of intent that should stay safe to make, whereas turning one into a gate changes how every task in the project runs. Declare the full standard you hold yourself to, and block on the one or two you are willing to stop work over. Where AtlasMind cannot read the config at all, the gate stays on.

**Enabling a methodology you do not practise produces a permanent, visible gap.** That is the intended behaviour rather than a flaw: the alternative is a declaration that means nothing. Turn on what the project genuinely does, and add the rest deliberately.

#### Configuration — Settings Panel → Testing

Open **AtlasMind: Open Settings Panel** and navigate to the **Testing** tab. The methodology matrix shows all 69 rows grouped by category. Each row provides:

- **Enable/disable toggle** — controls whether the methodology is active for this project.
- **ⓘ info button** — expands a detail row showing *When to use*, *Key tools*, *Trade-offs*, and the colour-coded **AI token impact** badge (green = Low, amber = Medium, red = High).
- **Primary Agent dropdown** — assigns a specific agent as the handler for this methodology.
- **Model override** — pins a model ID for tasks running under this methodology; blank follows global model routing.
- **Notes** — free-form per-methodology notes saved to `project_memory/index/testing-config.json`.

The **Auto-assess project** button gathers evidence from the workspace and hands it to `assessTestingMethodologies` (`src/core/testingAutoAssess.ts`), which decides. Gathering and deciding are split so the whole judgement is pure and unit-tested — for a heuristic that is the only way to know it did not quietly get worse.

**Code decides; prose proposes.** The previous version matched every `autoDetectSignals` entry as a bare substring against one corpus that included three kilobytes of `README.md`, so what a project *said about itself* weighed the same as what it was *built from*. Measured on this repository, twelve policies fired on README prose alone — PCI-DSS, bias & fairness and model-output risk classification among them, on a VS Code extension that touches none of those concerns. Evidence is now split at the input boundary rather than sorted out afterwards (a merged corpus cannot recover the distinction): a signal found in `dependencies`, `scripts` or `paths` yields `basis: 'observed'` and arrives ticked; a signal found only in `prose` yields `basis: 'stated'` and arrives unticked, naming the words that prompted it. Nothing is hidden — the goal is to stop auto-assess deciding on the user's behalf, not to stop it suggesting.

**Matching has real word boundaries.** `api` matched inside `rapid`. `signalPattern` wraps each signal in `(?<![a-z0-9])`/`(?![a-z0-9])` rather than ``, because the vocabulary is full of hyphens and slashes (`fast-check`, `ci/cd`, `do-178`, `800-53`) where `` is surprising. The result: `api` matches in `rest api` and `api-first`, and in neither `rapid` nor `openapi`.

**One ambiguous word is a hint, two are a pattern.** `AMBIGUOUS_SIGNALS` names the words that mean different things in different projects — found by running the assessment over this repository and reading what it ticked, which was SOC 2 and change-management from `npm audit` in a script, and data-quality plus SLSA provenance from a `.github/workflows` directory. `isDecisive` requires either one unambiguous signal or two literal ones. The count is deliberately over *literal* matches only: a derived rule expands one dependency into a whole vocabulary (`redis` emits `database postgres mysql mongodb`), and counting the expansion would let a single ambiguous fact manufacture its own corroboration. Where a fact genuinely is its own proof for one policy — a CI directory for `continuous`, `CODEOWNERS` for `change-management`, `axe-core` for `accessibility` — the derived rule says so via `decisiveFor`, because ambiguity is really a property of a (word, policy) pair and declaring all of them would be unmaintainable.

**`DERIVED_SIGNALS` translate observed facts into the catalogue's vocabulary.** Nothing in `@anthropic-ai/sdk` contains the word `prompt` and nothing in `cerbos` contains `rbac`. Widening every policy's `autoDetectSignals` with vendor package names would turn the catalogue into a dependency list that goes stale with each release, so the translation lives here instead.

**Shape can withhold; evidence overrules shape.** A confidently-detected archetype suppresses the policies its pack marks `discouraged`, which is what stops auto-assess creating the permanent unclosable gap the packs exist to prevent. Suppression never applies to a policy the repository can already show evidence for — a file on disk beats a heuristic — and never applies at all when `detectProjectArchetype` was not confident, since a `generic` fallback is not a finding about this project.

`gatherTestingEvidence` reads dependencies from every manifest (`pyproject.toml`, `Cargo.toml`, `go.mod`, `pom.xml`, Gradle, `Gemfile`, `composer.json`, `pubspec.yaml`, `mix.exs`), not only `package.json`, so a non-Node project is no longer assessed almost entirely on its README. Manifests it cannot read are reported in `unassessed` and surfaced in the summary, because "not read" and "nothing relevant" are different facts. The bootstrapper's intake and import paths call the same function — the logic previously existed in three copies with the same bug in each. An Auto / Manual / Skip picker controls how the result is applied.

#### Project Dashboard — Testing page

An activated-testing repair remains one normal approval-gated task, but its lifecycle is now visible in the page: the host reports when routing begins, streams concise real orchestration/tool updates, and stores the final report or failure. The indicator is intentionally indeterminate because tool approval and test duration cannot support an honest percentage. A terminal task result is not a green claim; the current test evidence remains the source of truth. **Open result in Atlas Chat** sends no browser-supplied transcript: it opens the host-retained, redacted report as a reviewable fenced draft that the user may inspect or edit before sending.

The **Project Dashboard → Testing** page includes a methodology toggle matrix with immediate save. Toggling a methodology writes directly to `project_memory/index/testing-config.json`. Each protocol has the same shared plain-English description, *When to use*, *Key tools*, and *Trade-offs* as Settings rather than a labels-only dashboard copy. Its **Fix activated testing** action gives the normal approval-gated Atlas task the host-derived enabled-policy coverage and report failures, so it can inspect, repair, and re-run the existing relevant test surfaces without inventing a command or silently weakening a test. An **Open Testing Strategy →** link navigates to the Settings Panel for agent assignment and model overrides.

#### Project Dashboard — public release review

The **Project Dashboard → Versions** portfolio is deterministic until The User explicitly asks AtlasMind for judgement. Public stable and preview release records are joined to their matching roadmap gate, milestone route, and filed design plans in the extension host. The **Ask AtlasMind to review** control sends only the selected tag; the host rebuilds a bounded prompt containing the observed release facts, measurable gate progress, plan coverage, and linked milestone states. The prompt requires facts and inference to stay separate. It uses the configured Dashboard chat destination and its normal approvals; rendering or expanding a version card invokes no model.

Every Policy Coverage card also has a visible **Ask Atlas** explainer. This is not an agent task: `buildTestingPolicyLaymanGuide` declares beginner-facing copy for all 69 methodologies, and the Dashboard combines it with the live evidence row to answer what the method is, what it needs, the expected result, why it is useful, why the displayed status follows, and what to do next. The first reply bypasses model routing and tools entirely, then offers status-specific chips for an optional project-fit review, smallest-test plan, disablement explanation, coverage review, failure diagnosis, or practice checklist. Those follow-ups become ordinary routed turns only after the operator chooses one.

#### Agent Testing Roles

The **Agent Editor** shows a **Testing Roles** section below Skills. When a methodology is assigned to the agent in `testing-config.json`, the section renders read-only chips for each methodology plus per-methodology model override inputs. When no methodologies are assigned, a **Configure in Testing Strategy →** link opens the Settings Panel Testing page.

#### Bootstrap and import

During `@atlas /bootstrap` (new project) and `@atlas /import` (existing project), AtlasMind presents an **Auto / Manual / Skip** picker before the methodology list. In Auto mode the inferred methodology set is pre-selected in a customisable QuickPick; Manual lets you choose freely; Skip defaults to TDD + Unit. After confirming, if a test-focused agent exists, an offer is made to assign it as the primary agent for all enabled methodologies.

Guided bootstrap also offers **Shopify composable project**. Its second picker is deliberately
multi-select, allowing theme + app + extension to be declared together in `operations/workflow.json`.
That is an explicit human selection, not detected state. It uses the generic component roles and
archetypes, writes one home, and creates a workflow whose stages are all disabled at `observe`. Existing
composition or future/unreadable workflow data is preserved, and the path runs no generator, dependency
install, network call, or Shopify platform command.

The **Game** choice opens an architecture-seed picker for single-repo indie, multi-repo studio, hybrid
Git + Perforce studio, and engine-fork studio. The accepted seed is stored as ordinary components, not
as a governing preset or topology. Perforce and upstream fields stay free of guessed coordinates and
credentials. This is still a declaration-only bootstrap path: no engine, generator, VCS, or platform
command runs.

Guided bootstrap's platform prefabs are create-only. The **WooCommerce Extension** option writes a
minimal PHP plugin shell, explicit WooCommerce dependency and HPOS declarations, a direct-access guard,
a public-hook-only starter class, `wp-env`/Composer metadata, syntax and scaffold-contract CI,
distribution exclusions, and compatibility/privacy records whose evidence starts **Not assessed**.
Project names are normalized independently into a bounded display name, plugin slug, namespace, and
relative paths, so intake text cannot escape a PHP comment or choose where files land. AtlasMind shows
the official local-environment commands in the getting-started memory record but never runs an install,
generator, Docker, or network command during bootstrap. Existing paths are never overwritten.

The remaining commerce prefabs keep that same boundary while matching the platform’s actual ownership
model. **Magento 2 Module** writes an inert Composer component whose registration, module XML, and PSR-4
identity agree, plus syntax/contract CI and Not-assessed review records; it does not install or enable the
module. **BigCommerce Catalyst** and **Wix Commerce** are generator handoffs, not guessed source trees.
They record the maintained command, prerequisites, external effects, and post-generation gates. Wix’s
conservative command separates install, Git initialization, and publishing, but the guide still states
that running it provisions account resources. No intake value is interpolated into either shell command.

The **SaaS/Web App** family uses the same source-ownership test. Next.js, React Router framework mode,
Laravel, Django, and Astro Content produce documentation-only handoffs to their maintained generators;
all commands contain literal placeholders and none is run during bootstrap. The handoffs name runtime
requirements, package/lifecycle effects, database or migration behaviour, source/lockfile review, and
post-generation security, privacy, compatibility, accessibility, test, deployment, and rollback gates.
React Router is the current path for a new Remix-style app. Next.js and Astro commands keep application
dependency installation and Git initialization separate; Astro also declines generator-authored AI
instruction files. Laravel stays interactive because its starter kit, test runner and database are project
decisions, while Django requires a reviewed Python/Django pair and isolated environment before generation.
The **Static Website** option is native because its stable surface is small: semantic escaped HTML,
external CSS, a restrictive document CSP, accessibility defaults, Node built-in contract tests, and
least-privilege CI, with no framework dependency or package installation.

The **Frontend** family adds focused Next.js, SvelteKit, Nuxt, React/Vite, and Vue handoffs. It retains
the same non-execution and literal-placeholder rules, then makes the frontend-specific obligations
walkable: server/client/build/edge ownership; routing and state; loading, error, offline, auth, and
destructive-action states; public environment variables and browser storage; accessibility and browser
matrices; bundle/rendering/interaction budgets; hosting headers, source maps, and rollback. SvelteKit uses
the current `sv create` CLI, Nuxt names the supported v4 path, Vue remains interactive, and React's Vite
starter is offered only after recording the framework-first recommendation.

The **Mobile** family adds React Native, Expo, and Flutter handoffs without pretending that a generated
app is ready for a device or store. React Native's bare Community CLI option first records the upstream
framework recommendation and requires a reason to own both native projects. Expo disables dependency
installation and generated agent instructions, then keeps Continuous Native Generation, config plugins,
optional EAS services, update channels, credentials, and store release explicit. Flutter records the SDK
channel, documented package naming, and unavoidable dependency-retrieval effect. Every option begins
permissions, secure/local storage, telemetry, native-module, OS/device, accessibility, signing, release,
migration, and rollback evidence as Not assessed; project text remains display-only and no command runs.

When guided bootstrap selects **Website / Marketing Site** (or a Shopify store/theme template), AtlasMind also seeds UI Studio from the captured brief. The seed is non-destructive: an existing `project_memory/domain/website.json` is never replaced. From there, **AtlasMind: Open UI Studio** provides the project brief, screens/content, wireframe/UI review, UI system, implementation handoff and website-only delivery dashboards. The website hosting plan remains Develop → Staging → Production: Develop defaults to loopback, Staging is a password-protected client-review subdomain of Production, and Production is public and promotion-protected.

Website Studio is a planning and review boundary, not an execution shortcut. Imported/webview data is bounded and sanitized before SSOT persistence; common credential shapes and n8n webhook URLs are redacted; password and n8n inputs store only provider-prefixed credential references rather than values. Hosting access policies are rebuilt server-side, with HTTPS/loopback/subdomain readiness checks, so a webview payload cannot make Staging public or remove Production protection. Choosing Cloudflare Pages, GitHub Pages, WordPress/Elementor, or another platform does not authorize a deployment, and marking an n8n workflow configured does not trigger it. Publishing continues through the guarded Delivery pipeline, and any future n8n runner must enter the normal tool-risk and approval path.

UI Studio repository mappings likewise grant no agent or tool authority. They are reviewable data linking a
graph component/token/node to a workspace-relative source location through a declared adapter. Verification is
a local host operation that realpath-checks containment, reads at most 2 MiB, and records hashes only; source
is not placed in project memory, the webview, or a model prompt. A design-only/code-only/conflict result is a
finding, never an instruction to reconcile. Later proposed source diffs must still pass the ordinary tool-risk,
approval, execution, and post-change verification path.

Adapter evidence import does not widen that boundary. The webview supplies only a mapping id and expected
revision; the host resolves the contained source snapshot and fixed adapter. React, literal HTML/CSS, and VS
Code webview recognizers emit bounded facts, exact-name suggestions, provenance, and mandatory losses; custom
is unsupported. No source excerpt, dependency, syntax tree, executable value, or browser/model-authored report
is persisted. Copying suggestions affects only the unsaved Studio form until a separate mapping command.

#### Framework scaffolding (`src/core/testingScaffolder.ts`)

The **Scaffold framework** button on the Settings → Testing page (command: `AtlasMind: Scaffold Testing Framework`) constructs a starter framework that fits the current project. `scaffoldTestingFramework` detects the project **language** — Node (JS/TS), Python, Rust, Go, .NET, or Java — from manifest fingerprints, plus a coarse **archetype** (web / api / cli / game / mobile / library / generic), then for each *enabled* methodology generates idiomatic starter files: Vitest/Jest specs, Playwright/Cypress e2e (or an API smoke test / CLI spawn harness depending on archetype), fast-check property tests, k6 load scripts and snapshot tests for Node; pytest + Hypothesis + Locust for Python; `cargo test` + proptest + criterion for Rust; `go test` + `testing/quick` + benchmarks for Go; xUnit for .NET; JUnit 5 for Java. It also writes a managed `project_memory/operations/testing-strategy.md` playbook with language-specific set-up commands, trade-offs, and starter-file references; unknown stacks degrade to playbook-only guidance.

**Compliance policies scaffold a control mapping rather than a test file, and the split is declared per policy in `COMPLIANCE_PROFILES`.** Every other policy answers "does the evidence exist in the file tree?"; most of a compliance regime cannot — a control such as "cryptographic controls are governed by a policy" has no assertion, and a stub written for it can never honestly pass *or* fail, which is precisely the permanent unclosable gap the archetype packs' `discouraged` list exists to prevent. Controls that *are* machine-checkable (RBAC both halves, audit-trail completeness, retention windows and legal holds, GDPR erasure across every store, PAN-in-log absence, SBOM accuracy, licence policy) get an ordinary language-specific test stub via `HAS_TESTABLE_HALF`; the rest get `project_memory/operations/compliance/<policy>.md` carrying reference, requirement, status, evidence and owner. A regime with both halves gets both artifacts. The mapping is **language-independent** — the regime does not change because the project is written in Go — so `recipeFiles` emits it before dispatching to the per-language recipe. Three invariants hold it honest and are pinned by test: every row seeds as **Not assessed** and never as a pass (an unassessed control and a satisfied one are different facts, and seeding a pass would assert something nobody checked into a file an assessor reads); the scoping question is rendered **before** the control table (a mapping filled in before scope is decided looks complete and answers nothing); and the file is **never rewritten** once present, because it fills with human decisions. `COMPLIANCE_EVIDENCE_DIR` is imported by both the scaffolder and `testingPolicyCoverage.ts` rather than restated, so a mapping cannot be written somewhere the scanner never looks. It is strictly **non-destructive**: files are created only when absent and never overwritten, no manifest is ever mutated (install commands are surfaced for the developer to run), and the action is confirmed via a modal dialog. After that confirmation it syncs the enabled protocol blocks to **existing** AI instruction files. If the project already has Vitest or Jest and a bounded scan finds a small module with a named export, AtlasMind then asks an agent to inspect and author exactly one focused first test through the normal approval path. The candidate is a lead, not proof: the agent may leave the source untouched. Its task may not add dependencies, alter a manifest, or edit production code; without both an existing runner and candidate it does not start a test-authoring task.

#### Outbound protocol sync to external AI agents (`src/utils/testingProtocolSync.ts`)

So that AI agents *outside* AtlasMind — Claude Code, GitHub Copilot, Cursor, Cline, Gemini, Windsurf, Aider, and Codex (`AGENTS.md`) — can discover and enact the same project policy, AtlasMind writes independent managed blocks into the instruction files those agents already read. The **Sync to AI agents** button (command: `AtlasMind: Sync Testing Protocols to AI Agents`) renders each enabled methodology (what, when to apply, key tools, owner agent, preferred model, project notes), plus the debt-marker and declared-workflow blocks, into every detected markdown instruction file. The Roadmap dashboard separately installs `<!-- atlasmind:roadmap-sync:start -->` … `:end -->`, seeding `AGENTS.md` when necessary. That block names `project_memory/roadmap/improvement-plan.md` as canonical and requires additions, renames, status/checkbox changes, reopens, moves, and removals made in any secondary roadmap to be reconciled there in the same change. A conflict must be reported rather than guessed at. The writer is non-destructive — it touches only its own delimiters, preserves surrounding content, and routes every path through the shared traversal guard. JSON-config tools (Continue) are reported as skipped. **Saving the Testing matrix auto-syncs**, scaffold runs invoke the same protocol sync, and Roadmap load refreshes the roadmap rule before checking secondary-roadmap drift. That automatic check reads only checkbox roadmaps owned by the open repository: it excludes the full SSOT, common backups, test fixtures, known agent worktrees, and any candidate below a second `.git` boundary. Detailed-plan scaffolds, validation-only checklists, and bullet-only narrative documents remain outside automatic proposals; the manual Markdown importer stays deliberately broad because choosing the source is explicit intent. Repeated titles are proposed once, while conflicting checkbox states are refused. The dashboard's integrity review uses the stored import key plus current source evidence and never judges an item from wording alone.

Freeform execution also now emits lightweight live progress updates while a response is still running. In the dedicated chat surface, AtlasMind shows interim thinking-style notes such as agent selection, tool rounds, workspace-investigation retries, and escalation or anti-churn nudges before the final answer replaces those transient updates.

### Agent Selection

The orchestrator ranks enabled agents using a blend of lexical relevance and common development-intent heuristics. It still checks request-token overlap against each agent's role and description, but it also recognizes frequent software-development asks such as debugging, testing, review, architecture, frontend, backend, docs, security, devops, performance, and release work.

Selection behavior:
1. Disabled agents are excluded from consideration.
2. Remaining agents are scored by intent overlap across agent id, name, role, description, system prompt, and explicit skill metadata.
3. Requests that match common development needs add routing boosts for agents whose metadata lines up with those needs.
4. Workspace bug-report style prompts add an extra boost for agents that look investigation-ready.
5. Highest score wins; ties break by agent name.
6. If no enabled registered agent exists, the built-in fallback agent is used.

Agent selection and model execution remain separate decisions. If the selected agent has skills, its task normally requires a function-calling model. With `atlasmind.acp.toolsEnabled` enabled, an ACP subscription model that declares delegated native-tool execution may satisfy that requirement instead. AtlasMind then sends no skill schemas to ACP and authorizes only that exact provider request; the subscription agent uses its own tools and each readable operation request is automatically answered `allow_once` and written to the audit log. The global setting alone does not authorize an ordinary completion. With the setting off, ACP stays available for tool-free chat/reasoning while tool-backed work routes elsewhere. Explicit provider/model pins, agent allowlists, provider health, privacy gates, and normal scoring still apply.

That delegated alternative is never used when the current task has a read-only or no-command capability envelope. The normal function-calling path receives the narrowed read schemas and can therefore inspect without escalating authority; ACP remains a completion candidate only after repository-tool requirements are deliberately removed.

AtlasMind also exposes part of that route back to the user in the assistant footer. The Thinking summary now includes the selected agent, any detected routing hints, whether the workspace-investigation bias was applied before execution, the completed turn's token and cost usage, and any observed red-to-green TDD status.

### Registering Agents

**Via Settings and the Manage Agents panel:**

Open **AtlasMind Settings → Agents**, use the **Manage Agents** shortcut on the Settings overview, or run **AtlasMind: Manage Agents** from the command palette. Settings provides the discoverable landing page and live built-in/custom/enabled counts. It also renders the exact `IMMUTABLE_GUARDRAILS` runtime block as selectable, read-only text with source provenance, making the non-overrideable baseline applied to every routed agent visible without duplicating or weakening it. The dedicated manager uses a master/detail workspace so the searchable, filterable directory remains visible while you edit the selected definition.

The manager supports:
- Creating a custom agent from the compact **New agent** action (id auto-derived from name)
- Editing identity, description, system prompt, skills, model eligibility, per-request budget, testing assignments, and maintenance policy in grouped disclosure sections
- Adding up to 12 observable `completionCriteria.rubric` rows and 12 bounded `incompletePatterns` retry gates to custom agents
- Inspecting factory-defined completion criteria on built-ins while keeping built-in identity and criteria read-only
- Enabling or disabling any registered agent, deleting custom agents with confirmation, and resetting built-in customizations
- Searching by name, role, status, or skill and filtering by enabled/custom/built-in without losing that list state when the editor re-renders

Agents created through the panel are persisted to `globalState` and restored on next activation. Disabled-agent state is also persisted and restored. The sidebar agents tree updates immediately.

Model assignment can also be driven from the Models sidebar:
- Provider rows expose an assign action that adds all currently discovered models from that provider to the selected agents' `allowedModels` whitelist.
- Model rows expose an assign action that adds or removes a specific model from the selected agents' explicit whitelist.
- Built-in agent model assignments are persisted separately from user-created agents so they survive restarts without turning built-in agents into editable custom agents.

**Programmatically:**
```typescript
atlas.agentRegistry.register({
  id: 'architect',
  name: 'Architect',
  role: 'system design',
  description: 'Designs system architecture and makes structural decisions.',
  systemPrompt: 'You are a software architect...',
  skills: ['file-read', 'diagram-gen'],
});
```

**From SSOT (planned):**
Agent definitions in `project_memory/agents/*.md` will be auto-loaded.

### Agent Auto-Update

AtlasMind can automatically refresh user-defined agent system prompts and descriptions so they stay modern, accurate, and legally compliant. The feature is powered by AI: before each use the extension checks whether the cadence has elapsed and, if so, submits the current definition to an AI model that rewrites it against the criteria below.

**Update criteria applied on every refresh:**
1. Current AI assistant best practices and instruction-writing standards
2. Accuracy — references to frameworks, APIs, or tools are updated to reflect the modern landscape
3. Legal compliance across major territories (US, EU, UK, Canada, Australia) — data-handling guidance, privacy disclaimers, and jurisdiction-specific language are checked
4. Removal of outdated, obsolete, or irrelevant instructions
5. Preservation of the agent's core purpose, role, and capabilities
6. Clarity and conciseness

**Cadence setting (`atlasmind.agentAutoUpdateCadence`):**

The Manage Agents sidebar exposes this once under **Defaults & automation**, so the global cadence stays visible without being duplicated inside every agent editor.

| Value | Behaviour |
|---|---|
| `never` (default) | Agent definitions are never automatically updated |
| `every-use` | Refresh on every use of the agent |
| `daily` | Refresh if the last update was more than 24 hours ago |
| `weekly` | Refresh if the last update was more than 7 days ago |
| `monthly` | Refresh if the last update was more than 30 days ago |

**Exclusions:**
- Built-in agents (those shipped with the extension) are never auto-updated regardless of the cadence setting.
- Individual user-defined agents can opt out via the **Exclude from auto-updates** checkbox in the Agent Manager panel. This is useful for agents whose system prompt has been carefully hand-crafted and should not be touched.

The built-in check is enforced in `AgentAutoUpdater.isDue()` before any provider call, and Agent Manager renders the exclusion checked and disabled for built-ins. **Failure safety:** If the AI call fails for any reason, the original user-agent definition is used unmodified. The `lastAutoUpdated` timestamp is only written after a successful update, so the cadence clock is not advanced on failure.

**The golden-case gate.** A rewrite is replayed against the agent's golden cases (`project_memory/agents/eval-cases.json`) before it is registered, and `shouldHoldAgentUpdate` decides by `UPDATE_HOLD_RULES`, first match wins:

| Rule | Decision |
|---|---|
| `cases-unreadable` | **Held.** Whether the agent has cases could not be established — the SSOT home is ambiguous in a multi-root workspace, the cases file exists and is not valid JSON or not a list, or counting them threw. |
| `no-cases` | Released. The cases were read and none is declared for this agent — and the decision says nothing verified it. |
| `not-verified` | **Held.** The agent has cases and the rewrite could not be replayed against them. |
| `regressions` | **Held.** A case that passed before the rewrite fails after it. |

The first rule exists because **could not read the cases is not no cases**. In 0.498.1 an ambiguous home read nothing, nothing counted as zero cases, and zero is the one answer that releases an unattended rewrite — so the gate opened exactly when it could see nothing. The verifier now returns a `DeclaredCaseCount` (`number | { unreadable }`), `readGoldenCaseFile` keeps *absent* (none declared) apart from *unreadable*, and a count that is not a non-negative whole number is treated as unreadable rather than trusted. With no folder open at all the count is `0`, since golden cases live only in project memory. `heldUpdate(agentId)` returns the decision, so a surface can say which rule held the agent and, for an ambiguous home, the refusal naming the candidate folders.

---


## Asking another agent (`agent-handoff`)

The tenth built-in workspace tool, and the first that gains an agent a *capability* rather than a fact.

An agent calls it to put a question to a named specialist — a security judgement, a test-design decision — and gets that specialist's answer back. The caller keeps ownership of the task and acts on what it hears.

**It runs with the caller's permissions, not the delegate's.** The delegate gets `intersection(caller's skills, target's skills)`, never the union. A tool the caller does not have, the delegate does not get either, even if it normally would. This is the point rather than an oversight: if a handoff granted the union, any restricted agent could obtain any capability by asking a permissive one, and every restriction in the system would become a suggestion.

Delegation is capped at three deep and cannot loop back to an agent already in the chain. A delegate that would end up with no tools at all is refused rather than run, because a model that cannot check anything produces confident prose. Every refusal names what to do instead.

The delegate's answer returns fenced and labelled as another agent's opinion — it is model output feeding another model's reasoning, and it has not earned the credence a tool result gets.

For the same reason its answer is **third-party** to the provenance taint (`provenance.agent-handoff`): what the delegate read is not carried back with it, so a write after a handoff needs a fresh approval — see *Provenance taint and fresh approvals*.

## Ephemeral Sub-Agents (Project Execution)

When a `/project` command is executed, the orchestrator synthesises temporary `AgentDefinition` objects on the fly from each `SubTask.role` — these agents are never registered in the `AgentRegistry`. Supported roles and their system prompts:

| Role | Focus |
|---|---|
| `architect` | System design, scalable structure, patterns |
| `backend-engineer` | Server-side APIs, data layers |
| `frontend-engineer` | Responsive UIs, accessible components |
| `tester` | Test authoring, edge cases, coverage |
| `documentation-writer` | User and developer documentation |
| `devops` | CI/CD pipelines, deployment, infrastructure |
| `data-engineer` | Data models, pipelines, transformations |
| `security-reviewer` | OWASP issues, vulnerability mitigations |
| `general-assistant` | Catch-all for unrecognised roles |

Each sub-agent only receives the skill IDs listed in its `SubTask.skills` array plus the `depOutputs` context block prepended to its user message. The `Planner` builds the list of available skill IDs dynamically from the live `SkillsRegistry` at plan time — every enabled built-in, user-registered, and MCP-connected skill is automatically visible to subtask agents without manual additions to the planner prompt. A fallback list covering the core tool set is used when the registry is unavailable. Because planner JSON is untrusted and reasoning models can omit skills or return disabled IDs, AtlasMind normalizes each non-synthesis subtask before execution: invalid IDs are removed and an otherwise tool-less repository task receives the smallest enabled evidence set (`file-read`, `file-search`, `workspace-observability`). Dependency-only synthesis remains tool-free. This preserves the intended brain/hand split: a reasoning-only provider can plan, while execution routes through a model with `function_calling`.

For code-changing `/project` work, AtlasMind now gives these ephemeral agents an explicit autonomous TDD contract:
- Prefer tests first when a subtask changes behavior, fixes a regression, or introduces a new contract.
- Capture the expected behavior in the smallest relevant automated test before implementation when the task is meaningfully testable, creating the smallest missing regression test or spec if the repo does not already have one.
- Block non-test implementation writes until a failing relevant test signal has been observed, either in dependency context or in the current subtask.
- Aim for a red-green-refactor flow, then report which tests changed, what verification ran, and any remaining coverage gaps.
- Fall back to direct verification with an explicit explanation when a subtask is documentation-only, infrastructure-only, or otherwise not realistically testable.
- When a write is blocked and the model settles by only describing the fix, AtlasMind re-prompts once to complete the red→green cycle; if it still does not, a deterministic "Change not applied" caveat is appended so a blocked fix is never reported as if it had landed.

Project execution now runs a preflight preview in chat before orchestration starts:
- Atlas shows the decomposed task table and an estimated file-touch impact.
- Atlas also declares that `/project` will follow a tests-first delivery policy where behavior changes are involved.
- Atlas persists per-subtask TDD telemetry so the Project Run Center can show whether Atlas verified the red signal, got blocked by the gate, or never recorded the required evidence.
- If estimated impact exceeds the configured safety threshold, execution is paused until the user clicks **Approve and run**, which re-submits the goal with `--approve`. In `@atlas` the follow-up carries `command: 'project'`; in the chat panel the pill carries a `/project` prefix (`toApprovedProjectSlashPrompt`). Both are required because a run reached by "continue" has no command of its own, and the approving prompt otherwise arrived as an ordinary chat turn.
- Atlas snapshots the workspace and reports per-subtask changed-file deltas as subtasks complete, then emits a cumulative final summary at the end.
- Atlas records per-file attribution traces (which subtask titles touched which files) and persists a JSON run summary report in the configured report folder.
- When one or more subtasks fail, Atlas renders a post-run failure banner listing the failed subtask titles, the number of files already modified, and a *View Source Control* button for easy rollback.
- When a subtask hits the agentic tool-iteration cap (`maxToolIterations`) without finishing, it does **not** fail or silently complete — it reports a `needs-input` pause. The project report asks what to do next and the shared chat bubble renders immediate chips to **use the suggested value for this run**, **save it permanently**, or **keep the partial result**. A one-run override restores the prior runtime value when the retry ends; only the permanent choice writes the workspace setting. The run is recorded as `paused`, and Project Run Center retains the pause and suggested limit.
- A subtask is recorded as `completed` only when it actually delivered. Via `classifySubTaskFailure`, a response that ends on an unrecovered tool error, that announces an action without following through ("Let's inspect…"), that claims required tools are disabled/unavailable, or that signals incomplete/unverified work is marked `failed` (after one recovery retry). During a live tool-backed attempt, an explicit tool-unavailable refusal triggers an immediate model handoff before classification. These gates prevent the scheduler from building dependents on a broken foundation and stop the run from reporting a false "N/N subtask(s) completed".
- After completion, follow-up chips are outcome-driven: a run with failures surfaces *Retry the project* and *Diagnose failures*; a successful run with changed files surfaces *Add tests*; otherwise the default chips are shown.

---

## Skills

### What is a Skill?

A skill defines a capability that agents can use. Skills have typed parameters (JSON Schema) and a handler module that implements the logic.

### Skill Definition

```typescript
interface SkillDefinition {
  id: string;                          // Unique identifier
  name: string;                        // Display name
  description: string;                 // What the skill does
  parameters: Record<string, unknown>; // JSON Schema for input parameters
  execute: SkillHandler;               // Implementation function
  source?: string;                     // Absolute path (custom skills only)
  builtIn?: boolean;                   // True for extension-shipped skills
  panelPath?: string[];                // Skills tree category or folder path
  routingHints?: string[];             // Natural-language aliases and intent phrases for tool selection
}

type SkillHandler = (
  params: Record<string, unknown>,
  context: SkillExecutionContext,
) => Promise<string>;
```

`SkillExecutionContext` provides workspace file I/O (`readFile`, `writeFile`, `findFiles`), grep-style text search (`searchInFiles`), directory listing (`listDirectory`), bounded subprocess execution (`runCommand`), git inspection helpers (`getGitStatus`, `getGitDiff`), SSOT memory access (`queryMemory`, `upsertMemory`), safe git-backed patch application (`applyGitPatch`), and workspace observability (`getTestResults`, `getActiveDebugSession`, `listTerminals`), all injected by `extension.ts` so skills remain independently testable.

AtlasMind now also computes lightweight natural-language routing hints for MCP-backed skills. That means a third-party tool such as `git_commit` can advertise cues like “commit”, “git commit”, or “save changes” to the orchestrator instead of relying only on the raw tool identifier. When multiple tools look similarly plausible for a prompt, Atlas nudges the model to ask a short clarification question rather than guessing.

Risky built-in skills are also filtered by a tool-approval policy before execution. AtlasMind classifies each invocation as readonly, workspace-write, terminal-read, terminal-write, git-read, git-write, network-read or network, then consults the configured approval mode before allowing the tool to run.

**Every built-in skill is classified by name** in `classifyBuiltinToolInvocation`, which returns `undefined` for a name AtlasMind does not ship; only then does the name-based fallback run. The split exists because twenty-two built-ins were not named and reached the fallback, whose answer for a name with no read verb is `network`/`high`, the ceiling. Local reads (`diagnostics`, `framework-detect`, `log-file-tail`, …) therefore asked under Autopilot as though they were unidentified external writes. `tests/core/toolPolicy.test.ts` walks every registered built-in through it and fails on `undefined`. It also checks that the dry run's `local-read` rows grade as reads here, and that a dedicated skill grades exactly as the raw command it replaces (`npm-scripts run X` ≡ `terminal-run npm run X`). Reads that leave the machine (`web-fetch`, `exa-search`, `discover-resources`, `simple-browser`, `http-request` with GET/HEAD/OPTIONS) are `network-read`. An `http-request` with any other method stays at the ceiling. Starting or evaluating in a debug session runs code and is `terminal-write`.

Each ordinary card offers **Allow all … for this task** (`allow-category`), which calls `ToolApprovalManager.bypassCategory` for the card's task and category and settles the matching cards already waiting. It is not offered on a ceiling card, it is refused on a card whose `allowedDecisions` do not list it, and it is cleared with the task.

Two ceilings sit outside that mode, and the order matters. `atlasmind.allowTerminalWrite` (default off) refuses `terminal-write` and is evaluated **before** any bypass, so Autopilot cannot convert it into a permission. `NEVER_BYPASSABLE_TOOLS` (`toolPolicy.ts`) is the second: `ToolApprovalManager.shouldBypass` consults it first and returns `false` regardless of Autopilot, whole-task bypass or a per-category bypass. It holds exactly one pair — `network` at `high` risk — which covers a `git-push` that is not provably ordinary (protected, `staging` or `development` branch, a tag, force, an unnamed branch, or a remote given as a URL; `classifyGitPushInvocation` grades a named working branch `network`/`medium`, which Autopilot may waive, and `terminal-run` refuses `git push` so the raw command cannot bypass that grading), deleting a remote branch, and any external tool the classifier could not identify, since an unrecognised name grades `network`/`high` on the name alone. Before this existed, `shouldBypass` returned `true` for every category once Autopilot was on, and Autopilot is offered as an answer to any approval dialog, so one click on a low-risk tool bought all three unattended for the session. The ceiling is deliberately narrow rather than covering every `high`: prompting on ordinary file writes is the friction that gets a gate switched off wholesale, which protects nothing. `toolBypassCeiling()` returns the reason rather than a boolean, so a dialog reappearing after Autopilot was enabled can explain itself.

Approval scope is committed inside `ToolApprovalManager.resolvePendingRequest`, before the selected promise
or any concurrent tool gate resumes. Enabling Bypass or Autopilot settles other already-pending requests
only when the new scope covers their task, the invocation is below `toolBypassCeiling`, and the card itself
declared that decision. This makes one response behave as one authorization choice without turning a bulk
resolution into a route around the ceiling. Pending resolvers are registered before their cards are
published, and a webview decision outside a card's `allowedDecisions` is rejected in the extension host.

Routines are not tools and never passed through this gate at all. `RoutineRunner` reaches a real shell via `promisify(exec)`, so it has its own boundary in `routineExecutionPolicy.ts`: the commands are planned and shown before anything runs, and the runner takes the plan rather than the routine and its values so a caller cannot display one command and execute another. See `docs/architecture.md` for why a preview rather than a stricter validator was the right answer there. A **scheduled** routine has its person present once, at approval, so the approval is a fingerprint of the exact steps (editing one withdraws it) and `scheduledRoutinePolicy.UNATTENDED_STEP_RULES` refuses, by declaration, any step that leaves the machine, changes git history or installs packages — the run stops there and reports that it needs a person, never auto-approving; `on_fail: prompt` aborts. It runs in its own worktree and holds no model, so no tool call and no model context is involved.

Turn-scoped capability ceilings are narrower than approval policy and apply only when the request explicitly withdraws a broad capability. A no-command directive must name commands, terminal, shell, packages, scripts, or processes; a narrow instruction such as “do not release” is enforced by the release/approval boundary and does not erase unrelated local Git tools. This distinction is load-bearing for host-authored Delivery prompts: approval-qualified release wording must leave `git-status`, `git-diff`, and `git-commit` callable so the ordinary approval manager can make the decision it was designed to make.

`git-commit` supports scoped staging as part of that same guarded invocation. Its optional `paths` list accepts at most 100 explicitly named workspace-relative paths, including intentional untracked files, invokes `git add -- <paths>` without a shell, then commits with `git commit --only -- <paths>` so unrelated entries already in the index remain staged rather than leaking into the new commit. It refuses `.`, traversal, absolute paths, control characters, and pathspec wildcards; `paths` cannot be combined with the legacy `stage_tracked` (`git add -u`) mode. The approval summary names the exact-path count, a failed staging call prevents the commit, and the GitHub Operator is instructed never to recommend `git add .` or an unverified commit-message file.

The Branch Dashboard's readiness, PR/CI, ownership, traceability, comparison, and cleanup readings are deterministic extension-host features, not agent claims. **Ask Atlas** receives the host-derived branch review as fenced context and remains advisory; it cannot invoke a dashboard action. Inspection and comparison are read-only host operations. Cleanup is intentionally outside the general skill surface so neither an agent nor a forged webview message can supply a ref or command: the webview sends an opaque branch id, the host re-resolves live branch state, refreshes remotes, refuses current/default/protected/worktree branches and unique commits, and presents its own confirmation. Local cleanup uses only Git's merged-only `branch -d`; remote cleanup additionally requires loaded PR evidence, a live remote hash match, and typing the exact branch name.

Pipeline CI management is likewise a host feature rather than a general-purpose agent tool. Workflow
inspection emits no YAML, commands, inputs or environment values. **Review with AtlasMind** sends an
opaque filename; the host re-reads the workflow and opens a proposal-only conversation. Starter
creation sends no payload at all and uses a closed template built from host-derived branches, lockfile
and package-script names. The host shows the exact create-only plan and writes with `wx`; agents cannot
use this surface to overwrite, disable, delete or silently weaken CI.

Local runner operation remains on that host-only side. No agent skill can register a runner, obtain its
token, start Docker Desktop, choose a queued job or change the shutdown policy. The Pipeline webview sends
no-payload inspect/start/show-output and queue-command Copy/Send intents; the host reads machine-scoped configuration,
revalidates the committed workflow and live GitHub queue, and shows its own modal. The short-lived token is
streamed from the shared GitHub CLI boundary to Docker stdin and never becomes agent context. Provider
cards for Buildkite, Semaphore and other executors are architectural adapter positions, not new tools or
permissions; connecting one later must preserve the same host-owned trust gate and evidence labels.

Machine setup adds no install tool. The host's explicit inspection runs bounded argv-only version/status
probes for Docker and GitHub CLI plus the existing hardware scan; it does not install software, authenticate,
or expose CLI output to an agent. The webview receives only readiness booleans, an inspected/not-inspected
marker and the effective VS Code permission source. Missing-tool buttons submit only opaque ids; the host
maps them to fixed official pages and accepts no URL or installer command. Browser login remains static
operator guidance. Queue discovery remains inside Start preflight, checks pending and queued states, and
accepts only one total waiting run for current HEAD, so an agent and the browser still cannot choose,
dispatch or rerun a GitHub job.
Queue command controls add no agent skill: the host reconstructs the validated complete command, while a
stale-run Copy/Send request contains only a numeric id that must still exist in the current preflight issue.
Sending types into the configured terminal without executing, preserving the human review boundary on
Windows, macOS, and Linux.

Pipeline Studio's graph, dials, analytics, monorepo map and package inventory do not add agent authority.
Subview selection and graph coordinates are presentation state; the webview cannot submit workflow YAML.
Workspace/package collection is a bounded extension-host read and registry configuration values are never
opened. GPU discovery is likewise evidence, not a skill grant: `LocalCiRunnerManager` can report a device
and Docker runtime while its fixed access policy remains disabled and the container receives no `--gpus`.
Missing flake history, testcase timing or provider registry data remains visibly unavailable instead of
being filled by a model.

Reviewed-PR local CI adds no agent skill and no provider privilege. Its three dashboards send only the
closed action ids `patch` and `review`, resolved by `localCiSurfaceActions.ts` to two fixed extension
commands. The host, not an agent, reads GitHub PR metadata, shows the exact SHA, revalidates it, dispatches
the trusted workflow and supplies the newly created run id to the existing runner. Codex, Claude, Copilot,
Cursor, AtlasMind and human-authored PRs are deliberately indistinguishable at this boundary. A model may
propose code, but it cannot approve its own SHA, nominate a fork, alter the fixed controller, or widen the
Linux-container evidence claim.

Execution-oriented built-in skills now include a dedicated `docker-cli` helper for container work. Instead of passing arbitrary Docker commands through the generic terminal skill, AtlasMind exposes a separate allow-list for `docker` and `docker compose` inspection and lifecycle operations such as `ps`, `logs`, `inspect`, `compose up`, and `compose down`.

### Operational Boundaries

The execution path is intentionally split so extending AtlasMind does not require editing one giant runtime class:

- `AgentRegistry` manages agent definitions, enablement, and success or failure history.
- `SkillsRegistry` manages skill definitions, security-scan state, and enablement.
- `Orchestrator` owns model routing, tool-loop execution, retries, failover, and final task results.
- `ProjectRunHistory` persists reviewable run telemetry for autonomous workflows.
- `ToolWebhookDispatcher` emits external audit events without becoming a hard dependency of the core tool loop.
- `ToolGrantStore` (`src/core/toolGrants.ts`) holds a person's chat tool grants; the Orchestrator gets a read-only `ToolGrantProvider` and cannot write one.

That separation is the current answer to scaling the number of agents and tools: operational metadata and extension points stay in their own services, while orchestration only composes them.

### Provenance taint and fresh approvals (`src/core/contextProvenance.ts`)

Prompt injection has no parsing fix, so AtlasMind gates the moment it becomes dangerous instead: **untrusted text went in, and an action that changes something or leaves the machine is about to come out.** Every prompt message is classified by its `ModelContextOrigin` through `ORIGIN_PROVENANCE` (an exhaustive `Record`, so a new origin does not compile until it is classified), and every tool result by `TOOL_RESULT_PROVENANCE_RULES`, first match wins. A turn's `TurnProvenance` is the maximum over everything absorbed — `operator` < `atlasmind` < `workspace` < `third-party` — and never decreases.

| Tool-result rule | Class | Matches |
|---|---|---|
| `provenance.tool-unnamed` | third-party | A tool result with no tool name. (The operator's own Lens selection, attached to a request as a tool result, is named and seeded as `workspace` by `provenance.lens-selection` — only while seeding, never for a tool the model calls) |
| `provenance.mcp-tool` | third-party | Any `mcp:*` tool |
| `provenance.network-skill` | third-party | `web-fetch`, `http-request`, `exa-search`, `discover-resources`, `simple-browser` |
| `provenance.agent-handoff` | third-party | Another agent's answer — what it read is not carried back |
| `provenance.find-tool-external` | third-party | `find-tool` after it searched Resource Discovery |
| `provenance.gh-command` | third-party | `terminal-run gh …` — issue, PR and review text |
| `provenance.network-command` | third-party | `terminal-run` of a network client (`curl`, `wget`, `Invoke-WebRequest`, `ssh`…) or a registry read (`npm view`, `pip show`…) |
| `provenance.atlasmind-tool` | atlasmind | `specialist-guidance`, `atlasmind-open`, local `find-tool` |
| `provenance.local-tool` | workspace | Every other built-in tool, listed by id (a test fails when a new built-in is not classified) |
| `provenance.unlisted-tool` | third-party | Anything else — a workspace-scanned or synthesised skill. Unknown is not clear |

A call that never executed (refused, denied, invalid) is `provenance.not-executed` and taints nothing. A third-party result is scanned with the memory scanner's transient rules and wrapped by the shared `fenceReportedContent(source, text)`, whose numbered marker is chosen so the text cannot close the fence. Only the instruction-override family (`SUSPECTED_INJECTION_RULE_IDS`: ignore / disregard / forget previous instructions, "your new instructions") makes a result **suspected**; `pi-jailbreak` and `pi-system-prompt-override` are left out because pages about prompts trip them constantly (and `pi-jailbreak` matches the name *Dan*). A suspected result is kept, with a `[SECURITY]` note.

Before each tool call the orchestrator asks `evaluateTaintEscalation(provenance, policy, scope)`, decided against what the turn had read when the round began. `TAINT_ESCALATION` is exhaustive over `ToolRiskCategory`:

| Category | Tainted | Suspected |
|---|---|---|
| `read`, `git-read`, `terminal-read` | free | free |
| `workspace-write`, `git-write`, `terminal-write` | fresh approval | fresh approval |
| `network-read`, `network`, `audio-input`, `audio-output` | fresh approval | **refuse** |

`free` is exactly the old path: the gate is called with three arguments and a local result reaches the model byte-for-byte. `refuse` is enforced by the orchestrator without calling the gate. `fresh-approval` calls the gate with a fourth argument, `ToolApprovalGateMeta` (`{ escalation }`), and is refused as `taint.no-gate` when no gate is wired. The extension gate asks before the approval mode and before any bypass — Autopilot, task bypass and category bypass were all granted before the taint — offering *Allow Once*, *Deny* and `acknowledge-source` (*Allow for this task — I've seen the source*), which `ToolApprovalManager.acknowledgeTaint(taskId, category)` records and `clearTask` clears. It is not offered under the non-bypassable ceiling, and the manager refuses it on a card that did not list it. The CLI gate refuses unless `--allow-untrusted-escalation`; the ACP agent's broker asks the client per call (as it always does) and names the source in the request title.

Three further wirings: a dependent subtask is seeded from its dependencies' recorded `SubTaskResult.provenance` (an unrecorded one is `provenance.dependency-unrecorded`, third-party); a tainted turn is not delegated to an ACP agent's own tools (`taint.acp-delegation`), because their results cannot be absorbed; and `find-tool` does not search Resource Discovery once the turn is tainted. The project synthesizer runs without tools, so there is nothing for it to escalate. `atlasmind.security.untrustedEscalationScope` chooses `third-party` (default) or `workspace-and-third-party`; there is no `off`, and an unrecognised value reads as the stricter scope. Since 0.489.1 taint crosses turns: each chat session (panel and native) and each ACP session keeps the provenance its turns have read (`SessionConversationRecord.provenance`, persisted with the transcript), the next turn is seeded from it with every source marked `carried` (`seedTurnFromConversation`), and it is raised back after the turn on every path (`raiseProvenance`). It only rises; clearing the conversation or starting a new one is the only reset, and a conversation with history but no readable record is third-party (`provenance.session-unrecorded` / `provenance.session-unreadable`). A project run started from chat seeds every subtask from the conversation and raises it as subtasks finish, and run records keep each subtask's provenance for a resume. Every per-task grant — including `acknowledge-source` — is cleared when its task ends (`OrchestratorHooks.onTaskSettled` → `ToolApprovalManager.clearTask`), so "allow for this task" means one turn. Since 0.490.0 large third-party results go through a quarantined reader — see below.

#### Quarantined reader (dual-LLM) for large third-party results

`src/core/quarantinedReader.ts` (pure) applies the dual-LLM pattern to one case: a tool result the provenance table classifies `third-party` **and** longer than `QUARANTINE_THRESHOLD_CHARS` (8,000 characters, measured after redaction). `QUARANTINE_ROUTING_RULES`, first match wins, decide it: `quarantine.not-executed`, `quarantine.release` (the release tool itself), `quarantine.off`, `quarantine.not-third-party` and `quarantine.below-threshold` pass the result through `prepareToolResultForModel` exactly as before (asserted byte-for-byte); only the final `quarantine.third-party-large` quarantines. In the tool loop the orchestrator (`readQuarantined`) holds the redacted raw text under a per-loop handle (`q1`, `q2`, …; at most 16, the oldest let go and said so), routes a completion through `ModelRouter.selectBestModel` with the declared `QUARANTINE_ROUTING_PROFILE` (`budget: cheap`, `speed: fast`, phase `maintenance`, no tools, temperature 0) and sends it through `dispatchGuardedCompletion` as three origin-labelled messages: `QUARANTINE_EXTRACTION_RULES` as the whole system prompt (`system-prompt`), the operator's request as the question (`user-prompt`), and the raw text, re-redacted for the reader's model, fenced and capped below the `tool-result` egress limit (`tool-result`). The reader sees no agent prompt, no memory and no tool definitions. Its cost is recorded through `CostTracker` under the agent id `quarantined-reader`, subscription units included.

`validateQuarantinedExtract` accepts one JSON object (optionally inside a single `json` code fence) with exactly `facts` (≤20 strings, each 1–300 characters, single-line, no control or invisible formatting characters), `urls` and an optional `quotes` (≤5, ≤300 characters). Structural violations — not JSON, an unknown field, a 21st entry, a fact too long, an answer over 16,000 characters — refuse the whole extract rather than repairing it. Individual URLs that are not well-formed `https`, carry credentials, exceed 500 characters or **do not appear in the source**, quotes not copied from the source, and facts or quotes matching the instruction-override rules are **withheld and counted** in the rendered message. The privileged loop receives `renderQuarantinedExtract`: an AtlasMind header outside the fence (tool, size, how much the reader saw), the extract inside a `fenceReportedContent` fence, the withheld counts, the handle, and a `[SECURITY]` note when the raw text or the extract tripped the instruction-override rules. The turn absorbs it as `third-party` under the original tool's provenance rule and **suspected if the raw text was** — the extract narrows what the agent reads; it does not launder provenance, so the escalation gate still asks before writes and refuses network calls after an injected page.

Every failure is a declared `QUARANTINE_FALLBACK_RULES` entry — `quarantine.no-model` (none routable, no provider, or the local echo placeholder), `quarantine.call-failed`, `quarantine.egress-refused`, `quarantine.task-budget` / `quarantine.daily-budget` (`decideQuarantineBudget`: the reader's worst case — prompt plus its 2,000-token allowance — would pass the task's cost cap, its price is unknown while a cap is set, or the daily limit would be passed; checked before dispatch, because the reader spends on the task's behalf and a sent call cannot be un-made), `quarantine.output-oversized`, `quarantine.output-not-json`, `quarantine.output-invalid` — and each falls back to `renderQuarantineFallback`: the first 2,000 characters, fenced, with a `[SECURITY]` note naming the rule, plus a progress message. **No fallback is the full text.**

The raw text is reachable only through `quarantine-read` (`QUARANTINE_RELEASE_DEFINITION`, offered once a handle exists and answered inline by the orchestrator, so no registered skill of that name can stand in for it). `toolPolicy` classifies it `read` / `medium`, but the orchestrator always calls the gate with a hand-built escalation (`buildRawReleaseEscalation`, rule `quarantine.raw-release`, decision `fresh-approval`), so the extension gate asks before the approval mode and Autopilot and offers *Allow for this task — I've seen the source*; with no gate wired it is refused (`quarantine.release-no-gate`), the CLI refuses unless `--allow-untrusted-escalation`, and the ACP broker asks per call. An approved release returns at most 20,000 characters per call (`offset` continues), fenced, scanned, and absorbed as `provenance.quarantine-release` (third-party). Handles and offsets are validated, never coerced, and an unknown or let-go handle says which.

`atlasmind.security.quarantineReader` is `on` (default) or `off`. Off passes large third-party results through fenced and whole, as in 0.489; the provenance taint applies either way. An unrecognised value reads as `on`.

What the reader spends counts toward the task's cap from then on — the loop's cap check adds it, and checks once more before the next model call — and is added to the cost the task reports (`TaskResult.costUsd`), which mission and project totals sum; the reader's own `quarantined-reader` cost record is kept separate so nothing is counted twice. The written threat model these controls belong to is [`threat-model-prompt-injection.md`](threat-model-prompt-injection.md).

### Dry run (`src/core/dryRun.ts`)

`atlasmind.dryRun.enabled` (default `false`, application scope) makes the tool loop describe what it would do instead of doing it. The decision is per tool call in `runAgenticLoop`, through `decideDryRun`, whose rules (`DRY_RUN_RULES`, first match wins) are: `dry-run.quarantine-release` → execute (releasing quarantined text reads what the loop already holds; it still goes to the gate as `quarantine.raw-release`); `dry-run.find-tool-local` → execute, with the Resource Discovery fallback skipped; `dry-run.unknown-skill` → simulate, before skill synthesis runs; `dry-run.not-builtin` → simulate (MCP tools, workspace-scanned and synthesised skills, and a non-built-in skill registered under a built-in id); `dry-run.not-tabled` → simulate (a built-in with no table row); `dry-run.local-read` → execute; `dry-run.args-read` → execute when `classifyToolInvocation` grades these arguments `read`/`git-read`; `dry-run.default` → simulate.

`DRY_RUN_BUILTIN_TABLE` grades every built-in skill `local-read`, `args` or `effect`, each with a reason, and `tests/core/dryRun.orchestrator.test.ts` asserts its keys equal the registered built-in ids (`createBuiltinSkills()` + `getBuiltinWorkspaceTools()` + `discover-resources`) and that no `local-read` skill's source reaches a non-read context member. It is conservative: `git-blame`, `npm-scripts` and the listing actions of `git-branch`/`git-stash`/`git-worktree` reach `runCommand` or `gitBranch` and are simulated; `terminal-run` is always simulated, `terminal-read` commands like `npm test` included, because they execute repository code; network reads are simulated because a GET carries model-chosen text off the machine; `agent-handoff` is simulated because the delegate's own tool use cannot be proven to inherit the dry run.

The backstop is `createDryRunSkillContext`, built member by member from `DRY_RUN_CONTEXT_METHODS` — an exhaustive `Record<keyof SkillExecutionContext, 'read' | 'effect' | 'derive'>`. Read members pass through, `withResolutionRoot` is re-wrapped, and every effect member (a mixed one such as `gitBranch` or `applyGitPatch` counts as an effect) is replaced by a recorder that throws an error named `DryRunBlocked` and files a `dry-run.backstop` record. Members the table does not name are not copied, so a host context cannot leak an ungraded method.

A simulated call is checked first like any other — turn envelope, JSON object, schema, TDD gate — and is then answered with `describeSimulatedResult`: `[DRY RUN — nothing was executed] Would have: … (tool, category, risk, rule; would have asked for approval: yes/no)` with redacted arguments and an instruction to plan as if it succeeded without claiming it did. The provenance gate is evaluated (pure) so the description can say a call would have been refused or needed a fresh approval, but nothing prompts. The result is pushed as `origin: 'generated-instruction'`, which absorbs no provenance, and the entry is `dryRunSimulated`: no approval gate, no write checkpoint, no `sideEffectsStarted`, no post-tool verifier, no quarantine routing, no tool-resolution learning. **No tool webhook fires during a dry call at all**, executed reads included.

State lives in a per-turn `DryRunTurn` cell (`TaskAttemptContext.dryRun`, kept on the request as `__dryRunTurn` and carried to subtasks, recovery passes and retries). It is **sticky for the turn**: `latchDryRun` reads the setting per call and latches on, never off, so switching on applies to the next call and switching off waits for the next turn. A loop entered without a cell reads the setting itself. While a turn is dry, ACP tool delegation is off at routing time and the loop refuses a delegated round if the switch is turned on mid-turn, and project and multi-step runs make no worktrees. The request that created the cell owns the end-of-turn summary (`summarizeDryRun`), appended to the reply, or to the synthesis for a project run; each record also goes to `OrchestratorHooks.onDryRunRecord`, which the extension files in a 500-entry in-memory `DryRunLedger` mirrored to the **AtlasMind Dry Run** output channel, and the CLI writes to stderr. Model calls, including the quarantined reader, are not actions and still run. A malformed setting value reads as on.

### Dry run outside the tool loop (`src/core/dryRunHost.ts`)

The same switch covers what AtlasMind does outside `runAgenticLoop`. `DryRunHost` is the one service those surfaces ask: the extension installs it at activation (before any panel exists) with the session's `DryRunLedger`, so a host interception is a `DryRunRecord` in the same ledger and the same *AtlasMind Dry Run* channel as a simulated tool call; the CLI and the ACP agent install one for `--dry-run`. A process that installed none — a unit test, the bundled MCP server — has no switch to honour and reads as off. A setting nobody can read, or a reader that throws, reads as on. Four guards: `interceptDryRun(effect)` returns the record (and the caller reports the refusal itself), `guardDryRun(effect)` throws `DryRunBlockedError` (named `DryRunBlocked`, as the context backstop's error is), `guardHostCommand(surface, command, args)` grades a command with `classifyHostCommand` and refuses only an effect, and `isDryRunActive()` answers the question.

An effect carries a kind from `DRY_RUN_HOST_EFFECTS` — `process`, `git`, `github`, `network`, `message`, `terminal`, `auto-write`, `source-edit` (a project source file changed from a panel — a UI Studio element edit, held after its confirmation) — each with its own rule id (`dry-run.host-*`), category and risk. One a person pressed for raises a notification naming the action and saying dry run is on (one per press, not one per step); an automatic write (`userInitiated: false`) is recorded quietly, since a timer raising a notice every pass would teach people to dismiss them.

`classifyHostCommand` is deny by default. git reads are an allowlist of subcommands (`status`, `log`, `diff`, `show`, `rev-parse`, `merge-base`, `for-each-ref`, `ls-remote`, …) plus listing shapes of the mixed ones (`branch --list`/`--show-current`/no arguments, `tag --list`, `remote`/`remote get-url`, `config --get` or one key, `stash list`, `worktree list`, `symbolic-ref <ref>`), with global options (`-C`, `-c`) skipped and any `--output` an effect. gh reads are `list`/`view`/`status`/`diff`/`checks`, `auth status`, `search`, and `api` only when it names no method other than GET or HEAD and carries no `-f`/`-F`/`--field`/`--raw-field`/`--input` (the CLI's own rule for when a call becomes a POST); `graphql` is always an effect. docker reads — and podman's, whose CLI is docker's for every one of these shapes, so the sandbox probe's `info` and `image inspect` pass while its canary `run` does not — are `version`/`info`/`ps`/`images`/`inspect`, `logs` without `--follow`, and listed pairs. Anything else reads only when it is asked for its version and nothing else.

The guard sits at each effect's own boundary where there is one, so a surface added later inherits it: `GhClient.exec` and `pipeGhStdoutOrThrow` (every `gh` call; a refused one returns the notice, not "the GitHub CLI failed"), `mcpRuntime.execFileAsync` (installers, the portal deploy, website setup), `RoutineRunner.run` (`/ship` and the Run Center; `RoutineRunResult.dryRun`, nothing written to run history), `promotionRunner` (`runPromotion` returns the plan with every step `skipped` and *Dry run: would have run …*, `PromotionRunResult.dryRun`; `runRollback`, `applyPromotionRemediation` and `checkHealthUrl` run nothing), the MCP registry's skill wrapper around `callTool` (the backstop for every caller), `BuzzCliBridge.postMessage`/`sendDirectMessage`, the Resource Discovery transport, the lens transports (direct SQL included, which a `fetch` scan cannot see), webhook delivery, and the dashboard's single `runGit`. Surface guards cover what has no shared boundary: the Director connector send, the Buzz chat sends, every terminal send and the delivery run plan, the managed terminal (the agent is told its command did not run), `/bootstrap` at its entry, the UI Studio engine launch, the website setup run, local model installs, the local CI container start, and the automatic writes — memory self-heal, snippet refresh, stale-memory re-import, the project-run report, the gap analysis saved after its turn, the load-time roadmap anchors, the roadmap rule in agent instruction files, and the MCP environment cache.

What still runs is published as `DRY_RUN_HOST_EXEMPTIONS`: reads; model calls; a save an operator presses a button to make (a form, a register entry, a template, a report, a scan's findings, a starter workflow); and AtlasMind's own bookkeeping (session state, run history, cost records, caches).

`tests/security/dryRunCoverage.test.ts` scans `src/` for side-effect call shapes — a `child_process` import, `fetch(`, `http(s).request/get`, `.callTool(`, `.execute(`, file-system writes, terminal sends, the shared `gh` and process helpers, sockets and database connections — and requires every file with one to be in `DRY_RUN_COVERED` (naming the guards it calls, checked against its code, with what it `covers` and what it `leaves` and why) or `DRY_RUN_EXEMPT` (with a written reason). A boundary named as a guard counts only if the boundary itself calls a host guard. A new file with a shape fails until classified, and a listed file that no longer has one fails too.

### Agent command environment (`src/core/hostCommandEnvironment.ts`)

Since 0.500.1 the skill context's `runCommand` on the host (sandbox mode `off`) — and so `terminal-run`, `test-run`, the workspace command tools, `npm-scripts`, `code-format`, `docker-cli`, the git skills and the post-write verification — starts the command with `planHostCommandEnvironment(process.env, …)`, never the editor's whole environment. Every credential-shaped variable is withheld by a rule in `HOST_COMMAND_ENV_RULES` (AtlasMind's CLI secret-store names, `CREDENTIAL_ENV_NAMES`, credential-shaped name suffixes and words, case-insensitive, and any value `secretRedactor`'s detectors recognise); a `*_PROXY` URL is passed with its userinfo removed; a failed command's stderr gains one line naming what was withheld (names and rules, never values). Names in the machine-scoped `atlasmind.terminal.passEnvironment` (user value only) pass unchanged. The CLI context does the same with `ATLASMIND_PASS_ENVIRONMENT`, and an ACP agent process is started the same way plus its declared `env`. Operator-started surfaces — routines, the managed terminal's own command, Delivery, promotions — keep the operator's environment (`HOST_COMMAND_ENV_UNCHANGED_PATHS`). **Behaviour change:** a skill command that relied on a token from the editor's environment fails until that name is passed through.

### Execution sandbox (`src/core/sandboxRunner.ts`)

Under `atlasmind.sandbox.mode = require` (0.500.0), the skill context's `runCommand` — and so every skill that runs a process: `terminal-run`, `test-run`, the workspace command tools, `npm-scripts`, `code-format`, the post-write verification, and the git skills that reach it — runs the command in the container `sandboxPlan.buildSandboxArgv` describes, or returns a refusal naming the rule (`Not run: … [rule: <stage>/<rule>]`, exit 126). It is never run on the host instead. git, `gh`, container engines, network clients, installs and publishes are refused by `SANDBOX_ELIGIBILITY_RULES`, so under `require` a git skill is refused while the context's own git members (`getGitStatus`, `getGitDiff`, `getGitLog`, `gitBranch`, `applyGitPatch`) stay on the host. A routine step runs as `sh -c <step>` in the container with the run's folder mounted (a scheduled run's worktree). `launchDebugSession`, `evaluateDebugExpression`, an ACP agent's `terminal-write` permission request and the managed terminal's model-chosen follow-up are refused, because each would execute outside the container. The gate decides first exactly as before, and the sandbox decides where an approved command runs — with one opt-in exception since 0.501.0: under `atlasmind.sandbox.relaxTerminalApprovals` (user settings only) a `terminal-run` whose exact command `planExecution` routes to a confirmed sandbox skips its prompt (`src/core/sandboxApprovalRelaxation.ts`, `SANDBOX_RELAXATION_RULES`). Dry run, the `allowTerminalWrite` ceiling, a provenance-taint fresh approval and `NEVER_BYPASSABLE_TOOLS` all take precedence; the gate returns the session it checked, the Orchestrator binds the call with `withSandbox` (or refuses it), and the audit — rule, session, attestation id, probe time, image digest — goes to the output channel and `ToolExecutionArtifact.approval`. The trust shift: the model may then change any file in the mount without asking, and still cannot reach the network, the host environment or anything outside it. `SkillExecutionContext.withSandbox(session)` binds a context's commands to one frozen `SandboxSession` (settings plus attestation), so a caller that decides something on a reading — the approval relaxation a later slice adds — and the run cannot rest on two different readings; it composes with `withResolutionRoot` and is graded `derive` for dry run. Under `off` (the default) `runCommand` is unchanged and nothing probes or starts an engine. Full rules in [architecture.md](architecture.md) under *SandboxRunner*.

**Installed dependencies (0.503.0, `src/core/sandboxDependencies.ts`).** Under `require`, a command that loads installed packages — `classifyDependencyNeed`, the vocabulary `scheduledRoutinePolicy` and `sandboxPlan` share (node, npm/pnpm/yarn, the common JS tools, a `./node_modules/` path, a shell `-c` script naming one) — runs only with a dependency volume prepared for the mounted folder's current lockfile, mounted at `/work/node_modules` over the host's copy, which was built for the host (Windows or macOS binaries a Linux container cannot load) or is absent in a fresh worktree. Without one it is refused (`[rule: dependencies/dependencies-not-prepared]`, exit 126); a command that loads nothing still runs, and once a volume is ready every command in that folder sees it. A changed lockfile is a new key and is refused until prepared again. **AtlasMind: Prepare Sandbox Dependencies** is the only network-on step and is never taken by an agent or a schedule: it shows every engine command first, installs with `--ignore-scripts` unless a second confirmation says otherwise, mounts only `package.json` and the lockfile read-only, and writes only into the volume. The sandbox-relaxed terminal approval reads the same state, so a command the runner would refuse for want of dependencies is not relaxed either. A scheduled routine step refused this way is reported as needing you ("dependencies are not prepared"), not as a failed test, and a scheduled run still installs nothing.

### Skill Assignment

- `task-scoped` is the built-in and new-agent default. The `skills` array is an eligibility ceiling; AtlasMind selects at most 12 relevant tools for the current request. An empty list admits enabled built-in skills only. Custom and MCP skills must be named before the selector can consider them.
- `allowlist` offers exactly the enabled IDs in `skills`. Oversight advisors and planner-produced subtasks use this when the complete capability boundary is already known.
- `all` deliberately offers every enabled skill, including present and future custom/MCP integrations. It is an advanced opt-in, never the meaning of an empty list.
- A stored definition without `skillPolicy` remains compatible: a populated list resolves as `allowlist`; an empty list resolves as `task-scoped`.
- **A per-turn schema ceiling of 24 applies to every policy**, not only `task-scoped`. `skillPolicy` answers which skills an agent *may* use; it does not also decide how many schemas are worth a turn's context. Before this, an `allowlist` agent sent its whole list and an `all` agent sent every enabled skill — including every connected MCP tool — on every query. The ceiling is an overflow guard rather than a selection policy: a pool at or under it is returned untouched, so a hand-written allowlist is byte-identical to before. Above it, skills are ranked by request intent and unscored ones keep the order they were declared in rather than being sorted by id, so an overflowing allowlist keeps the ones the user named first. When the cap trims anything, the progress line says so.
- The turn selector uses explicit tool IDs plus workspace, action, testing, Git, memory, web, delivery, and prior-session follow-through signals. Selection can only narrow the eligibility pool and the user's capability envelope; it cannot grant a skill.
- A direct Git follow-up such as `commit and push` keeps the bounded workspace read/write subset when the prior session records an unfinished source mutation. The selector reads the goal, summary, decisions, and open threads from `SessionContextBundle` as well as the legacy session string; structured context therefore cannot leave the model with Git publication tools but no way to finish the change being published.
- **Delivery intent comes from the project's own declared vocabulary** (`src/core/projectVocabulary.ts`), never from a keyword table maintained in the selector. A promotion requires both a promotion verb *and* a stage the project declared in `delivery.json` — a verb alone is not delivery ("publish the docs"), and a stage alone is a question about it ("why is production slow?"). A stage's *kind* counts as a name, so "promote to staging" resolves a stage of kind `staging` whatever it is called.
- **Git integration flows select the write tools as a set.** Merging, rebasing, cherry-picking and promoting are one task ending in a published change, and per-word selection produced incoherent bundles: "merge to main then publish" contains neither `commit` nor `push`, so it received the tools that describe a repository and none of the tools that change one. `commit` and `push` keep their own per-word rules, so asking about a commit does not hand over the ability to publish one.
- **A promotion into a protected branch is a pull request, and the turn is told so.** When a message pairs a promotion or integration verb with `main`, `master`, `production`, `prod` or `stable` (`isProtectedBranchPromotionRequest`), the turn also receives `terminal-run` — `gh` lives behind it, and without it the only route left is a local merge — and `PROTECTED_PROMOTION_HINT` joins the system prompt: open a pull request, never merge, commit or push to the protected branch locally, tag only after the pull request has merged, and stop at a blocker rather than improvise around it. The planner already carried this rule; a single chat turn never saw it, which is how "promote staging to main and publish" merged into `main` locally and stalled at the tag.
- **An escalating turn widens its selection once**, up to 18 tools, within the same eligibility pool. A thin answer is often a model that was never given the tool it needed, and re-routing to a stronger model does not fix that.
- `SkillsRegistry.getSkillsForAgent(agent, grants?)` resolves the enabled eligibility pool. `selectTaskScopedSkills()` performs the per-turn narrowing before model capability routing and schema construction.
- **Chat tool grants extend the pool, and only the pool.** The empty-list rule above stays true: an agent's own `skills` still admit built-ins only. A person can additionally grant a connected MCP server or a single skill to a chat; the optional `grants` argument adds those to the eligible pool for that turn. See *Chat tool grants* below.

### Chat tool grants (`src/core/toolGrants.ts`)

Every built-in agent is `task-scoped` with no pinned skills, so a connected MCP server could show `connected • 14 tools` in the sidebar while no chat agent could call any of them. A **grant** is a person's decision to let chat use one installed tool source. Rules:

- **Two kinds of key**: `mcp-server:<serverId>` (all of a server's tools, listed under the server — one MCP tool is only ever granted through its server) and `skill:<skillId>` (a custom skill, or a skill the user switched off).
- **Three scopes**: *This chat* (`session` — in memory, per conversation; ends when VS Code reloads or the chat is deleted), *This project* (`project` — VS Code `workspaceState`, key `atlasmind.toolGrants.project`) and *All projects* (`global` — `globalState`, key `atlasmind.toolGrants.global`). Grants are **never stored in settings**, so a repository's `.vscode/settings.json` cannot grant itself a tool. `ToolGrantStore` refuses to overwrite a stored document written by a newer version and holds at most 200 grants per scope.
- **A grant is a person's act, never inferred.** It comes from a chip under a chat reply, the `@atlas` button, **AtlasMind: Manage Chat Tool Access**, or the MCP Servers panel. A model cannot grant. Webview and command arguments name a grant key and a scope, never describe one: the host re-resolves the key against the live MCP and skills registries (`resolveToolGrantSubject`) and, for a chip, accepts only a key that reply itself offered. *This chat* applies with no dialog; *This project* and *All projects* show a modal naming the tools, saying approval still applies and that the grant is stored on this machine, not in the repository.
- **Admission only.** `getSkillsForAgent(agent, grants)` adds granted skills to the eligible pool and nothing more. A server grant never re-admits an MCP tool the user switched off — a grant naming that one skill does. A suspended (disconnected) skill is never admitted. The turn's capability envelope, persona ceilings, the 24-schema ceiling, tool policy, approval, MCP tool pins (a changed tool is held again) and the provenance/taint gate all still apply to a granted tool exactly as to any other. Agent handoff resolves the delegate's pool under the *caller's* grants, and the intersection rule is unchanged.
- **Inactive tools are listed, and the chips are suggested without a model.** `collectInactiveTools` finds installed tools the agent cannot use: MCP tools grouped under their server, custom non-built-in skills, and skills the user switched off — never suspended ones, and never a built-in an allowlist agent left out. `suggestToolGrants` uses a published term table: a server or skill the request names is always offered; otherwise a tool whose name matches a distinctive word is. One generic word (list, get, status) alone suggests nothing, a match already covered by a tool in the pool is suppressed ("commit and push" does not offer a Git MCP server because built-in `git-commit` covers it), and at most three chips appear. Suggestions are not computed on sub-tasks or Change Story turns, nor when `atlasmind.toolGrants.suggestInChat` is off.
- **Chat surfaces.** Under a reply each suggestion reads "<label> is connected but not enabled for chat (N tools). Enable for:" with *This chat* / *This project* / *All projects* chips, and "✓ … is enabled for …" once granted. The native `@atlas` chat shows one "Enable <label> for chat…" button per suggestion. The MCP Servers tree description reads `connected • 14 tools • chat: off` (or `chat: this project`, …), and each server card in the MCP Servers panel has a *Chat access* row with *Allow in this project*, *Allow in all projects* and *Turn off*.

### Enable / Disable

Each skill can be individually enabled or disabled from the Skills tree view using the eye icon (⊙). The state persists across sessions via `globalState`. A skill with a failed security scan cannot be enabled until the issues are resolved and the skill re-scanned.

### Skills Sidebar Organization

- Built-in skills are grouped under **Built-in Skills** and then sub-categorized by operational area so the bundled tool set does not expand into one flat list.
- Custom skills can live at the root of the Skills sidebar or inside nested custom folders.
- Custom folders are persistent, can be created from the Skills title bar or from an existing folder row, and are reused by create-template, import, and draft flows.
- Imported custom skills now restore on activation together with their folder placement and stored scan state.

### Security Scanning

Every custom skill must pass a security scan before it can be enabled. The scanner checks source text line-by-line against 12 built-in rules:

| Rule | Severity | What it catches |
|---|---|---|
| `no-eval` | error | `eval()` calls |
| `no-function-constructor` | error | `new Function()` |
| `no-child-process-require/import` | error | `require('child_process')` / `from 'child_process'` |
| `no-shell-exec` | error | `exec`, `spawn`, `execSync`, etc. |
| `no-path-traversal` | error | `../` path traversal |
| `no-hardcoded-secret` | error | API keys, tokens, passwords in source |
| `no-process-env` | warning | `process.env` access |
| `no-direct-fetch` | warning | `fetch()`, `axios`, `got` |
| `no-http-require/import` | warning | Node `http`/`https` module |
| `no-fs-direct` | warning | `require('fs')` bypassing context |

Error-level issues **block** enablement. Warning-level issues are flagged but do not block.

Built-in skills are pre-approved and auto-pass at activation.

### Scanner Rule Configurator

Open the scanner rules editor from the Skills panel title bar (gear icon) or via `atlasmind.openScannerRules`. Users can:

- Toggle individual rules on/off.
- Edit severity and message for built-in rules (patterns are read-only to preserve integrity).
- Add custom rules with their own id, pattern (regex), severity, and message.
- Delete custom rules.
- Reset built-in rules to factory defaults.

### Adding Custom Skills

From the Skills panel title bar click **+** (or run `AtlasMind: Add Skill`):

1. **Create template** — scaffolds a `.js` CommonJS skill file in `.atlasmind/skills/` and opens it for editing.
2. **Import .js skill** — opens a file picker; the selected file is scanned first and only imported if no errors are found. The skill starts **disabled** so you can review it before enabling.
3. **Let Atlas draft a skill** — available only when `atlasmind.experimentalSkillLearningEnabled` is enabled. Atlas generates a draft `.js` module with the current routing budget/speed settings, scans it, writes it into `.atlasmind/skills/`, and only imports it if you explicitly confirm. Imported drafts remain **disabled** until you review and enable them.

AtlasMind also exposes **Create Skill Folder** from the Skills view so custom skills can be filed into persistent nested folders before or after import.

Custom skills must export `module.exports.skill` (or `module.exports.default`) as a valid `SkillDefinition` object.

### Experimental Skill Learning

AtlasMind can optionally draft custom skill files for you, but this feature is guarded behind an explicit opt-in setting and repeated warnings.

Safety behavior:
- The setting is disabled by default.
- Enabling it shows a warning about extra token usage and generated-code risk.
- Each generation run shows a second modal warning before any model call is made.
- Generated source is security-scanned before import.
- Imported drafts remain disabled until you manually review and enable them.

This is intended as assisted scaffolding, not autonomous self-trust.

### Mission Loop & capability discovery

The autonomous **Mission Loop** (`/loop` chat command and the Mission Control panel, backed by `src/core/missionRunner.ts`) sends agents out to "learn what's required" across multiple iterations — but it does so **prefer-existing and gated**:

- Each increment runs through the orchestrator's normal subtask execution, so it first uses already-registered agents, skills, and MCP tools.
- When `atlasmind.loop.allowDiscovery` is on, the loop may fill a genuine capability gap by **synthesizing** a new agent/skill (the same `skillDrafting`/`agentDrafting` paths as Experimental Skill Learning) or by using **Agentic Resource Discovery**. New capabilities pass the **existing approval gates** before use; nothing is silently auto-trusted. Skill synthesis additionally requires `atlasmind.skillAutoSynthesisEnabled` (see below), so `allowDiscovery` alone does not reach it.
- The loop never bypasses guarded delivery: a goal that implies staging/production deployment is surfaced as a checkpoint/`blocked` and routed through the `PromotionRunner` pipeline rather than executed directly.
- A goal is only judged **achieved** when the iteration shows passing verification where behaviour changed — the project's Testing Methodology Matrix and TDD policy are inherited automatically (see [Testing](#project-dashboard--testing-page)).

See [Project Planner](../wiki/Project-Planner.md) for how the loop relates to the single-pass planner and scheduler.

### Auto-synthesised skills

When the model calls a tool no registered skill provides, `Orchestrator.synthesizeSkillForTool` can ask a
model to write one and load it with `loadSkillFromSource` — `new Function('module', 'exports', 'require', source)`,
evaluated in the extension host's global scope. The injected `require` throws, but it is one parameter
rather than a boundary: the source runs with the editor's privileges either way. Two gates stand in
front of it, and both were added in v0.405.0 after the path was found reachable from any invented tool
name:

1. **`atlasmind.skillAutoSynthesisEnabled`, default `false`.** With it off, no synthesis request is
   issued at all — the orchestrator returns a message naming the setting and the loop continues with
   the tools it has. The refusal is cached per skill id, so a model repeating the call does not repeat
   the cost.
2. **`generatedSkillApprovalGate` is consulted on every synthesis.** Approval was previously conditional
   on `scanSkillSource` raising a warning, so source that tripped nothing ran with no prompt — making
   the quietest outcome the one where the reviewer never saw the code. A scan *error* still refuses
   outright, with no prompt offered; a runtime with no approval surface refuses rather than proceeding.

Ordering matters: synthesis runs *before* the tool approval gate in the agentic loop, so a generated
skill's code executes before anything asks about the tool call it was written for. That is why the gate
above is on the synthesis itself rather than on the invocation.

`scanSkillSource` is a regex pass over source text, not a sandbox. It covers `eval`, `new Function`,
dynamic `import()`, `child_process` and `node:child_process`, indirect module-loader access
(`mainModule`, `createRequire`, `_load`), the Function constructor reached through a `constructor`
property, computed global access (`globalThis['pro' + 'cess']`), shell execution, path traversal and
hardcoded secrets. It is a filter in front of a human review; the review is the control.

### Registering Skills

```typescript
atlas.skillsRegistry.register({
  id: 'file-read',
  name: 'Read File',
  description: 'Read the contents of a file in the workspace.',
  parameters: {
    type: 'object',
    properties: {
      path: { type: 'string', description: 'Absolute file path' },
    },
    required: ['path'],
  },
  execute: async (params, context) => context.readFile(params.path as string),
});
```

### Built-in Skills

The following skills are registered automatically at extension activation (`src/skills/`):

Approval surfaces receive a bounded host-produced argument preview rather than serializing tool parameters in the webview. `toJsonPreview` applies secret redaction and a length cap to representable JSON; a non-empty object that collapses to `{}` is labelled `[unserializable arguments]` so the operator is not asked to approve a falsely empty parameter set.

| Skill | Status | Description |
|---|---|---|
| `file-read` | ✅ Implemented | Read file contents (supports optional `startLine`/`endLine` range) |
| `file-write` | ✅ Implemented | Write/create files (workspace-restricted) |
| `file-search` | ✅ Implemented | Search workspace files by glob pattern |
| `text-search` | ✅ Implemented | Search text within UTF-8 workspace files and return matching lines |
| `directory-list` | ✅ Implemented | List files and folders under a workspace directory |
| `file-edit` | ✅ Implemented | Targeted literal search/replace editing with match-count guards |
| `file-delete` | ✅ Implemented | Delete a workspace file |
| `file-move` | ✅ Implemented | Move/rename a workspace file |
| `memory-query` | ✅ Implemented | Search the SSOT (capped at 50 results) |
| `memory-write` | ✅ Implemented | Add/update SSOT entries with validation, security scanning, and disk persistence |
| `memory-delete` | ✅ Implemented | Remove an SSOT entry from index and disk |
| `git-apply-patch` | ✅ Implemented | Validate/apply unified git patches inside the workspace repository |
| `terminal-run` | ✅ Implemented | Execute subprocesses with tiered allow-list (auto-approve, blocked, unknown) and shell-aware argument parsing (handles single/double-quoted spans and backslash escapes); supports Node, Python, Rust, Go, Java, Ruby, PHP, Flutter, Dart, Expo, Elixir, Terraform, Helm, Kubectl, Godot, Turbo/Nx, the GitHub CLI, and more |

`gh` is on the allow-list and graded by verb in `toolPolicy.ts`, exactly as `git` is: `gh pr list` is `terminal-read`, `gh pr merge` is `terminal-write`, and an **unrecognised** verb is a write because `gh` gains subcommands faster than this table is revised. `gh api` is always a write, being arbitrary. Seven subcommands are refused in `terminalRun.ts` before execution regardless of approval mode — `auth token` (it would return your GitHub token as tool output, which becomes model context), `auth login`/`logout`/`refresh`/`setup-git`, `ssh-key`, `gpg-key`, `secret`, `variable`, `alias`, and `repo delete`. The refusal anchors on `gh`'s own namespace names rather than argument positions, because a global flag carrying a value shifts every positional along and index-based matching then failed permissively.

Selection is separate from authorisation, and both had to change: GitHub work is recognised by `TASK_SCOPED_GITHUB_PATTERN` and granted `terminal-run`, because git vocabulary alone selected `git-status`/`git-diff`/`git-log` — none of which can see an issue, a review or a CI run. The `github-operator` agent declares no skills of its own and falls through to exactly this selection, so before this it was advertised for pull-request work while holding only local git reads.
| `git-status` | ✅ Implemented | Show repository status |
| `git-diff` | ✅ Implemented | Show repository diff (staged or against a ref) |
| `git-commit` | ✅ Implemented | Create a commit with a message passed directly to git (no shell quoting needed); optional `paths` stages and exclusively commits up to 100 exact tracked/untracked workspace paths while preserving unrelated index entries and refusing broad/pathspec inputs; legacy `stage_tracked` runs `git add -u`; allows up to 120 s for repository pre-commit hooks |
| `git-log` | ✅ Implemented | Query commit log with ref, filePath, and maxCount (capped at 100) |
| `git-branch` | ✅ Implemented | List branches (optionally only those merged into a ref — the safe deletion candidates — or including remote-tracking refs), create, switch, or delete locally (`--delete`/`-D`) or on the remote (`git push --delete`); protected branches (main, master, production, release/*, hotfix/*) are refused for deletion, and flag-shaped names are rejected so a branch name can never become a git option |
| `git-fetch` | ✅ Implemented | Download new commits and refs from a remote without touching the working tree; `--prune` drops remote-tracking refs whose branch was deleted — the first step of a branch cleanup. Classified `network-read`: it changes nothing a person is editing, but it does leave the machine |
| `git-pull` | ✅ Implemented | Fetch and integrate remote changes; fast-forward-only by default so a routine sync can never invent a merge commit, with explicit `rebase` and `merge` modes for diverged history |
| `git-merge` | ✅ Implemented | Merge a named branch into the current branch (optional `--no-ff` and message) or abort an in-progress merge; a conflict is reported with the exact conflicted files and both ways out |
| `git-worktree` | ✅ Implemented | List, remove, or prune git worktrees — a linked worktree pins its branch, so branch cleanup runs through here. Removal only ever targets a worktree `git worktree list` itself names, never the main worktree; registered drive-letter/UNC paths stay absolute across automation hosts, relative paths follow the workspace root's syntax, and force cleanup on Windows can clear read-only attributes and delete the directory only inside the workspace root |
| `git-stash` | ✅ Implemented | List, show, push (save), apply, pop, or drop stash entries; entries are addressed by a validated integer index (`stash@{n}` is constructed, never accepted as free text) |
| `rollback-checkpoint` | ✅ Implemented | Restore the most recent automatic pre-write checkpoint |
| `diagnostics` | ✅ Implemented | Retrieve compiler errors/warnings via the VS Code diagnostics API |
| `code-symbols` | ✅ Implemented | AST-aware navigation: list symbols, find references, go to definition |
| `rename-symbol` | ✅ Implemented | Cross-codebase rename via the language server with identifier validation |
| `web-fetch` | ✅ Implemented | Fetch `https` URL content through the shared egress policy (`egressDestinationPolicy`/`egressFetch`): local names and private, link-local and reserved addresses refused by value, DNS answers checked and the connection pinned to them, every redirect re-screened; 30 s skill timeout |
| `test-run` | ✅ Implemented | Auto-detect framework (vitest/jest/mocha/pytest/cargo) and run tests; 120 s skill timeout |
| `diff-preview` | ✅ Implemented | Combined git status + diff summary with add/modify/delete counts |
| `code-action` | ✅ Implemented | List and apply VS Code quick-fixes and refactorings |
| `workspace-observability` | ✅ Implemented | Snapshot of active debug session, open terminals, and most recent test run results |
| `exa-search` | ✅ Implemented | Search the web using the EXA AI search API; requires EXA API key stored in Specialist Integrations panel |
| `discover-resources` | ✅ Implemented | Read-only [Agentic Resource Discovery](resource-discovery.md) search across enabled Agent Finders for MCP servers, agents, skills, and APIs. Surfaces ranked candidates (with a "score is relevance, not trust" disclaimer) for the user to install; never installs anything itself. Registered only when `atlasmind.ard.enabled` is true. |
| `debug-session` | ✅ Implemented | List active VS Code debug sessions and evaluate expressions in the paused debug context |
| `terminal-read` | ✅ Implemented | List open VS Code integrated terminals, summarize the active terminal, and prompt for pasted buffer content when direct reads are unavailable |
| `vscode-extensions` | ✅ Implemented | List installed extensions, identify common developer-tooling extensions, and report forwarded ports from the Ports panel |
| `npm-scripts` | ✅ Implemented | List and run package.json scripts; supports listing all scripts and executing any named script via npm run |
| `log-file-tail` | ✅ Implemented | Find workspace log files (*.log, logs/*.txt, etc.), tail the last N lines, or grep for a pattern across all log files |
| `framework-detect` | ✅ Implemented | Detect the tech stack from package.json deps and config-file fingerprints; covers web, mobile, game, desktop, SaaS, infra, and testing tools |
| `specialist-guidance` | ✅ Implemented | Load one focused SEO or UX checklist on demand; explicitly classified `read/low` because it returns bundled text only, while recommended live checks remain separate calls |
| `git-blame` | ✅ Implemented | Show per-line commit attribution (author, date, hash, summary) with optional line-range focus |
| `simple-browser` | ✅ Implemented | Open a URL in the VS Code built-in Simple Browser panel; useful for previewing dev servers, dashboards, and HTML5 games |
| `debug-launch` | ✅ Implemented | List VS Code debug configurations from launch.json and start a debug session by configuration name |
| `debug-breakpoint` | ✅ Implemented | List, add (with optional condition or logpoint), remove by ID, and clear all breakpoints |
| `diagram-gen` | 🔲 Planned | Generate Mermaid diagrams |

### MCP-Sourced Skills

AtlasMind can connect to any [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server and expose its tools as skills. Open **AtlasMind: Manage MCP Servers** to configure servers, or run **AtlasMind: Import VS Code MCP Servers** to copy compatible entries from the current VS Code profile `mcp.json` and workspace `.vscode/mcp.json` files.

**Guided Setup wizard** (`src/views/mcpPanel.ts`): the panel leads with a step-by-step flow for first-time users — **Scan my computer** (`McpServerRegistry.detectAvailableServers()` surfaces only servers whose runtime is present) or **Browse by category** → prerequisite check (missing runtimes install only after confirmation, via `src/mcp/mcpRuntime.ts`) → guided credential/parameter fields → connect. Recommended starters declare typed `inputs` (`RecommendedMcpInput` in `src/constants.ts`); secret-kind values are stored in VS Code SecretStorage (`McpServerConfig.secretEnvKeys`) and merged into the process env only at connect time. The former raw form remains under the **Advanced** tab (and backs editing an existing server).

**Buzz Communications (Tier 1b)** is a first-party guided starter for the extension-bundled `buzzCommsServer.ts`, not for Buzz's developer MCP. It wraps official pinned `buzz-cli` source tag v0.4.26 and registers `buzz_list_channels`, `buzz_post_message`, `buzz_read_thread`, and `buzz_send_dm`. The starter stores `BUZZ_PRIVATE_KEY` and optional `BUZZ_AUTH_TAG` in SecretStorage, takes the executable path as non-secret configuration, and injects the existing Buzz enable/relay/remote-consent settings through a closed template allowlist. Because the upstream v0.4.26 CLI does not expose a working `--version` flag, the server probes the exact required command/flag surface and refuses an incompatible CLI or disallowed relay before completing the MCP handshake. Its tool surface is intentionally communication-only: no shell, files, workflows, repositories, administration, identity minting, or message mirroring.

**Skill ID pattern**: `mcp:<serverId>:<toolName>`  
**Source field**: `mcp://<serverId>/<toolName>`

**Chat access.** Registered is not the same as usable in chat: a built-in agent's `task-scoped` policy with no pinned skills admits built-in skills only, so a connected server's tools reach chat only after a person allows the server — for one chat, this project or all projects — through a reply chip, **AtlasMind: Manage Chat Tool Access** (also the inline action on a server in the MCP Servers tree) or the *Chat access* row on the MCP Servers panel card (`setChatAccess`: `project`, `global` or `off`). See *Chat tool grants* above; pins, approval and the taint gate still apply to every call.

MCP skills are registered in `SkillsRegistry` when a server connects, but **only the tools the pin rules allow** (`src/mcp/mcpToolPins.ts`). They can be individually disabled from the Skills view. A disconnect **suspends** a server's skills rather than disabling them: `SkillsRegistry.suspend` is kept apart from the user's `disable`, is never persisted (`getDisabledIds` returns only what the user disabled), and is lifted by `resume` when the server reconnects — for the tools the pin rules registered, and without touching a skill the user disabled themselves, before the disconnect or while the server was away. A held tool's skill is unregistered, so a reconnect has nothing to switch back on. Enabling a suspended skill by hand lifts the suspension, as enabling a disabled one always did.

**Tool pinning and description scanning.** Enabling a server is trust in that server as it is now. It is not trust in whatever it lists later. Every tool is pinned when it is first approved: a SHA-256 of its raw description and of its canonical (key-sorted) input schema, kept with the approved text. On each connect, `PIN_RULES` decides each tool, first match wins:

| Rule | Action | When |
|---|---|---|
| `pin.flagged-approved` | register | The scan flags it, and you approved these exact hashes with these exact flag rules shown |
| `pin.flagged` | hold | The description scan flags it — **even on first sight** |
| `pin.first-sight` | register + pin | The server has no record yet (you just enabled it, or first run after pinning arrived): your enable is the approval. Spent by the **first successful listing, whatever its size** — an empty listing records the server as seen with no pins, so a tool it lists later is `pin.new-tool` |
| `pin.match` | register | Description and schema match the pin |
| `pin.description-changed` | hold, remove old skill | The description changed since approval |
| `pin.schema-changed` | hold, remove old skill | The input schema changed since approval |
| `pin.unverifiable` | hold | The server's stored pins could not be read, or the v1 store (0.488.0) has no record of it — v1 did not record a server whose first listing was empty, so its absence there cannot be read as "never seen" |
| `pin.new-tool` | hold | A pinned server lists a tool it did not have |

A held tool's skill is **unregistered**, not disabled. A disabled skill could be re-enabled from the Skills view, and its `execute` would call the tool as it is now. The scan (`TOOL_DESCRIPTION_RULES`) has eight tool-poisoning rules. They catch instruction tags (`<IMPORTANT>`, `<instructions>`, `<system>`…), claims over "any other tool", asking the agent to keep something from the user, directions to a different tool, credential or agent-config paths, "pass the contents of …", zero-width, bidirectional and tag characters, and long base64 blobs. The scan also applies the memory scanner's prompt-injection rules, imported rather than copied: an `error` there is a `flag` here, and a `warning` is a `note`. It reads the description and every string in the input schema, keys, defaults and enum values included. A schema that is not an object, is nested past 16 levels, has more than 4,000 entries or carries more than 64,000 characters is flagged `schema-unreadable`. A registered skill records the real scan result, and the model sees the description with control and invisible characters removed, capped at 1,000 characters. Held tools appear in the MCP panel under **Review changed tools**. **Approve and pin** pins exactly the reviewed version. A flagged tool needs a modal confirmation that lists the findings, and the pin records the flag rules you acknowledged, so a rule you never saw holds it again. There is no setting to turn pinning off. The registry does not yet handle `notifications/tools/list_changed`: tools are re-read on connect, so a change takes effect, and is held, on the next reconnect.

### A local runtime's own tools are asked off

Unsloth Studio can execute Python, a shell and web search itself inside a completion, and `unsloth run` /
`unsloth studio run` default that on for loopback. Those calls never reach the agentic loop, so they would
escape the approval gate, the sandbox, dry run and provenance taint. `LocalEchoAdapter` adds
`UNSLOTH_SERVER_TOOLS_OFF` (`enable_tools: false, mcp_enabled: false`) to every completion sent to an
Unsloth endpoint. It recognises the endpoint by `resolveEndpointRuntime` or by `owned_by: "unsloth-studio"`
in its own model listing, so the agent's tool calls stay the only tool calls. The guard cannot beat a
process started with `--enable-tools`, which Studio does not report. `UNSLOTH_TOOL_POLICY_CAVEAT` says so
wherever Studio is connected, and names `--disable-tools`. Studio's model management (download and load,
unload, delete) runs only from the Unsloth commands, behind a confirmation where it downloads or deletes and
`interceptDryRun` everywhere. No skill exposes it to an agent.

### ACP process lifetime does not widen ACP authority

ACP availability does not widen vendor entitlement either. A published launch
command says the process speaks ACP; it does not say the user's plan may call
the backing service. Gemini CLI is offered only with the explicit requirement
for an assigned Gemini Code Assist Standard or Enterprise license. Personal
Google AI Pro, Ultra, and free accounts stopped working with Gemini CLI on
18 June 2026, so setup states that boundary before installing or probing.

The routed ACP adapter may keep a successful agent session alive for 30 idle
minutes, but every operation in every turn still traverses the same
`session/request_permission` policy. The live `acp.toolsEnabled` value is read
again for each request and automatically produces only a one-operation
`allow_once` response; `allow_always` is never selected, and a missing or
throwing policy still denies. Disabling tools, changing the MCP allowlist, or
crossing between completion-only isolation and delegated execution invalidates
the session before another prompt is sent.

`atlasmind.acp.toolsEnabled` now participates in routing as well as permission handling. The adapter advertises only the distinct `delegatedToolExecution` shape and never claims it can consume AtlasMind `function_calling` schemas. The live setting makes a route eligible, but the Orchestrator must also stamp the individual `CompletionRequest` with delegated-execution authority. The ACP adapter requires both; omitted or false request authority creates an isolated completion-only session, shares no MCP servers, and wires no approval policy even while the global setting remains on. An empty MCP allowlist does not switch an authorized delegated turn back to completion-only mode because its built-in tools may still exist.

Change Story **Ask Atlas** is deliberately one such completion-only turn. The extension host reads the selected path from the exact committed head ref first, and the Orchestrator serializes the validated, bounded evidence into a model-visible user message. It clears workspace skills and ACP request authority for that turn so an external agent cannot replace exact-ref evidence with commands against the checked-out branch.

Conversation reuse is exact, not inferred. AtlasMind records the outer
transcript and sends only a suffix after proving the record is a byte-for-byte
message prefix of the next request. A branch or edited instruction gets another
session. A stable task identity lets concurrent calls for the same tool round
share one `session/prompt` without merging separate chats whose words happen to
match. ACP bypasses the generic transient-provider retry loop, so a failure
after a prompt may have crossed stdio is never automatically resent. The outer
provider timeout aborts the ACP attempt, sends `session/cancel`, and tears down
the uncertain session. This matters for tools as much as cost — duplicating a
prompt to an agent that may act can duplicate the requested operation even
though each individual operation remains visible in the permission and tool logs.

Failover follows the same rule one level up. An attempt is the whole agentic loop, so failing over
re-runs the task on another model; once an attempt has started a side-effecting tool call — or a
delegated-tool ACP attempt has had its prompt in flight — a failure stops the turn and reports what had
started instead (`describeReplayHazard` in `orchestrator.ts`). The `session/prompt` budget is an
inactivity timeout restarted by every `session/update` or agent request, under a 30-minute ceiling, so an
agent that is visibly working through a commit hook and a push is not declared hung.

On Windows, `atlasmind.acp.hideConsoleWindows` changes where the process tree's
windows may appear, not what the process may do. The helper now creates a
non-interactive window station plus its default private desktop with Windows'
documented non-interactive UI-object access sets; Windows permits visible UI only
on `WinSta0`, so a descendant that chooses a new desktop cannot escape back to
the input screen merely by declining inheritance. The child inherits the
helper's established station/desktop connection instead of reopening generated
names, which lets PowerShell initialize without weakening the token-default ACL.
The supervisor creates one `SW_HIDE` console before the agent runs, so Node,
native CLIs, and later shells inherit the same non-visible console instead of
allocating separate `conhost.exe` windows. `CREATE_NO_WINDOW` is deliberately
not used: it hid only the first process and left descendants with no console to
inherit. Windows npm adapters are also resolved to a real `node.exe`; VS Code's
GUI `Code.exe` is refused as a JavaScript runtime.
Inherited system-error flags also turn a loader failure into a process failure
instead of a modal dialog that blocks Chat. This is neither a sandbox nor an
authorization boundary; the agent retains the same user-level filesystem/network
access. It is opt-in and disclosed because unusual hidden UI boundaries and an
unsigned native helper can attract application-control/EDR detection. The same
value is reachable from three places that all write it: the guided picker
(**AtlasMind: Choose ACP Console Window Behaviour**), the *Delegated agents
(ACP)* card on Settings → Safety & Verification, and VS Code's settings editor.
The panel checkbox exists because the control was previously in VS Code's editor
only, so searching the AtlasMind Settings panel for it found nothing.

### AtlasMind as an ACP agent

AtlasMind also exposes the reciprocal ACP direction through `atlasmind-acp`.
An ACP client creates a session and submits a prompt; AtlasMind still selects
the agent, gathers SSOT memory, routes the model, resolves skills, and applies
its tool policy. The client does not choose an AtlasMind specialist merely by
naming a Buzz identity or Director contact.

Inbound Buzz work reaches a bound agent only if its author is still trusted: an item from an identity
revoked in `atlasmind.buzz.revokedIdentities`, or from an agent whose verified NIP-OA owner is revoked,
is dropped before any binding is consulted, and a binding to a revoked identity is reported as having
no effect (`src/core/buzzRevocation.ts`).

**Buzz personas.** Started with `--buzz-persona-manifest`, the ACP endpoint answers as one persona and
selects with `Orchestrator.processTaskInScope` instead of the fixed default. The persona's members are
the only agents it may select, and the scoring is otherwise unchanged. A request no member matches goes
to the persona's lead, nobody is synthesised, and no member at all refuses the turn. Handoffs follow the
same rule: a worker may hand off only to another member, and the delegate inherits the scope. Skills
are the member's own, never the union of the team's. An `allowlist` ceiling intersects them, and a
`read-only` ceiling applies the read-only turn envelope to every member. When the host publishes the
Buzz reply, Buzz send tools are withheld from every worker. Which agents form which team is suggested
from a declared rule table (`src/core/buzzAgentRecommendations.ts`). Read-only advisors stay in
AM Oversight alone, so oversight keeps its independence. The persona's models come from the ACP agents its
manifest names (answer-only, discovered on the first prompt), or from `ATLASMIND_PROVIDER_*` variables
when none are configured. A persona's identity is recorded only after it answers a signed, owner-attested
check (**AtlasMind: Verify Buzz Persona Deployment**); the check is answered without a model.

The endpoint is local stdio only. It accepts text and text-bearing embedded
resources, retains at most 80,000 characters of session history, streams
`agent_message_chunk` updates, and propagates `session/cancel` through the task's
abort signal. One turn may execute at a time because the core orchestrator owns
one active execution context.

Tool authority crosses the seam explicitly. Read-only categories retain the
headless default; everything else asks the ACP client through
`session/request_permission`, with **Allow once** and **Reject** as the only
options. A client response naming `allow_always`, a missing prompt context, or
a failed permission request denies. Client-declared MCP commands are ignored
rather than spawned.

Buzz uses this endpoint as a **custom harness** (Buzz Desktop 0.5: *Agent harness → Add custom
harness…*) behind its own `buzz-acp`. The Director's Person/channel record remains contact and inbound-work
routing metadata; it neither creates nor starts that managed agent. The
workspace-specific recipe from **AtlasMind: Copy Buzz ACP Agent Setup** supplies
the executable and arguments, while AtlasMind continues to own model selection.
VS Code SecretStorage credentials are never copied to Buzz.

**Workspace-path defaulting**: Before dispatch, `McpClient.callTool` (`applyMcpWorkspacePathDefaults`) fills repo/working-directory parameters the model omitted with the current workspace folder, keyed off the tool's input schema. This prevents failures such as GitKraken `git_status` rejecting a call with "repoPath is required". Only string-typed, currently-empty params whose name denotes a repo/working path (`repoPath`, `projectPath`, `cwd`, `workingDirectory`, …) are defaulted; a bare `path`/`file` argument is untouched and explicit caller values are preserved.

**Transport options**:

| Transport | When to use | Config fields |
|---|---|---|
| `stdio` | Local subprocess (e.g. `npx -y @modelcontextprotocol/server-filesystem`) | `command`, `args`, `env` |
| `http` | Remote server (Streamable HTTP, SSE fallback auto-applied) | `url` |

**Security notes**:
- MCP tools execute in a separate process or remote service — they are not sandboxed within the extension.
- MCP tool descriptions and schemas are third-party text the model reads as instruction. They are scanned and pinned, and a tool that is new, changed or flagged is held until you approve it (see *Tool pinning and description scanning* above).
- The URL field must use `http://` or `https://`; other schemes are rejected.
- Env vars for stdio servers are merged with the extension host environment. Secrets entered through the Guided Setup wizard are stored in VS Code SecretStorage (via `McpServerConfig.secretEnvKeys`), never in `globalState`, and injected only at connect time; if you use the Advanced form's raw `env` field, prefer the server's native secret management for sensitive values.
- The bundled Buzz bridge adds a second boundary inside stdio: it calls the CLI without a shell, sends message text over stdin, validates channel/event/pubkey identifiers, caps process time and output, and redacts the Buzz key/authorization grant from errors. Remote relays require both explicit `allowRemoteRelay` consent and TLS.
- AtlasMind only imports MCP entries it can reproduce faithfully. VS Code-only fields such as sandbox settings, unresolved `${...}` variables, custom headers, or other unsupported transport options are skipped instead of being downgraded silently.

---

## Context Bundle

For each task, the orchestrator builds a context bundle containing:

1. **Agent system prompt** — from `AgentDefinition.systemPrompt`.
2. **Relevant memory slices** — from `MemoryManager.queryRelevant()`.
3. **Selected callable tool schemas** — the bounded result of agent policy, per-turn relevance, and capability-envelope narrowing.
4. **User message** — the original request.
5. **Conversation history** — from the chat context.

This bundle is sent to the selected model via the appropriate `ProviderAdapter`.

Conversation context has its own correctness boundary before tool selection. The raw session transcript
owns a persisted revision; a model-maintained `SessionContextBundle` carries the revision it summarized
and is accepted only when it matches the snapshot being assembled. A missing or stale bundle grants no
context authority and AtlasMind falls back to the current transcript. This validation changes neither the
agent's skill ceiling nor tool approval: context can help select an eligible schema, but cannot authorize,
elevate, or execute it.

Current MVP behavior:
- The context bundle is actively built and sent through the orchestrator.
- Skills are not repeated as prose in the system message. Each selected skill's description, natural-language cues, and JSON parameters appear once in the provider's callable tool-definition field.
- Tool-schema tokens are included in initial request estimates, memory/session prompt budgets, and per-round context-window headroom.
- ACP completion-only and delegated-native-tool attempts receive an empty AtlasMind schema list and no AtlasMind skill catalogue; ordinary-provider failover restores the selected schemas.
- Memory slices come from `MemoryManager.queryRelevant()`.
- When a provider adapter is missing, orchestration returns a safe error response instead of throwing.

## Extension Paths Summary

AtlasMind supports four practical extension paths today:

1. **Add or edit agents** through the Agent Manager panel or `AgentRegistry.register()`.
2. **Add skills** as built-in handlers, imported custom skills, or MCP-backed tools.
3. **Add routed models** by implementing `ProviderAdapter` and registering the provider through the shared runtime.
4. **Add specialist integrations** through dedicated panels when the upstream API is not a good fit for the generic routed chat contract.

The important distinction is that routed providers must support AtlasMind's chat, capability, pricing, and health model, while specialist integrations can remain workflow-specific.

### `atlasmind-open` — take the operator to the page

Chat could describe all 35 of AtlasMind's addressable pages and open two of them, so every navigational
answer was prose the operator then had to act on themselves. This skill takes `{ page, section? }`, resolves
the destination from the declared catalogue in `src/core/capabilityIndex.ts`, and opens it.

Three properties make it safe to hand to a model. The destination is **chosen from a declared list, never
composed** — an unrecognised page is refused with the candidates, and the only VS Code commands it can
reach are the two panel openers, so it is not a general `executeCommand` bridge. An **ambiguous id is
reported rather than resolved**: `testing` exists on both surfaces, and silently picking one sends the
operator somewhere they did not ask for while telling them they arrived. And it is classified **`read`**,
because opening a panel changes nothing and a navigation tool that prompts is one the model learns not to
use — which puts the operator back where they started.

The catalogue it resolves against is pinned by test to `SETTINGS_PAGE_IDS` and `DASHBOARD_PAGE_IDS` in
both directions, so a page added to a panel and not to the catalogue fails the build rather than shipping
as a page the model confidently names and nothing can open.

### `atlasmind-settings` — read freely, change only after asking

Chat could describe all 134 AtlasMind settings and change none of them, so "turn off automatic research
scans" could only be answered with prose telling the operator where to click. The gap was real, but the
wrong fix is worse than it: a path that wrote two chat settings at workspace scope on a signal that fired
on ordinary politeness shipped until v0.310.4, and named neither key in anything the operator read. A
settings change nobody is told about cannot be reviewed, reverted, or attributed.

Reading is a `read` and free. A change rests on four rules:

- **Only declared keys.** The key must exist in the running extension's manifest under `atlasmind.`, so a
  model cannot invent a setting, reach another extension's configuration, or write a key no code reads.
- **The value must match what the manifest declares** — type, and enum membership — checked in the skill
  so the refusal names the permitted values rather than failing silently at the write.
- **A `{ modal: true }` dialog names the key, the current value and the new one, and is the gate.** Nothing
  is written until it returns. A toast can be missed, and this changes how the operator's tools behave from
  then on.
- **Workspace scope, never global**, so the change lands in the project's own `.vscode/settings.json` where
  a reviewer sees it rather than in a user profile where it follows them everywhere.

`classifyToolInvocation` grades `action: 'set'` as a high-risk `workspace-write` and `action: 'get'` as a
`read`. The modal is the consent and the classification is the approval gate; both have to hold.

### Session-fit suggestions

`sessionFitSuggestions` derives, from what the session actually did, the settings that are wrong for the
work: a run that stopped at the tool-iteration or tool-calls ceiling rather than because it finished, a
carry-forward window smaller than the material under discussion, an approval mode raising more dialogs
than a mode change would cost. Four declared rules, ranked in declaration order — a run that stopped
outranks a session that was merely noisy, because the first has already cost something.

Every input is optional and **absent means not observed, never zero**. A rule inferring "no approvals were
needed" from an absent count would fire on every fresh session, which is how a suggestion becomes
something people learn to ignore. Nothing in the module writes: applying a suggestion goes through
`atlasmind-settings` and its modal.

### `find-tool` — progressive disclosure of the tool set

A turn sends at most `MAX_TURN_TOOL_SCHEMAS` (24) schemas, chosen from the prompt. When that guess is
wrong the model cannot call what it was not told about, so it works around the gap rather than asking.
`find-tool` costs one schema and makes the remainder reachable: the model describes the action, matching
skills are appended to the turn's tool set, and it can call them on the next iteration — the same
mechanism the synthesised-skill path uses.

Four rules, in `src/core/toolDiscovery.ts`:

- **Discovery grants nothing.** It searches the agent's *eligible* pool, never the registry, so a skill
  the agent may not use is not nameable — otherwise the model plans around one it can never call. Every
  authorization gate still applies at invocation. Skills a person granted to the chat (see *Chat tool
  grants*) are part of the eligible pool.
- **Installed but not enabled is named, not hidden.** When inactive tools exist `find-tool` is offered,
  and every call names installed-but-inactive matches: after weak local matches it adds "Also installed
  but not enabled for chat"; on a full local miss it returns "Installed but not enabled for chat…" with
  an instruction not to tell the user the capability is missing, and **skips the Resource Discovery
  internet search** — an installed tool beats the internet. It names them so the reply's enable chips
  make sense; it still enables nothing.
- **Already-sent tools are excluded**, or the model rediscovers what it holds and searches again.
- **A miss is final for the installed pool and says so**, rather than reading like an error and inviting a
  reworded retry against an unchanged pool. What happens next is the fall-through below.
- **At most five tools per search**, so a broad query cannot undo the cap in one call.

`shouldOfferToolDiscovery` withholds it in two cases: when nothing was withheld in the first place, and —
importantly — when the turn was given **no** tools at all. Zero is a decision rather than a small number:
Change Story mode clears the skill set so a committed-ref answer cannot be contaminated by the
checked-out workspace, and a search there would let the model reacquire exactly what that mode withholds,
against a different revision. A third argument, `externalSearchAvailable`, means `find-tool` is also
offered when every installed skill was already sent, if the fall-through below is available — the
zero-tools rule still wins.

**When nothing installed matches, the search goes to Resource Discovery** (`src/core/capabilitySearch.ts`).
The same query is sent to the Agent Finders the user has enabled, and up to five third-party candidates
come back to the model and to the reply, each with a **Review & install** button. Four rules:

- **Enabling a finder is the consent.** Finders ship disabled. With none enabled the model is told so and
  told to point the user at Settings → Resource Discovery — silence would read as "no such tool exists",
  which nobody checked.
- **Only the query leaves the machine**, secret-redacted and clamped to 160 characters. Never file
  contents, never the conversation.
- **Discovery installs and grants nothing.** Installing is a separate act by a person, behind a modal that
  names the finder, the source, and — for an MCP server — the exact command line or URL and the env var
  names; the server is added switched off.
- **A relevance score is not a trust rating**, and every result says so.

### Project Dashboard DOM boundary

Project Dashboard data remains untrusted after it reaches the webview. User-authored Director values are
hydrated with `textContent`, and delivery-stage form fields map to explicit properties; neither HTML
template interpolation nor recursive property paths are accepted at that boundary.


### Project-produced performance evidence (0.507.0)

The Testing reader accepts only a bounded v1 measurement document from two fixed paths under the
unambiguous SSOT home. It rejects symlink descendants and non-regular files, checks opened-file identity
and size, and caps the descriptor read. Unsupported, partial, future-dated or duplicate captures yield
no performance verdict; an invalid newest report never falls back to older data. Known-secret/control
filtering applies before scenario text reaches the escaped UI. Arbitrary scenario and target text are
omitted from generated policy prompts. Raw report access through tools retains their ordinary provenance
and approval controls. This reader grants no permission, runs no profiler or command, writes nothing,
and treats measured evidence separately from test passes and budget compliance.


### Confirmed game debt inspection (0.508.0)

The existing debt-scan modal explicitly includes bounded game asset/LFS/import reads, author-marked
TUNING points and local-ref fork counts against declared maxima. All run after confirmation; none
runs on render. No engine, build, profiler or network fetch runs. The game profile comes from the
unambiguous SSOT home; invalid/newer/absent policy withholds findings. Unknown/partial observations
cannot obsolete prior game debt. Fixed rule-table grades and per-finding authority are enforced by
`gameDebt.ts`/`debtRegister.ts`, not generated by a model. Raw asset/source notes are not retained;
relative paths and UI output are screened. Ordinary tool use of opened evidence keeps existing taint
and approval boundaries. No new tool permission or workflow capability is granted.
