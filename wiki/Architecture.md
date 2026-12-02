# Architecture

Roadmap cleanup and document reconciliation keep their editing intent through tool selection and
exploration limits. An unapplied edit is retried and may escalate before side effects; if unfinished,
`stoppedWithoutChanges` in the execution artifacts keeps chat, model history and project results
from reporting it complete. Read-only requests, dry runs, delegated ACP execution and inspected
documents needing no changes are treated separately; approval and eligibility limits still apply.

Session approval modes live in `src/core/toolApprovalManager.ts` and `src/core/approvalModes.ts`.
Auto uses an isolated, tool-free Orchestrator review with guarded egress and separate spend records;
Bypass grants eligible prompts; Ask revokes session/task/category grants. The host-only
`OrchestratorHooks.onToolApprovalIntent` supplies task intent. Invalid, withheld, oversized, late or
unavailable reviews ask. Revisions prevent revoked reviews from granting permission; Workflow actions
also re-check their declared stage and gates and retain the append-only audit ledger. Restart resets grants.

**How AtlasMind is put together, in plain terms.**

This page is the overview. If you're contributing code and need the full service-by-service map, the
developer reference is [`docs/architecture.md`](../docs/architecture.md), and
[[Contributing]] covers setup and conventions.

---

## What it is

AtlasMind is a VS Code extension written in TypeScript. It also ships a **command-line tool** and an
**agent endpoint** that lets other tools drive it.

All three share the same core, so orchestration, model routing, tools, memory and safety behave
identically whichever way you reach them. There's one implementation of "how AtlasMind decides things",
not three.

Repository checks also have one declared boundary with three execution locations. The quick and complete
local npm gates need no GitHub capacity. A separate workflow may send only the repository owner's
`develop` push or exact-ref manual dispatch to an isolated Linux runner. The provider-hosted
Linux/Windows/macOS matrix is
reserved for pull requests into protected `main`, where it supplies release evidence. The trusted runner
never substitutes its one operating system for those three required release checks and never accepts a
public pull-request event.

---

## What happens when you ask a question

```
Your message
  ↓
Pick the right agent          Who's best placed to answer this?
  ↓
Gather context                Relevant project memory, plus live file reads where exactness matters
  ↓
Strip credentials             Anything secret-shaped is removed before it can leave
  ↓
Profile the task              How hard is this, what kind of work, what capabilities are needed
  ↓
Pick the right model          Within your budget and speed preferences
  ↓
Resolve the tools             Only what this task needs, within what you allowed this turn
  ↓
Run it                        Approval gate → snapshot → tool → verification
  ↓
Account for it                Tokens and cost recorded
  ↓
Your answer
```

Two details in there matter more than they look:

**Credentials are stripped before dispatch, not after.** The redaction step sits between gathering
context and sending it.

**A snapshot is taken before every write.** That's what makes a failed step recoverable.

**A turn-level capability ceiling is not an approval decision.** Explicit broad instructions such as
“do not run terminal commands” remove those tools before routing and are checked again before execution.
Narrow release guards leave Git tools callable so the normal approval policy can gate them; otherwise
“subject to approval” would paradoxically remove the operation before an approval could be requested.

**A failed attempt that already changed something is not started again on another model.** An attempt is
the whole task, tools included, so failing over means starting from the top. That is fine for reading and
wrong for a commit or a push — "commit, push and promote" was once handed to model after model, each
starting over on a repository the last one had already changed. AtlasMind now notes every tool call that
could change something as it starts; if the attempt then fails, the turn stops, says what had started,
and suggests checking `git status` and `git log -3` before asking again. A subscription agent running
its own tools is treated the same once it has the prompt, because AtlasMind cannot see which of them ran.

**With no model to pick, nothing is sent, and you're told why.** If every model is switched off or nothing
is set up, the router has no candidate. It used to substitute the built-in `local/echo-1` placeholder,
which repeats the last message it was given, so AtlasMind's own instructions came back looking like an
answer. Now the Orchestrator asks the local adapter whether it would only echo
(`LocalEchoAdapter.echoesInsteadOfAnswering`), and if so it refuses the turn with a sentence from
`ModelRouter.describeRoutingAvailability`: which providers are switched off, which are on but have every
chat model switched off or list none, and how many aren't set up or aren't responding.

**A turn does not end on a promise.** A reply that only says which change is coming ("I will now edit
`README.md` to …"), with no file written yet, is sent back once with an instruction to make the change.
If the model announces again, the reply ends with an **Announced, not done** notice and the "What Atlas
did" summary says so instead of "Completed". An offer or a question ("want me to trim it?") is a legitimate
place to stop and is left alone.

**When no installed tool fits, chat can look further — but only where you said it may.** If the model's
`find-tool` search comes back empty, the same short description (secrets redacted, at most 160
characters) goes to the Agent Finders you switched on in Resource Discovery, and up to five candidates
come back with a **Review & install** button each. None are on by default, and with none on the model is
told to point you at Settings → Resource Discovery. Searching installs nothing; installing shows you
exactly what would be added, including the command an MCP server would run, and adds it switched off.

---

## What happens during a project run

```
/project <goal>
  ↓
Plan                  A reasoning model breaks the goal into steps and works out the order
  ↓
Check the tools       A reasoning-only planner can't leave a step unable to do its job
  ↓
Preview + approval    You see the whole thing before anything happens
  ↓
Execute in waves      Independent steps run in parallel, each with a temporary specialist;
                      steps that write your files are kept apart from each other
  ↓
Summarise             One report across every step
  ↓
Save                  Persisted to the Run Center
```

Short follow-ups like *"proceed autonomously"* re-use your last substantial request and go down the same
path — you don't have to retype it.

**A duration means a different thing depending on who does the work.** Roadmap estimates grade how
*big* a piece of work is, which does not change with who picks it up — but how long it takes does. A
person's estimate is effort across working days; an agent's is wall clock in minutes. Mark a contact
as an AI agent on the Director page and their roadmap work is graded on that scale instead. The
conversion is a stated assumption rather than a measurement, so you can see it, disagree with it, and
override it per item; the "AI-assisted" discount is withheld there, because it grades a person
working with AI help and would otherwise count the same thing twice.

**Why "waves" rather than batches.** Steps with no dependency between them are free to run at the
same time, and that is not the same as safe: two of them editing the same file is a read-modify-write
race whose loser disappears without a trace, with both steps reported as finished. Steps that write
therefore run one at a time. Switch on `execution.worktreeIsolation` and they run together again,
each in its own git worktree, with its changes applied back to your files as its batch finishes — so
a step that depends on an earlier one still sees that work. A step that runs commands or tests always
runs alone in the real working tree, because a fresh worktree has no `node_modules` and no build
output. A step whose changes will not apply cleanly keeps its worktree and you are told where it is;
nothing is forced in and nothing is discarded.

---

## The main parts

### Deciding and running

| Part | What it does |
|---|---|
| **Orchestrator** | The centre of everything. Routes a task: agent → memory → model → tools → execution → cost. Each model call gets a deadline sized by a declared rule — a hosted call's grows with the output it may write, thinking included, and a streamed one restarts with every chunk — and a timed-out attempt records the rule that set it (`TaskModelAttempt.timeoutBudget`) |
| **Agent Registry** | Who the specialists are, which are enabled, and how they've performed |
| **Skills Registry** | What tools exist and which an agent may use |
| **Model Router** | Picks a model by budget, speed, capability, health and past outcomes |
| **Task Profiler** | Works out how hard a task really is |
| **Reasoning Budget** | The third routing dial, beside budget and speed: how hard the model should think. `auto` reads the level from the Task Profiler through a declared table; a level becomes a request parameter only for a model whose provider declares a verified control (Anthropic `output_config.effort`, OpenAI and Gemini `reasoning_effort`), so every other model stays routable and is sent nothing. Thinking is billed as output, so the level raises the router's cost projection and the daily-limit pre-flight, and a task cost cap steps it down. The Settings page has a Reasoning mode card beside Budget and Speed that publishes the rules, and each answer's routing summary names the level, its rule and what was sent (`src/core/reasoningBudget.ts`; the declared models are `REASONING_CONTROL_CATALOG` in `modelCatalog.ts`; `ModelInfo.reasoningControl`, `RoutingConstraints.reasoning`, `CompletionRequest.reasoning` and `TaskResult.reasoning` carry it) |
| **Project Archetype & Prefab Plans** | Describes a project as a small archetype plus composable traits, then builds deterministic create-only starter plans for explicitly selected platforms |
| **Project Composition & Workspace Scope** | Keeps team-declared component boundaries separate from detected proposals and resolves only the roots a surface opts into |
| **Game Engine Project Reading** | Reads bounded decisive project-file evidence, inventories explicitly confirmed content roots, interprets generic upstream distance for a matching engine component, safely reads an existing build report, and keeps the team's declared game profile |
| **Project Vocabulary** | The delivery stages and branches *your project declared*, so "promote to staging" means what you said it means |
| **Planner & Task Scheduler** | Breaks a goal into steps and runs them in dependency order |
| **Mission Runner** | The autonomous loop, and the envelope that contains it |
| **Cost Tracker** | What everything cost, per session and per model |

WooCommerce does not become a platform-named archetype. An extension resolves as a library with
published-package and personal-data traits, which supplies package, privacy, and security expectations
without claiming it is hosted by WooCommerce. The guided prefab normalizes project text into bounded
display-name, slug, namespace, and path forms, writes only missing files, and never executes the setup
commands it records.

Magento follows the extension side of that model: a distributable `library` with published-package and
personal-data review traits, backed by matching Composer, registration, and module XML identifiers.

Game engine identity follows the same declaration-over-detection rule at a stricter boundary. The pure
`gameEngineIdentity.ts` recognises only one root `.uproject`, Unity's exact
`ProjectSettings/ProjectVersion.txt`, or one root `project.godot`; it neither walks the filesystem nor
starts or probes an editor. Missing and malformed versions withhold dependent behavior, conflicting
engine families remain unconfident `unknown`, and `custom` can only be declared. Primary-source check
dates and narrow verified ranges travel with each known engine, so a future version can be named as
evidence without pretending its behavior was verified.

Asset inventory is a separate, filesystem-only boundary because reading thousands of content files is
not a render operation. A caller must supply host-resolved component roots, declared relative content
roots, and explicit confirmation. One file/byte/time budget covers the whole composition; symlinks are
withheld; traversal never receives an open action; and truncation prevents orphan absence from becoming
a claim. Perforce/external/unknown components stay `not-visible`. Git components receive conservative
LFS coverage only when the applicable `.gitattributes` rules were understood; otherwise the verdict is
unreadable rather than guessed.

Build-log interpretation is pure and receives only a complete caller-supplied report. It launches no
build and retains no raw log. Missing, incomplete, oversized, malformed, unsupported, or unrecognized
evidence stays no-verdict; supported engine versions receive an inert command template for producing a
report. Bounded retained diagnostics are control-stripped and secret-redacted. Only a captured exit code
or verified completion marker decides the overall result, so an error-looking line cannot turn a partial
log into a fabricated failed build.

The game profile (`domain/game.json`, mirrored to `game.md`) is the declared half: platforms, build
configurations, per-target budgets, content roots, discipline owners and store targets. A console is a label
the team writes, never a fact AtlasMind asserts. An absolute path, a credential-shaped field, an SDK or engine
binary location, or anything the secret redactor would change refuses the whole document rather than being
scrubbed. Invalid values are reported, not corrected; unknown fields survive; a seed never overwrites an
existing or newer profile.
BigCommerce Catalyst and Wix Commerce follow the storefront side: hosted `website` identities with UI,
server, and personal-data review traits. Their prefabs are documentation-only generator handoffs because
the official tools own version-sensitive source and external provisioning; a handoff never claims that
the generator, install, Git initialization, or publication occurred.

The SaaS/Web family applies that ownership boundary to application frameworks. Next.js, React Router,
Laravel, Django, and Astro Content remain documentation-only generator handoffs with literal placeholders,
declared runtime/package/database/content effects, and Not-assessed review matrices. New Remix-style work
uses React Router framework mode. Static Website is emitted natively because its complete dependency-free
HTML/CSS surface, escaping, CSP, accessibility contract, built-in tests, and CI can be held to deterministic
tests. The labels map to `website` or `web-app` plus UI/server/personal-data traits rather than introducing
six framework-named archetypes.

The Frontend family keeps those archetypes and adds a narrower browser contract. Next.js, SvelteKit,
and Nuxt carry UI and server traits; React/Vite and Vue carry UI only until the generated project proves a
server boundary. Website Studio's framework catalog also exposes React and Vue as manual setup choices,
updates SvelteKit to `sv create`, and keeps command metadata separate from the bootstrap handoff: catalog
commands may run only through the existing preview/confirmation gate, while bootstrap commands never run.

The Mobile family maps React Native, Expo, and Flutter to `mobile` with UI and binary traits. These remain
documentation-only handoffs because their generators can retrieve packages, create native projects, invoke
platform toolchains, and lead into signing, devices, cloud services, or store submission. React Native's
bare path records the framework-first recommendation; Expo separates install, generated instructions,
native generation, and EAS; Flutter discloses dependency retrieval. Every mobile review matrix starts
permissions, storage, telemetry, device/OS, accessibility, native-module, signing, update, and rollback
claims as Not assessed.

A project composition is an ordered, team-owned set of components: each has a role, archetype and traits,
portable location, VCS, and one explicit home. One malformed component refuses the whole declaration
instead of disappearing from every later count. Topology is derived, never stored; unresolved or unreadable
roots remain unknown. Detection may offer a proposal, but a proposal cannot become the active composition
until a person declares it in `workflow.json`.

Workspace scope is opt-in. Its default returns exactly VS Code's first workspace folder without consulting
composition, so existing behaviour does not move underneath callers. A surface that explicitly requests the
home, one component, or all components receives only opened roots, plus labelled missing/unreadable/ambiguous
entries; AtlasMind never substitutes another directory or reaches outside the opened workspace set.

The host side of that rule lives in `src/utils/workspaceRoots.ts`, the one module allowed to read VS Code's
folder list. It decides nothing — the first-folder rule is stated once, in `workspaceScope.ts` — and caches
nothing, so a migrated call site gets exactly the answer it got before. The execution boundary (the skill
context's root, `runCommand`, the git tools, the workspace-containment check) asks it first; every other
direct read is ceilinged per file by a two-way ratchet test, so the single-root tail can shrink but not grow.

Project memory is the one place the adapter departs from "first folder". `ssotHomeRoot()` locates the
**SSOT home** — the folder holding `project_memory/` — through a declared rule table, first match wins: one
folder is the home without looking; a folder whose own `workflow.json` declares the home there wins; two
such declarations, or none and two memory folders, are **ambiguous**; one memory folder wins; nothing found
means the first folder, where bootstrap writes. Ambiguous is never resolved by picking: the workflow file,
memory loading, the project soul and operator-feedback writes all refuse with one sentence naming the
candidates and how to declare the home, and the Project Dashboard shows it as a banner on every page. A
component at `.` now means the folder the composition was read from, not folder 0. The cost-tracker key
stays on the first folder deliberately, so existing spend history is not orphaned.

Since 0.498.1 that applies to **every** reader and writer of project memory, not a selection: each
register manager is constructed with the home and its refusal, reads nothing and throws
`SsotHomeRefusalError` on every write while the home is ambiguous, and the dashboard leaves its
project-memory sections empty rather than filling them from one candidate. A static guard
(`tests/baselines/ssotHomeResolution.test.ts`) walks the TypeScript AST and fails any change that lets a
first-folder value reach a project-memory path. The data-privacy policy is the deliberate exception: an
ambiguous home applies the strictest combination of every candidate's policy, so redaction never switches
off because two folders disagree.

Since 0.498.2 **unread is not empty** for anything that decides on its own. The agent auto-update gate
holds a rewrite as `cases-unreadable` (`DeclaredCaseCount` is `number | { unreadable }`), the attention feed
drops every project-memory group and raises *Project memory could not be read* instead of reading `clear`,
testing coverage is derived against no methodology rather than the two defaults, and the release gate
`tests-evidenced` reads `unknown`. `tests/core/ambiguousSsotHomeConsumers.test.ts` builds a real ambiguous
home for each.

The Project Dashboard is the first all-component consumer. Repository status and local CI are read only for
declared Git components; issue-tracker support, debt-scan coverage, and observed-change baselines carry the
same component inventory. Detailed GitHub data stays explicitly scoped to the home component. Missing,
unreadable, non-Git, and currently unsupported components remain visible as `not-visible` with a reason, and
aggregates omit data that was never read instead of filling it with zero.

Guided bootstrap can now declare the non-game validation case directly. **Shopify composable project**
opens a human multi-select for theme, app, and extension, then persists those accepted shapes through the
same generic component model. It runs no Shopify command and does not invent source. A pre-existing
composition, invalid/unreadable workflow, orphaned mirror, or newer workflow schema is left untouched;
new workflow stages remain disabled at `observe`.

The **Game** path then offers four component seeds: single-repo indie, multi-repo studio, hybrid Git +
Perforce studio, and engine-fork studio. The stored workflow contains no preset identity or topology,
so it remains editable team data rather than a governed template. Perforce receives no depot/credential,
and an engine fork receives no invented upstream coordinates. Selection executes nothing.

Upstream divergence is a general Git reading, not a game service. Given a resolved Git component with
a declared remote/ref, AtlasMind reads its merge base, commits ahead/behind, paths changed on each side,
and their overlap through argv-only commands. The union is the exact diverged-file count; the overlap is
a list of conflict-prone candidates, not a prediction. It never fetches or changes refs. Bounded display
lists preserve exact counts, while incomplete evidence remains `unreadable` rather than zero.

Minimal snapshots add growing, shrinking, mixed, and unchanged trends. Comparisons restart when the
component or upstream changes, history is invalid, or time moves backwards. This keeps the same module
usable for any declared fork while leaving domain interpretation to the consuming studio.

The game-specific adapter is deliberately downstream of that collector. It requires the current
component to have the `engine` role and refuses a component-id or declared-upstream mismatch before
copying the exact generic counts and trend. Its synchronized, local-fork, upstream-intake, and
concurrent-change labels describe the observed shape; they are not severity or policy thresholds.

Unreal 5.8, Unity 6000.2.0b4, and Godot 4.6 path layouts are pinned to primary source. They classify
only the bounded path lists already returned by Git, so per-area numbers say “displayed” and a
truncated report says “bounded”; repository totals remain exact. Other versions plus custom, unknown,
or unconfirmed engines keep the generic fork facts and receive no guessed path meaning. The adapter
runs no Git, filesystem, engine, or network operation.

### Remembering

| Part | What it does |
|---|---|
| **Memory Manager** | Reads, writes and searches your project memory |
| **Session Context Manager** | Maintains a revision-checked working summary without outranking the chat transcript |
| **Memory Scanner** | The gate that decides what may be written |
| **Schema Migration** | Versions persisted documents and refuses newer formats instead of overwriting them |
| **Checkpoint Manager** | Snapshots before writes, so a failure is recoverable |
| **Project Run History** | Every autonomous run, kept per workspace |

The conversation transcript is the source of truth. Its revision advances whenever context-bearing
content changes, while the rolling session summary records which revision it describes. Chat refuses a
missing or mismatched marker and falls back to the current transcript. Clear, delete, New Chat, edit, and
regenerate wait for invalidation, so an older background summary cannot reintroduce a turn the operator
removed.

Project Memory is the source of truth for simple facts, and **every agent keeps it current, not only
AtlasMind's**: its memory agent runs only on AtlasMind chat turns, so after each import AtlasMind writes a
*Project Memory is the source of truth* rule into every agent instruction file, in its own managed block
(`src/utils/testingProtocolSync.ts`). **Maintained pages are never overwritten by import** — those listed
under *Maintained Pages* in `project_soul.md`, and any page at an import path without an import footer
(`src/bootstrap/maintainedPages.ts`) — and an edited import whose sources moved on is listed under
*Needs Attention* in `index/import-freshness.md`. A contradiction between memory, docs and code that an
agent cannot settle in the same change is recorded in `operations/contradictions.md`, and AtlasMind keeps
its open entries visible (start-up notice, freshness report, Atlas's chat context) until they are ticked.

Game integration begins at the persistence boundary rather than with an engine command. The future
`game.json` profile is registered at schema v1 before any writer exists, while project composition stays
inside the existing v1 workflow document. That declaration now round-trips with unknown fields preserved
and appears in the generated workflow mirror; invalid future shapes are retained opaquely rather than partly
activated. Repository fixtures pin Unreal, Unity, Godot 3/4, multi-root, and a simulated read-only Perforce
component without storing derived topology, credentials, SDK paths, or engine binaries. Component-scoped
Git, local CI, debt, issue visibility, and observed deltas now consume the declaration while preserving that
Perforce boundary as `not-visible` rather than zero.

### Reaching outside

| Part | What it does |
|---|---|
| **Egress boundary** | The one path to a model. Labels each piece of context, redacts what needs it, caps its size, and asks before sending a credential you typed |
| **Approval gate** | Classifies every tool call, consults your approval mode, and holds a ceiling no bypass can waive |
| **Provenance taint** | Tracks what each task has read. After third-party content, a write or network call needs a fresh approval Autopilot cannot answer; reads stay free |
| **Routine planner** | Works out the exact commands a routine will run, so they can be shown to you before they are |
| **Commit message drafter** | Describes your staged diff in the Source Control box. Writes text; never commits |
| **Provider adapters** | One per model provider, behind a shared contract |
| **ACP adapter** | Drives a subscription coding agent as a model provider. Every session is put into the agent's verified asking mode first, so its edits and commands reach the approval gate |
| **Chat tool grants** | Which installed tools chat may use beyond a built-in agent's own list. A person grants a connected MCP server or a skill to one chat, this project or all projects; it is kept in VS Code state, never settings. Admission only — approval, tool pins and the taint gate still apply |
| **MCP registry** | Connects external tool servers and dispatches their tools. Every tool is pinned; a tool that is new, changed, or flagged by the description scan is held until you approve it |
| **Resource discovery** | Finds new servers, agents and skills — from Settings, or from chat when no installed tool fits |
| **Voice** | Speech in and out — cloud, your OS, or fully on-device |
| **Local GPU arbiter** | Decides which local model requests may run, so several at once cannot over-fill one graphics card |

**A connected server is not yet usable in chat.** Built-in agents admit built-in skills only, so a server's tools reach
chat after you allow the server — for one chat, this project or all projects — from a chip under a reply,
**AtlasMind: Manage Chat Tool Access**, or the MCP Servers panel. The MCP Servers tree shows each server's chat
access (`chat: off`, `chat: this project`, …). Allowing a server changes who may *see* its tools, not what
they may do: every call still goes through approval, tool pins and the taint gate.

**MCP tools are pinned.** A connect decides every tool a server offers against a published rule table in
`src/mcp/mcpToolPins.ts`. A server seen for the first time is trusted on first use, and that trust is
spent by its first successful tool listing even when the listing is empty. A tool whose
description or schema changed since it was approved, a tool a pinned server did not have before, a tool
whose pin cannot be read, and a tool the description scan flags (even on first sight) are held instead of
registered. Held tools live in `McpServerState.heldTools`, never in `tools`. The MCP panel's **Review
changed tools** view shows the approved and offered text side by side. Approving posts two opaque ids,
and the registry re-hashes the live tool before it pins and registers anything. Pins are stored in
`globalState` under `atlasmind.mcp.toolPins` (store v2; a v1 store from 0.488.0 is migrated, and a
configured server it has no record of is unverifiable). The shared types are `McpToolVerdict`,
`McpToolScanFinding`, `McpToolPin` and `McpHeldTool` in `src/types.ts`. A disconnect **suspends** a server's
skills in `SkillsRegistry` rather than disabling them, and a reconnect lifts the suspension; a skill the user
disabled stays disabled, and a suspension is never persisted.

**What a task has read decides what it may do next.** `src/core/contextProvenance.ts` classes every prompt
message and tool result as `operator`, `atlasmind`, `workspace` or `third-party` (exhaustive tables over
`ModelContextOrigin` and the tool list; an unidentified tool is third-party), and a task keeps the highest
class it has read. Third-party results are scanned and fenced with `fenceReportedContent`, whose numbered
marker the content cannot close; an instruction override keeps the text and adds a `[SECURITY]` note.
Before each call the orchestrator decides `free`, `fresh-approval` or `refuse` from `TAINT_ESCALATION`
(exhaustive over `ToolRiskCategory`): `free` calls the gate exactly as before, `refuse` never reaches it,
and `fresh-approval` passes a fourth argument, `ToolApprovalGateMeta`, which the VS Code gate answers before
any bypass and the CLI refuses without `--allow-untrusted-escalation`. `SubTaskResult.provenance` seeds
dependent subtasks, and a tainted turn is not delegated to an ACP agent's own tools. The scope is
`atlasmind.security.untrustedEscalationScope`. Shared types: `ProvenanceClass`, `ProvenanceSource`,
`TurnProvenance`, `UntrustedEscalationScope`, `TaintDecision`, `TaintEscalation` and `ToolApprovalGateMeta`;
`ToolApprovalDecision` gains `acknowledge-source`.
Since 0.517.0 `ToolApprovalDecision` also has `allow-category` ("Allow all … for this task"), and
`SessionApprovalMode` is the four-level ladder `ask` · `accept-edits` · `auto` · `bypass`, declared with
what each lets through, and what no level waives, in `approvalModes.ts`. Every built-in skill is
classified by name in `toolPolicy.classifyBuiltinToolInvocation`; the name-based fallback serves only
tools AtlasMind does not ship.
Since 0.501.0 the gate answers with `ToolApprovalGateResult`, which may carry a `sandboxSession` the call must be
bound to and a `ToolApprovalAudit`, recorded on `ToolExecutionArtifact.approval`.

Since 0.489.1 it lasts for the **conversation**: `SessionConversationRecord.provenance` (persisted with the
transcript) seeds every turn through `seedTurnFromConversation`, each source marked `carried` so a dialog
says it was read earlier in the conversation, and `raiseProvenance` folds the turn back in. Only a new or
cleared conversation resets it; a stored record that cannot be read, or history with no record, is
third-party. The chat panel, the native participant, project runs started from chat (`processProject`'s
`options.provenance`) and AtlasMind's own ACP sessions all wire it; run records keep each subtask's
provenance (`ProjectRunSubTaskArtifact.provenance`, `ProjectRunSeedResult.provenance`) for a resume. The
chat footer shows `SessionTranscriptMetadata.untrustedContentNote` once a conversation is in scope, and
`OrchestratorHooks.onTaskSettled` makes `ToolApprovalManager.clearTask` run when a task ends.

**A long third-party result is read in quarantine (0.490.0).** `src/core/quarantinedReader.ts` (pure) routes
an executed tool result that `contextProvenance` classifies third-party and that is longer than 8,000
characters to a second, **tool-less** completion: the orchestrator holds the raw text under a per-loop
handle, picks the cheapest fast model with `ModelRouter.selectBestModel` and the declared
`QUARANTINE_ROUTING_PROFILE`, and sends only the extraction rules, the operator's question and the fenced,
re-redacted text through `dispatchGuardedCompletion`. `validateQuarantinedExtract` checks the answer against
a closed schema (facts, `https` URLs present in the source, exact quotes) and withholds and counts what
fails item by item; the privileged loop receives the fenced extract and the handle, absorbed as third-party
under the original tool's rule (suspected if the raw text was). Every failure falls back to a fenced
2,000-character excerpt, never the full text. The raw text is released only by `quarantine-read`, answered
inline by the orchestrator and always sent to the gate as a fresh approval (`quarantine.raw-release`). The
reader's cost is recorded as `quarantined-reader` and, since 0.490.1, counted toward the task's cost cap and
the daily limit: `decideQuarantineBudget` checks its worst case before dispatch (`quarantine.task-budget`,
`quarantine.daily-budget` fall back to the excerpt), and its spend joins the loop's cap check and
`TaskResult.costUsd`. `atlasmind.security.quarantineReader` (`on` default, `off`) switches it. The written
threat model is [[Prompt Injection Threat Model]].

**Dry run describes what a turn would do and does none of it (0.491.0).** `src/core/dryRun.ts` (pure)
decides each tool call in `runAgenticLoop` when `atlasmind.dryRun.enabled` is on: only built-ins the published
`DRY_RUN_BUILTIN_TABLE` grades as local reads run (plus `quarantine-read` and a local-only `find-tool`);
everything else — writes, subprocesses, network reads, MCP and custom skills, unknown names — is answered
with a `[DRY RUN — nothing was executed]` description and raises no approval, checkpoint, verifier, webhook
or provenance. A skill allowed to run gets a context whose every effect method throws (`DRY_RUN_CONTEXT_METHODS`
is exhaustive over `SkillExecutionContext`). The per-turn `DryRunTurn` cell is sticky (on at once, off next
turn), carried to subtasks, and turns off ACP tool delegation and worktree isolation. The reply ends with a
summary; records reach `OrchestratorHooks.onDryRunRecord` → `DryRunLedger` → the *AtlasMind Dry Run* output
channel, and `atlasmind.toggleDryRun` plus a status bar item switch it. The CLI's `--dry-run` sets it for
`chat` and `project`.

**The dry run covers what AtlasMind does outside a turn (0.492.0).** `src/core/dryRunHost.ts` is the one
service host surfaces ask: installed at activation with the same `DryRunLedger`, so a refused routine,
promotion, dashboard git or `gh` write, connector or Buzz send, webhook, MCP call, terminal send, installer,
live-service probe or automatic memory write is a `DryRunRecord` (rule `dry-run.host-*`) in the same output
channel, and a button somebody pressed raises a notice saying dry run stopped it. Guards sit at each effect's
own boundary where there is one (`GhClient`, `mcpRuntime.execFileAsync`, `RoutineRunner`, `promotionRunner`,
the MCP registry around `callTool`), and commands are graded by `classifyHostCommand`, an allowlist of git,
`gh`, docker and podman read shapes. `DRY_RUN_HOST_EXEMPTIONS` publishes what still runs; a source scan
(`tests/security/dryRunCoverage.test.ts`) fails on a file that can act and is neither guarded nor exempted
with a reason. The CLI and the ACP agent (`atlasmind-acp --dry-run`) install a host of their own.

**An agent's command does not inherit your credentials (0.500.1).** `src/core/hostCommandEnvironment.ts` decides
the environment a model-requested command is started with on the host — `runCommand` (extension host and CLI)
and the ACP agent process. `HOST_COMMAND_ENV_RULES` withholds every credential-shaped name (AtlasMind's CLI
secret-store names, the variables its adapters read, `*_API_KEY`/`*_TOKEN`/`*_SECRET`/… case-insensitively) and
every value the secret redactor recognises, strips `user:password@` from a proxy, and names the rule for each.
Only names in the machine-scoped `atlasmind.terminal.passEnvironment` pass regardless. What you start yourself
keeps your environment (`HOST_COMMAND_ENV_UNCHANGED_PATHS`).

**Sandboxed execution has a pure core (0.498.3).** `src/core/sandboxPlan.ts` decides where an agent command
runs; since 0.500.0 the runner below acts on it. An attestation
(`SANDBOX_ATTESTATION_RULES`) needs a Linux engine, a known user mapping, an image pinned by `sha256` digest
(a tag is refused, never resolved) present locally, a passing canary and a reading under ten minutes old.
`buildSandboxArgv` emits one constant shape — no network, no capabilities, no privilege escalation, read-only
root, pid/CPU/memory limits, never a pull, exactly one `--mount` of the worktree root (never home, a
credential folder, an engine socket or the ssh agent), an allowlisted environment — and `planExecution`
under `require` returns the sandbox or a refusal, never the host. There is no `prefer` mode.
`SANDBOX_INTERACTION_RULES`: dry run still wins, taint is not relaxed, scheduled routines are unchanged, and
approvals loosen only through the opt-in below (0.501.0).

**The engine can be checked (0.499.0).** `src/core/sandboxProbe.ts` takes one reading on
request — **AtlasMind: Check Execution Sandbox** (`src/views/sandboxCheckCommand.ts`): Docker then Podman under
`auto`, `info` read by the local CI runner's own parser, the pinned image looked for **locally** (never pulled),
and a canary built by `buildSandboxArgv` itself, so the real shape is what is proved. The canary is an effect, so
a dry run does not start it and the sandbox reads unavailable. The image, engine and limits are machine-scoped
(`atlasmind.sandbox.*`); `mode` takes the tightest scope. The report lists every rule — passed, failed with its
reason, or not evaluated — and what to do. Readings live in memory for ten minutes.

**Enforced under `require` (0.500.0).** `src/core/sandboxRunner.ts` is installed at activation beside the dry-run
host, and every covered path asks it (`SANDBOX_COVERED_PATHS`): `runCommand` runs an agent's command in the
container or refuses it, a routine step runs as `sh -c <step>` with its run's folder (a scheduled run's worktree)
mounted, and a debug launch, an ACP agent's command and a managed-terminal follow-up are refused because they
would run outside it. Under `off` nothing changes and no engine process starts. A `SandboxSession` freezes the
settings and the attestation one decision rests on, and `SkillExecutionContext.withSandbox(session)` binds it the
way `withResolutionRoot` binds a worktree; only a session the host opened itself is honoured, and an expired
one is refused, never re-probed. A stale reading
is re-taken once, shared, within three minutes. Dry run wins before anything is probed. A timed-out container is
removed by its own name, closing the window removes live ones, and the activation sweep removes only labelled
containers older than any command may run. `SANDBOX_HOST_PATHS` says what stays on the host and why: git tools,
operator-started surfaces, MCP tools, model-written skills and the CLI.

**Approvals loosen only for a confirmed sandbox, and only if you opt in (0.501.0).**
`src/core/sandboxApprovalRelaxation.ts` decides whether a terminal write may skip its approval prompt:
`atlasmind.sandbox.relaxTerminalApprovals` on in your user settings, `require`, a confirmed attestation, and
`planExecution` routing this exact command to the container. `SANDBOX_RELAXATION_RULES` puts dry run, the
`allowTerminalWrite` ceiling, provenance taint and the never-bypassable list above it, so none of them can be
loosened. The gate returns the very `SandboxSession` it checked (`ToolApprovalGateResult.sandboxSession`), the
Orchestrator binds the call to it with `withSandbox` or refuses it, and the runner plans on that frozen reading —
an expiry in between is a refusal, never a run elsewhere. Each skipped prompt is audited
(`ToolApprovalAudit`, written to the output channel and `ToolExecutionArtifact.approval`).

**Installed dependencies come from a prepared volume (0.503.0).** A host's `node_modules` was built for the
host — Windows or macOS binaries a Linux container cannot load — and a fresh worktree has none, so under
`require` a command that loads installed packages (`classifyDependencyNeed`, shared with
`scheduledRoutinePolicy`) runs only with a dependency volume prepared for the folder's current lockfile, mounted
at `/work/node_modules`; without one it is refused with `dependencies-not-prepared`, never run against the host's
copy. `src/core/sandboxDependencies.ts` detects exactly one supported lockfile (npm, pnpm, Yarn 1 — symlinks,
workspaces, Bun, Yarn 2+ and several managers refused by a named rule), keys the volume
`atlasmind-deps-<16 hex>` to lockfile bytes, image digest, manager, engine, platform, owner and the scripts choice,
and calls it ready only when a recorded preparation and the engine's labelled volume agree. **AtlasMind: Prepare
Sandbox Dependencies** (`src/views/sandboxDependenciesCommand.ts`) is the only network-on step: shown in full
first, `--ignore-scripts` unless a second confirmation says otherwise, only `package.json` and the lockfile
mounted read-only, writing only into the volume; dry run holds it and a scheduled routine never runs it — it
reports "dependencies not prepared" instead. **AtlasMind: Remove Sandbox Dependency Volumes** cleans up on request.

**A model-initiated fetch goes only where it was checked to go (0.490.2).**
`src/core/egressDestinationPolicy.ts` (pure) screens a URL — `https` only, no credentials, no name that is
local by definition — and judges every literal or resolved address by its numeric value against published
private and reserved ranges, including IPv4-mapped, NAT64 and 6to4 forms; every address a name resolves to
must pass, and a name that does not resolve is refused. `src/core/egressFetch.ts` connects with a `lookup`
pinned to the vetted addresses, so DNS cannot answer differently at connect time, follows redirects by hand
and screens every hop, and drops credentials across origins. It sits under `SkillExecutionContext.fetchUrl`
and `httpRequest` in the extension host and the CLI, so `web-fetch`, `http-request` and model-drafted
skills share one rule, and `ArdClient` uses it for discovery. Lens endpoints, declared in a reviewed file,
deliberately do not.

The approval gate makes a Bypass/Autopilot click and its runtime scope one atomic transition. It settles
concurrent pending cards only when the scope covers them, the card offered that decision, and the tool is
below the non-waivable ceiling. Protected remote actions remain pending and carry the reason they still
need an explicit click; a forged webview choice is rejected by the extension host.

**About the first one.** Before it existed there were 21 places in the code that could call a model
and only one of them redacted anything first — not because the other twenty leaked, but because
nothing stopped them. A rule every caller has to remember is not a rule; it had already been forgotten
seven times. The boundary is now the only way through, and the check that keeps it that way is a test
that fails when somebody adds a twenty-second caller. See [Security](Security.md) for what it does to
each kind of context.

**About the last one.** If you run local models, AtlasMind can ask for several at once from places
that don't know about each other — the subtask scheduler, project bootstrap, background maintenance.
Ollama and LM Studio each decide what fits without knowing the other exists, and neither leaves
anything for your desktop; on a 24 GB card with no model loaded at all, Windows and a browser were
already using 9.2 GB.

The arbiter measures what's actually free, charges a model's weights once however many requests share
it, loads one new model at a time, and moves a turn to another provider rather than over-filling the
card. When the card is full of things AtlasMind did not load, it says so at once instead of waiting
for room that cannot appear. Two rules keep it honest: it **only unloads models it loaded itself** — and only when idle, out of
cooldown, and when releasing it would actually free enough — so a model you loaded by hand is never
taken away from you; and a request refused for lack of room is recorded as *the GPU was
busy*, never as *the model failed* — otherwise a working model would be marked unreliable for being
popular.

**Unsloth Studio** is the third runtime, and the only one with a key. Which runtime an endpoint is gets
decided by one rule every surface shares: what you declared, then the label, then the port. Studio's port,
8888, is Jupyter's too, so AtlasMind sends its key only after Studio has said who it is. For the arbiter,
Studio reports what is loaded but not how much memory it uses, like LM Studio. AtlasMind routes to a
model Studio has loaded, and to one it has only downloaded only when Studio's "Switch model by request"
setting is on. Whatever it holds back it reports, with the reason, on every surface that lists Studio's
models. Every request asks Studio not to run its own tools, because AtlasMind would
never see them. Its management API — downloads, quantisations, load, unload, delete — is in
`src/providers/unslothStudio.ts`, read from Studio's source and pinned to the release it was read from.

### Reading your code — Lens

**Lens** is eleven views that explain your codebase from what's actually declared in it: possible flow,
change impact, test evidence, state lifecycle, configuration resolution, change story, field wiring,
three live-service lenses, and a dashboard that ties them together.

They share one model and one visual language, which matters for a reason worth stating: **absent input
means *not assessed*, never *empty*.** A lens whose evidence was never inspected says so and raises its
own item, rather than contributing to a page that looks clear because nobody looked. Every verdict names
the declared rule that produced it, and the rule table is printed on the page so you can check the
grading.

The dashboard is read-only by construction — it runs no model, writes no file and scans no workspace.
Its webview sends only a bounded id, and the host resolves that against a catalogue it holds itself, so
no surface can trigger a command the dashboard didn't already offer.

Ten of those eleven read only what's already on your machine. **Three do not**, and they are separated
from the rest by evidence source for exactly that reason — a lens that can reach production should never
sit one row down from one that reads a file, unlabelled. **Live Contract Drift** compares the schema your
repository declares against the one a running API or database actually serves; a field the code declares
and the service doesn't serve is a dead end and a schema failure at once, and it's kept distinct from a
field the service serves that nobody declared, because those need opposite fixes. **Service Reachability**
asks which declared services answered at all. **Live Data Trust** lists the fields a service actually
serves that no classification covers — unknown sensitivity on real data, which the static Data Trust view
can't see because the field was never in a file.

They connect to Postgres and MySQL directly (Neon, Supabase, RDS, Railway, self-hosted), to vendors that expose SQL over HTTPS, or through an MCP server you already approved. The connection string lives in the OS keychain; the committed file only names the key. They read **shape only** and never a row — row counts are planner estimates the database already maintains, not a `COUNT(*)` — they're off by default, production is excluded from the default
allowed stages, and an endpoint that doesn't state its environment is treated as production. Which
services may be reached is a committed file that names a stored secret rather than holding one, and it's
the one declaration kind Atlas refuses to draft. The full boundary is in
[Security](Security.md#lenses-that-reach-a-live-service).

Several of those views read a declaration file you write yourself, and the **declaration guide** is what
tells you how. It derives its walkthrough from the five files on disk — no model, no configuration — so
it reads the same on a fresh install, and it counts only the two files that actually gate a lens, so a
project that has declared its state machines and its configuration precedence reads as finished rather
than as permanently half-done. An optional file that is *broken* is still reported as broken; "optional"
describes absence, not errors.

The guide's **Ask Atlas** drafter is the one place in Lens where a model runs, and it is a proposal path
rather than a write path. A draft is put through the same normalizer the lens itself reads the file with
and **refused whole if it fails**, because repairing it would mean AtlasMind inventing your project's
topology in a shape that then looks derived from it. Every file path the draft claims is **verified
against the workspace and dropped if it doesn't resolve** — a plausible-but-wrong path renders, draws and
leads nowhere. Any value matching a known credential shape is **withheld from the file entirely** rather
than masked at render time, since these files get committed and masking on screen would still put the
secret in the repository. Nothing is written until you've seen the whole draft with every correction
listed, and entries you wrote yourself win every collision.

### The panels

Chat, Settings, Project Dashboard, Project Ideation, Mission Control, Project Run Center, Cost
Dashboard, Model Providers, Agent Manager, UI Studio, Personality Profile, and the Lens surfaces —
plus the sidebar trees for Chat, Lens, Director, Project State, Sessions, Runs, Memory, Models, Agents,
Skills, MCP Servers and Resource Discovery.

A panel is two halves, and the browser half outlives the extension half. VS Code brings a webview and
its rendered DOM through a window reload or an extension update; it does not bring the object that
registered `onDidReceiveMessage`. Such a panel comes back looking healthy and is inert — hover works,
moving between its pages works because that is local, nothing throws — while every message it posts
lands nowhere. The Project Dashboard closes that two ways: `commands.ts` registers a
`WebviewPanelSerializer` for `PROJECT_DASHBOARD_VIEW_TYPE`, paired with the manifest's matching
`onWebviewPanel:atlasmind.projectDashboard` activation event, so a restored panel is re-attached to a
live host (re-applying `webview.options`, which a restored panel does not keep, and reading nothing out
of the restored webview, since the snapshot is rebuilt from the workspace anyway); and the webview arms
a watchdog on refreshes and Workflow setting/configuration actions, so silence is rendered as silence rather than as a
spinner that never stops. Any inbound message counts as proof of life, not only a final result.

Project Dashboard Atlas actions have one host-owned dispatch boundary. The browser posts only its existing
bounded action or record id; `projectDashboardPanel.ts` rebuilds the prompt and passes it to
`openDashboardChat()`, which resolves the per-workspace `atlasmind.dashboard.chatDestination` through the
pure planner in `webviewUtils.ts`. AtlasMind is the default and is always opened with immediate submission —
the icon click is the submit gesture. The other fixed route is VS Code Chat's current target. Named third-party
choices exist only when an installed manifest declares a chat participant or chat session; arbitrary extension
commands are never accepted as configuration. Contribution ids use a closed token grammar, labels are bounded,
and the selection is re-resolved on every click so a removed or malformed target refuses without sending.
External routes receive the generated prompt only, not AtlasMind-only context/direct-response objects, and run
under that service's privacy, routing, cost, and approval controls.

The **Editions** page is the designed public product, not another release log. A versioned local document
under `project_memory/product/release-matrix.json` records offering columns (tiers, expansions, DLC,
plugins, bonuses, or custom shapes), feature rows, and explicit entitlement cells. The pure
`src/core/releaseMatrix.ts` model sanitizes and bounds every record, rejects workspace-file traversal,
refuses future schemas, and derives decision coverage plus per-offering readiness without treating an
absent cell as an exclusion. `src/core/releaseMatrixImport.ts` ranks likely workspace design documents,
parses explicit Markdown matrices, row-oriented package gates, tier lists, and structured JSON, proposes
conservative roadmap/Issue relationships, and merges reviewed selections without replacing existing
decisions. Combined declarations such as `Free/Starter:` create separate offering relationships for the
declared feature list. The host explicitly includes root documents, deduplicates them against the bounded
recursive scan, checks real paths, offers a native source chooser, retains previews only in memory, and re-reads the
source digest plus current matrix and relationship evidence before a confirmed import. The browser may
name a matrix entity and a stored file/Issue-link index, but cannot choose a filesystem path, Issue number,
or roadmap text. Roadmap links store durable node ids; matrix removal and roadmap removal remain separate
confirmed acts, and unlinking an Issue changes neither the Issue nor the feature.
The import click and import-preview reply intentionally use separate dispatchers: the click path posts
the opaque scan request, and `handleSecondaryMessage` receives the host-owned preview.

The Versions page uses the same boundary for its public-version portfolio. It sits beside Release under
**Ship & record**, with a declared cross-page route from Release. The host joins refreshed GitHub
release records to roadmap gates, the gate routes already used by the Roadmap page, and graph records that
name filed plans. Drafts are not public versions; previews stay visible but do not become DORA deployments.
A missing gate leaves progress unknown rather than 0%. Version actions carry only a tag or roadmap node id:
the host rebuilds the GitHub URL, confirms the tracked-file write for a new empty gate, resolves plan paths,
and constructs the bounded evidence prompt used by **Ask AtlasMind to review**.

Settings and Dashboard resolve the stored destination through the same precedence rule: an explicit registered
configuration value, then a validated workspace-state fallback, then the manifest default. The fallback is only
for an Extension Development Host whose outer window has not registered a newly contributed setting; it lets the
displayed Codex choice take effect immediately, while a successful registered save clears it.

Participant contributions are reduced to one primary service route per extension, with internal editor,
notebook, agent, and terminal IDs retained as compatibility aliases; distinct chat sessions remain separate.
Chat settings uses the shared Atlas prompt button as both the visual reference and live test control. Its
webview message contains only the selected destination id. The extension host re-resolves that id
against installed declarative chat contributions, supplies a fixed test prompt, and dispatches it through the
same pure planner as a Dashboard action; browser-supplied prompt text or command ids are never accepted.

UI Studio retains the original `atlasmind.openWebsiteStudio` command id and
`project_memory/domain/website.json` path for compatibility. Format v6 added a revisioned,
target-independent `UiDesignGraph` behind the explicit interface profile. Website, web-app, mobile,
desktop, editor-extension, embedded and other profiles share screens,
flows, content design, Markdown copy, wireframes, design-system decisions and an implementation guide.
Only a website profile renders SEO, stack setup, hosting, Delivery comparison and n8n. Content writes
carry no path: the host resolves a bounded screen id through `WebsiteContentManager`, derives the file,
and refuses a save when its expected body no longer matches disk. Missing files are create-only and
placeholder-only.

Format v7 adds bounded typed colour, typography, spacing, radius, shadow, motion, and breakpoint tokens to
that graph. Definitions remain target-independent structured values. Aliases may only resolve through the
same kind to a direct value; the host refuses missing targets, cross-kind links, cycles, invalid values,
duplicates, and excess definitions. The v6 → v7 migration adds an empty collection and never invents a
design system.

Format v8 adds reusable component definitions and explicit node instances to that same revision boundary.
Definitions declare a closed root kind, typed properties, variants, bounded slots, and supported states; they
contain no markup, CSS, source path, or executable value. Instance resolution applies defaults, then variant
values, then bounded overrides and retains the source of each property. The v7 → v8 migration adds an empty
collection and invents no component or instance.

Format v9 adds optional node-owned empty/loading/error/success presentations with bounded title, body, action
label, and visible maturity. One declared state may be selected for design review. These facts complement the
screen Markdown file and remain separate from component interaction appearance. The 8 → 9 migration changes
only the version and invents no copy; approved copy containing an unresolved placeholder is refused/downgraded.

Format v10 adds bounded preview-only content collections and explicit node bindings for title, body, and action
slots. Field schemas and sample records are target-independent graph facts, never production data or connector
configuration. Safe editor commands refuse removing a collection, record, or field used by a node; sanitation
retains well-shaped stale references so owning-node diagnostics can report missing collections, records, fields,
values, and empty/loading/error/success designs. The 9 → 10 migration adds an empty authority and invents no data.

Format v11 adds bounded asset metadata and stable node assignments. Each record declares a closed media kind,
positive intrinsic dimensions, crop mode, 0–100 focal point, alt/decorative intent, maturity, and either a
normalized workspace-relative reference or credential/query/fragment-free HTTPS reference. Asset create,
replace, delete, and assignment use exact revisioned commands; in-use deletion is refused. Stale ids and missing
alt text remain owning-node diagnostics. The 10 → 11 migration adds an empty library and never scans files or
invents assignments or copy.

Format v12 adds a separate revisioned repository-mapping authority to the implementation guide. One mapping
names a component, token, or node, a closed adapter, a normalized workspace-relative source file, an optional
symbol, declared coverage/limitations, and—for components—bounded prop/slot correspondences. The 11 → 12
migration adds revision zero and an empty collection; it scans no source and invents no relationship.

`uiRepositoryMapping.ts` owns those declarations and their read-only divergence checks. Verification is an
exact mapping-revision command handled by the extension host: real paths must remain inside the workspace,
the target must be a regular file no larger than 2 MiB, and only SHA-256 target/source fingerprints plus graph
revision/time are retained. Source content never enters `website.json`, its Markdown mirror, the webview, or a
model prompt. Target-scoped design hashes distinguish design-only, code-only, and conflicting changes without
making unrelated graph edits look like drift. No assessment chooses a winner or grants source-write authority.

Format v13 adds an optional adapter import report to each mapping. `uiRepositoryImport.ts` conservatively
recognizes React exports/simple props/slots, literal HTML/CSS selectors/custom properties, and VS Code webview
host exports/literal web facts; custom reports unsupported. Every built-in report is partial and carries a
closed loss finding. Facts (200), findings (40), and exact-name suggestions are bounded and deterministic.
The report stores adapter, graph revision, design/source fingerprints, and time, but no source excerpt or
executable value. The 12 → 13 migration adds only `lastImport: null` to existing mappings.

`uiSurfaceScan.ts` answers the question that came *before* all of that: what is there to map. Mapping
validates a path it is given, and nothing scanned for one — so every mapping started with somebody typing a
workspace-relative path from memory, which is fine on a project you wrote last week and useless on the one
you have just been handed. Five declared rules classify by extension and location, reading a bounded head of
a file only where the path cannot answer: a stylesheet qualifies only if it declares custom properties, a
`media/` script only if it builds markup. Every candidate names the rule that claimed it and the table travels
with the report, so the list is arguable. Dependencies and build output are never entered — `out/`, `dist/`
and `coverage/` hold derived copies of the project's own UI, so a mapping onto one records a source the next
build overwrites. Bounded on directories, files and results with the truncation stated; an unreadable
directory is a miss rather than a failure. The Studio offers the result as a suggestion list rather than a
menu, so a surface the scan missed stays reachable by typing, and an empty result reads differently from an
absent scan.

The webview's exact import command carries only mapping id and expected revision. The host resolves and reads
the already mapped 2 MiB-contained source snapshot, selects the mapping's adapter, and creates the report.
Copying suggestions edits only the visible form; a separate revisioned Apply action is required. Import never
executes source, resolves dependencies, mutates the graph, accepts a browser-authored report, or writes code.

`websiteWireframePreview.ts` is the target adapter, not another authority. A closed semantic-id map supplies
colour, typography, spacing, radius, and breakpoint roles to Studio canvas and Full Preview; every other
resolved token is emitted under a hex-encoded-id custom property so punctuation cannot become CSS syntax or
collapse two graph identities onto one name.

`uiDesignGraph.ts` is the graph's untrusted-input boundary and derives the legacy page wireframe while
existing readers migrate; a valid graph is the declared winner. `uiEditCommands.ts` is the pure closed
mutation path for canvas, form, future preview, and model-proposed edits. Drawing, frame/reparent, deletion,
kind, label, intent, visibility, viewport geometry/visibility override set/reset, undo, and redo commands
name the revision they read and pass an exact parser; the webview never submits a graph patch. Invalid
targets refuse, and bounded undo/redo never rewinds revision. Typed token add/set/delete uses that same exact
path and history: the host validates the whole dependency graph and protects a direct token while an alias
uses it. Component definition add/set/delete and node instance/slot assignment use the same boundary. The host
refuses in-use deletion and incompatible root-kind changes, bounds property/slot/state vocabularies, and
reconciles removed values deterministically. Node content-state add/update/remove and preview selection are
also exact revisioned commands; an absent presentation cannot be previewed. UI System sends definitions,
never graph patches. Collection add/set/delete and node-binding assignment use that same exact revision/history
boundary; Full Preview renders declared fixtures without a network request. Asset edits and assignments use
the same exact boundary; Full Preview projects
aspect ratio, crop, focal point, source provenance, and alt status as inert markup without fetching media or
widening its CSP. Responsive resolution applies desktop →
tablet → mobile inheritance and reports the source breakpoint for every computed property; clearing an
override restores that inherited value. A migrated tablet/mobile base changes at a wider viewport only
through an exact override, so the resolver does not turn absent intent into a design decision.
`resolveUiScreenLayout()` then projects direct children for stack, grid, and overlay containers using bounded
direction, gap, padding, columns, alignment, distribution, and size modes. A computed child rectangle names
its container in provenance and never replaces the stored free-layout fallback. Fill claims the available
axis; hug keeps the stored intrinsic rectangle until content measurement is implemented.
The 5 → 6 migration preserves every prior wireframe fact and the untouched-versus-empty distinction while
inventing no responsive, token, component, or source-mapping intent.

The Studio webview does not reproduce responsive inheritance. `websiteStudioPanel.ts` resolves every node
at all three breakpoints on the extension host and sends bounded layout/provenance plus override flags. The
override properties. The canvas can select hidden nodes and submit exact geometry/visibility set or reset
requests. Reset names `rect` or `hidden`, so the reducer preserves the other property and removes an empty
breakpoint record. Every result returns a fresh host projection. Drag, resize, and keyboard nudge at a
non-base breakpoint project the resolved rectangle optimistically, then submit it through the same exact
override command. Drawing, deletion, nesting, and parent changes remain confined to the base breakpoint.
Multi-selection alignment, distribution, and group nudge use one `set-node-frames` command containing only
bounded unique node ids and rectangles. The reducer validates the whole batch first, then advances one
revision and undo entry; multi-delete remains refused rather than inheriting new cascade semantics.
Container behaviour uses `set-node-layout`: closed enums, gap/padding 0–500, columns 1–12, nullable width
bounds 1–1000, nullable height bounds 1–4000, ordered min/max pairs, and an optional non-base breakpoint.
The Studio and Full Preview consume the same complete-screen projection; the webview can request settings
but cannot submit CSS or implement placement. Constraints retain the original rectangle and report their own
responsive provenance, so reset/undo reveals the prior drawn or intrinsic size.
Wrap is a closed `nowrap|wrap` value and sibling order is a bounded -1000…1000 integer. The resolver sorts
container children by order plus stable geometry/id tie-breakers and wraps stack runs without changing stored
array order, hierarchy, or rectangles.
Subtree duplication is one reducer command with a complete host-validated old→new identity map; it remaps
parents and offsets base plus explicit responsive rectangles before one commit. Node locks live in the graph
and are enforced by the reducer, including atomic frame batches and structural deletion that would otherwise
reparent a locked child. The browser's disabled controls are only feedback for that host-owned rule.
Multi-selection pointer drag computes one on-canvas delta, excludes the selection from snap candidates, and
submits every resulting rectangle through one `set-node-frames` command. Base and responsive moves are
therefore atomic, revision-checked, undoable, and unable to alter hierarchy.
`diagnoseUiScreenLayout()` runs over the same projected rectangles at all three breakpoints. It reports canvas
overflow, parent clipping, unintended overlap (excluding ancestors and overlay siblings), and interactive
nodes below 44px using the preview's actual fixed widths. The browser renders closed host findings and can
select their graph identities; it cannot submit or redefine a diagnostic.

Full Preview is the shared design feedback loop. `websiteWireframePreview.ts` deterministically combines
wireframe geometry, sanitized colour/type tokens, resolved component variant/state labels, selected authored
content-state copy/maturity, and escaped Markdown content. The pure renderer remains
script-free and now emits static tablet/mobile media rules by resolving the matching authoritative graph
screen, including inherited geometry, explicit visibility, and a visible-content-derived canvas height.
Graph identities used by selectors are escaped and a screen that does not own the page is ignored.
`websitePreviewHost.ts` injects the frozen `uiPreviewRuntime.ts` listener only into the
deterministic `_wireframe/` drafts. One tokenized `127.0.0.1` server exposes exactly that runtime, a
revision/selection event stream capped at eight clients, and one 512-byte selection POST accepting only the
current revision plus bounded screen/node IDs. VS Code's built-in Simple Browser reloads after a newer
successful render and shares selection with Studio after the host resolves the IDs against the saved graph;
the sandboxed desktop/tablet/mobile lab stays scriptless and is refreshed host-side.
Generated visual guides remain uninjected at separate paths and are linked from the draft index rather than
taking over its entry point.

The Project Dashboard's Delivery panel presents two related but deliberately separate views. The stage
pipeline says **where versions move** and owns guarded promotion. The detected shipping guide says **what
this project asks a newcomer to do**: prerequisites, validation, packaging, deployment and publishing,
derived from bounded local manifests, scripts, routines, workflows and the stage model. Exact repository
configuration, runtime conventions, human checks and missing blockers remain visibly different.

When **Ask Atlas** opens from a non-green working-tree step, the host re-runs one bounded
`git status --short` and rebuilds that row with live cleanliness. Copying or sending the detected
command keeps the cheaper no-probe path because cleanliness cannot change the command. This separation
prevents a tree already known to be dirty from becoming “unavailable” at the Chat handoff. If the
inspected change should be committed, `git-commit` can stage a bounded list of exact tracked or untracked
paths and commit only that list, leaving unrelated pre-staged entries untouched; broad
`.`/wildcard/path-traversal staging is refused and the approval summary names the scope.

Versioning is now explicit in both readings. A production path that requires a bump adds **Prepare
release version** to the Detected Runbook and displays the repository's exact preparation script when it
has one. The promotion resolver applies that same contract atomically across the manifest, npm root
lockfile version, formal changelog, recognised README version markers, and an existing wiki changelog,
then commits only those files. Hook logs are sanitized, secret-redacted and tail-capped before entering
the webview, while Git's capture buffer remains bounded but large enough for the full quality hook.

The Pipeline panel has a third, deliberately separate reading: `ciManager.ts` explains how CI itself
is defined, assigned and enforced. Existing GitHub Actions files are reduced to safe metadata—triggers,
branch scopes, jobs, runners, counts, timeouts, permission/concurrency flags and validation categories;
raw YAML, commands, inputs and environment values never enter the browser snapshot. A starter workflow
is a closed create-only template derived host-side from declared branches and package scripts. The
browser sends no YAML or command, the exact plan is confirmed, and `wx` prevents replacement even if a
file appears between review and write.

The **trusted workflow** — the file deciding which GitHub jobs may run on your own machine — is both
generated and reviewed by AtlasMind (`trustedLocalCiStarter.ts` and `LocalCiRunnerManager.reviewWorkflow`).
Every rule the runner enforces was previously applied to a file only a person could write, from a template
that had drifted out of compliance with three of those rules, and only at the moment of lending the
machine. Reviewing is now a filesystem read available before Docker, a GitHub sign-in or a queued job
exists, and generation derives the file from the repository's own remote, branch, expanded runner label and
declared package scripts, with action pins held as reviewed module constants rather than parsed from
anywhere. A property test asserts every generated workflow passes the runner's own validator, so prose and
policy cannot separate again. `missing`, `unreadable`, `blocked` and `ok` stay distinct outcomes — only an
absent file may be scaffolded — and a failure is rendered as one item per failed rule rather than a single
sentence. An unreviewed file reports as *not checked*, never as passing.

**A failure card is only as good as the log it could read.** GitHub returns Actions logs with their colour
codes *caret-encoded* — the literal characters `^` and `[` where the ESC byte was — and the sanitizer knew
only the real escape, so nothing was stripped. Everything downstream then failed quietly and in the
reassuring direction: the ANSI-before-redaction ordering stopped protecting CI logs, and the classifier's
word-boundary rules could not see `1 failed` through the `^[[31m` glued to it, so a log naming its failing
test reported as *unknown* above a box of raw escape garbage. The card also reported the *workflow* name
because that was all the caller passed, while every line of the log began `quality (windows-latest)<TAB>Unit
tests`. Both are fixed: the caret form is stripped, and deliberately more tightly than the real CSI grammar so a POSIX character class in a logged grep pattern is not eaten as a colour code, the
`job<TAB>step` prefix is parsed and kept out of both the rules and the evidence box, and evidence names the
failing test rather than counting failures — pattern order inside a rule chooses the evidence, and the
deciding line is the last match rather than the first.

**Every page carries a declared "Where next" strip**, rendered from the same single place as the GitHub link
row so a page cannot acquire a route nobody reviewed. Routes are declared rather than derived — a list
computed from the live snapshot would shift under the reader and could not be reviewed in a diff — and each
states the question its target answers, because a bare page name is a link somebody has to click to find out
whether they wanted it. A pull request row leads with its check rollup for the same reason: the fact that
decides whether a branch can merge belongs above the ones a reader can rarely act on.

The Pipeline page presents four views — Activity, Canvas, Tests, Runners & rules — named for what a person is doing, each tile carrying a static line saying what you do there and a visible sentence under the bar explaining its chips.
The canvas carries three switchable overlays rather than spawning sibling views: status painted from the
same runs Activity reads, routing stated per kind of check, and the delivery stages a commit travels
through after the gate. It edits nothing; the delivery stages are read-only because promotion has its own
guarded surface. Selecting a node opens its panel *beside* the graph where the window is wide enough,
stacking beneath it where it is not — below the graph, the one interaction the canvas exists for pushed
its own answer out of view. The column appears only when something is selected, so an empty gutter never
narrows the canvas for a panel that is usually absent.

The page is arranged for the person who finished setting it up, not the person starting: Activity leads
once anything has run and opens with the latest classified failure and a one-click handoff to a chat
session (log fenced as untrusted content), the setup journey folds to one line when its durable steps are
done, and routing rules are editable through a guided flow obeying the same rules as the decision engine.
Runners & rules is four numbered sections — what can run a check, where each kind goes, where opted-in workflows run this month, how much of this computer CI may use — with the routing grid, dry run and fine-tuned limits behind *Show advanced*. While setup is genuinely unfinished the borrowed-machine card leads its first section with its detail open,
because that is where the guided journey's "prepare this computer" step lands. Tests reads verdicts and
Rules decides routing, and neither is a dead end: a declared policy row opens that policy's own card on
the Testing page, expanded, since this page can say a policy is unevidenced while only that card can say
what it would take.

Routes carry a second dimension beside what they prove: **how faithfully they reproduce it**. `act` and the
borrowed machine both produce Linux-container evidence, yet one runs GitHub's own runner image and the
other emulates artifacts, caches, services and secrets — and nothing in the model could tell them apart, so
a routing rule could swap one for the other unopposed. Now a workload can demand the real thing, and
packaging and security scanning do: the first exists to produce the artifact that ships, which is exactly
what an approximation emulates, and the second would otherwise return a clean result nobody should act on.
Everything else accepts an approximation and says when it used one, because under `act` your tests really
do run — it is the orchestration around them that is emulated.

`act` is the first alternative executor with a real adapter: any workflow on the map can be run locally
with it. What AtlasMind adds is the part that decides whether the result means anything — it reads the
workflow first and says which parts `act` will not reproduce, and refuses outright where a faithful run is
impossible rather than running something else under the same job name. It plans the command and hands it to
your terminal; it does not run `act` for you, because `act` executes arbitrary workflow content with
container access, and the borrowed-machine route exists for the case where a reviewed workflow should
actually be executed.

The **Activity** view puts every route in one list, orderable four ways and filterable by outcome, with a
second shape — **By pipeline** — that collects builds by where they ran so one unhealthy pipeline reads as
a single line rather than being scattered through twenty rows. Its marks are published on the card in a
key that renders from the same table the rows do, and that key carries **two** vocabularies rather than
one: how a build ended, and how closely AtlasMind was watching. They are independent, which is the whole
point — an unobserved run has no outcome to report, so reading its question mark as a failure is the
mistake the split exists to prevent. A cancelled build is filtered as *no verdict*, never as *failed*.

The per-pipeline bar strips carry a faint time axis and are right-aligned to a fixed track, so the newest
run sits in the same position on every row. The axis states its span and the caption states what the axis
is not: bars are one per run and evenly spaced, so a burst and a steady month draw identically —
positioning them by timestamp would look more informative and would collapse every burst into a smear.

Auto-refresh is available at 1, 5 or 15 minutes and is **off by default**, because a refresh reaches
GitHub through `gh` and spends a rate limit somebody else is also using. Two gates on every tick: the
panel must be visible, and no fetch may already be in flight.

The control is a **pop-out on the Refresh button** — every steady-state refresh button, including the one
in the dashboard header, so a cadence can be set from wherever you happen to be. It was four permanently
visible buttons on this one card, which spent a row and a half on a setting most people choose once and
could not be reached from the other thirteen pages that display what it refreshes. A running cadence
shows on the caret without opening anything, because a setting that spends a rate limit must not become
invisible just because its control folded away. There used to be a third gate — the Pipeline page had to
be the active one — and it is deliberately gone: it defeated the cadence people most want, since you set
one minute to watch a run you just started and then go and do something else.

The **pull requests** page charts CI per pull request from the check rollup the tracker has fetched since
v0.200.0 and nothing displayed until now. One bar each, worst-first. A check with no conclusion is running
rather than green; skipped, cancelled and neutral get their own bucket; and an unfetched rollup is drawn
differently from a pull request reporting no checks at all, since "we did not look" and "nothing is
verifying this" must not share a pixel. What makes it trustworthy rather than merely
useful is that it records *how closely each build was watched*. The one-job runner streams its output, so
AtlasMind can report a real verdict. GitHub is polled, because its CLI has no push channel, and running
builds say so instead of pretending to stream. And the run-here route is `unobserved`: AtlasMind typed those
commands into your terminal and does not read it, so it shows a question mark and says why. A tick there
would be an invented pass on the page people check before shipping, so the rule is enforced where the record
is created and again when it is read back.

The list holds no log output — only a pointer to where the detail already lives — and local history is
per-developer, kept in workspace state rather than the committed project memory.

Which route each kind of check *should* use is recorded in a committed file, `ci-routing.json`, with a
markdown mirror beside it — a team decision arrives as a reviewed diff rather than a habit nobody wrote
down. Every decision names the rule that made it and explains why the other candidates lost.

One rule in that file is not the file's to change. **Code nobody has reviewed never falls back to a local
route, whatever the budget says.** That filter runs before the hosted allowance is even consulted and
applies to every fallback, so running out of minutes produces a refusal rather than moving somebody else's
pull request onto your computer — otherwise "fall back to local when credit runs out" would be a mechanism
by which running out of money routes hostile code onto a developer's machine. A file demanding otherwise is
reported as an error and refused at routing time, and a property test walks the guarantee over hundreds of
generated combinations.

AtlasMind can read the Actions allowance so budget-aware rules act on a real number. When it cannot — an
endpoint that needs a scope nobody granted, most often — it says *unknown* and keeps using the preferred
route. An unreadable meter is not an empty one, and treating it as one would relocate work whenever
GitHub's billing API had a bad afternoon.

The Pipeline page also models **where** a check runs, rather than assuming. Three routes are implemented —
run the project's checks here, lend this computer to one queued GitHub job, or let GitHub's own runners do
it — and each states what a pass on it actually proves. That last part is the point: a Linux container is
not evidence about Windows however green it is, so evidence class is a property of the route fixed at
declaration and no amount of passing promotes it. `act`, Buildkite and Woodpecker are listed as declared
adapter boundaries, visible so the page does not claim three routes are all there is, and never selectable
because a route with no adapter reporting itself usable would be a button that cannot work. A capability
AtlasMind has not established shows as its own mark rather than a blank, since a blank reads as "no".

Those three link to their own documentation, because they are the routes AtlasMind cannot set up for you.
The address is a constant on the route definition: the page sends a route *id* and the extension host
decides where that goes, so a row can offer a link without ever being able to choose one. The core three
stay unlinked — sending somebody to github.com to learn what "run here" means would be worse than the
silence. An executor nothing routes to also reads *optional* rather than *needs setup*, derived from your
own rules so the answer changes when your policy does; before any rules exist, an empty set means
undecided rather than unwanted, so the borrowed machine is never called optional at the moment you are
setting it up.

The simplest route finally has a button. It resolves the project's own check scripts by a published rule —
a declared aggregate wins over guessing at its parts — shows them in a confirmation, and types them into a
terminal without pressing Enter. It refuses outright if one of those scripts would leave the machine: a
button labelled "run here" must not publish, and commands that do reach outside stay on the Delivery
runbook where that is expected.

Local CI also has a guide of its own, `/localci`, listed beside Buzz, ACP and Lens in `/setup`. It has more
external prerequisites than anything else in AtlasMind, and was the only feature of that shape without one —
so the way you found a missing prerequisite was by hitting the failure it caused. Every step is derived from
your machine rather than asked for, and nothing in it installs or enables anything: each action opens the
screen where you decide, and a test asserts that. Its last step is proving a job has actually run, which is
kept out of the readiness check on purpose — a runner set up correctly and never used is ready, not faulty.
A missing GitHub CLI can be installed from the Runner view, from commands held as constants in the extension
host, shown in full before anything runs and confirmed afterwards by re-checking PATH rather than by an exit
code. Docker is deliberately not installed that way, and neither is `gh` on Debian and Ubuntu, where the
reliable route means adding a repository and keyring that AtlasMind will not script.

The same Pipeline page now has a separate **execution fabric** backed by `localCiRunner.ts`. GitHub Actions
is the connected provider and Docker is the current executor; Buildkite, Semaphore and other systems are
shown as adapter positions, not as completed runs. Opening the page remains local and passive. An explicit
inspection checks GitHub CLI availability/authentication and reads host CPU/RAM/GPU capability plus
Docker-engine CPU, memory, OS, architecture and advertised runtimes. Unchecked prerequisites stay “Not
checked” rather than becoming false missing-tool claims — and, since v0.364.0, an inspection that already
ran is remembered rather than asked for again. `localCiInspectionMemory.ts` stores the durable half of a
probe in `globalState` as a **dated observation**: the page shows when it was taken, a record describing a
different computer or one older than fourteen days is refused, and nothing restored from it can authorise
a run, because the runner inspects again immediately before it lends the machine. The trusted workflow
verdict is derived from disk on every refresh in the same pass, so neither half of the setup ladder asks
for work that was already done — and since v0.365.0, an enabled Pipeline page whose machine was never
probed and has nothing remembered runs that first inspection by itself, so a missing Docker Desktop is the
first thing on the page rather than a discovery behind a button. Capacity planning measures the
operating-system reserve on the **real host**, never on the Docker/WSL VM's view of itself (25%, never
fewer than 2 CPUs / 8 GB), applies the machine-scoped ceilings and the testing resource share
(`atlasmind.testing.resourceShare` — see below), and publishes
the exact calculation and Linux-container evidence boundary on the card. A live run finally has a **Stop**
control: removal goes through the same name-guarded remover the start path uses, so it can only ever reach
a container AtlasMind started, and a stopped run is reported honestly rather than as finished. GPU identity and trustworthy
VRAM are capability evidence only: the access policy remains disabled and Docker receives no `--gpus`.

Starting is a one-job transaction. AtlasMind reads and deduplicates GitHub's `pending` and `queued` workflow
states and requires exactly one waiting owner-authored run in total at current HEAD. A current run alongside
a stale run refuses because GitHub may assign either job sharing the label. Queue absence or mismatch returns
to a retryable ready state and carries the local/waiting SHAs for explanation. AtlasMind then re-validates
the committed workflow's trigger, repository, branch, actor, read-only permissions,
secret/OIDC absence, immutable action pins, checkout credential handling and unique dedicated label. Only
then does a modal name the run, image, resource limits and cleanup effect. The registration token streams
from GitHub CLI directly into Docker stdin; it never enters browser state or AtlasMind text. The ephemeral
container has no host mounts, Docker socket, GPU, persistent volume, ports or default labels and is bounded
by CPU, memory, swap, process, capability and privilege-escalation controls.

Reviewed pull requests reuse that fabric through a repository patch rather than a new agent-specific
executor. `localCiRepositoryPatch.ts` emits the strict config, fixed argv runner and manual workflow (in an
organisation-owned repository, which has no owner account, the workflow pins one dispatching account by id);
`reviewedPrLocalCiCommands.ts` requires a same-repository, non-draft PR into the trusted base, displays the
complete head SHA, re-reads it after approval, and binds the runner to the one newly dispatched GitHub run
id. The trusted controller is checked out at the dispatch commit (`github.sha`), while the candidate is
checked out at the approved SHA. Pipeline, Pull Requests, Settings → Testing and the slash commands all
resolve `patch`/`review` through one host allowlist. Codex, Claude, another proprietary agent interface and
a human therefore share one identity-and-SHA boundary. The job still has outbound network access for
GitHub and dependency installation; Docker is defence in depth, not permission to skip reviewing the diff.
`reviewedPrLocalCiState.ts` reads where that route stands in the open folder — contract absent, disabled,
invalid or enabled; committed; on the trusted branch; files matching this build's generator — and the
dashboard carries it beside the trusted-branch runner, so the card and the Rules executor row offer the one
step that would otherwise fail first and a wrong repository reads as a wrong repository. `requiredCheckGap.ts`
judges each open pull request against the checks its base branch requires, read from branch protection and
rulesets, so a required check nobody posted — which GitHub's rollup never lists — is named on the row with
the run that posts it, and a base branch GitHub would not answer for reads as not read rather than clear.
`localCiFailureHints.ts` reads the last lines a runner container printed against a declared rule table when
it exits non-zero — TLS interception, a full disk, a missing image, a rejected token, a duplicate name — so the
runner card names the cause and opens the guide or the image setting instead of showing a stack trace; it
never suggests disabling certificate checks. `pipelineAttention.ts` ranks the Needs-you card from those
derived states by a published table, one lead and the rest counted, absent when nothing needs a person; the
reviewed-PR card's "Check out the trusted branch" is a confirmed `git checkout` of the branch the committed
contract names, refused while the working tree is dirty. Both local CI routes write to one output channel (`localCiOutputChannel.ts`), so a dispatch and the container it led to read as one story.

**A run outlives the editor, and the next session adopts it.** Closing VS Code leaves the container
executing its job, which is kept on purpose: GitHub is waiting on real work, and killing it because a window
closed would throw away minutes of compute. What is new is that AtlasMind now looks for it again — a running
container is adopted and its output reattached, so the page shows the job instead of claiming the machine is
idle, and the result is recorded when it ends. Containers left behind by a run that crashed are listed with
a confirmed **Remove them** action and never deleted on sight, because a finished container is the only local
evidence that a run happened. Only containers matching both AtlasMind's label and its container-name shape
are ever considered, since a label is a string anybody can set on their own container.

Behind all of that sits `testResourceBudget.ts` — the sliding scale for local test execution. The container
was the only governed path; the paths that run tests **on the host** (the after-write auto-verification,
the test-run skill, "Run here") had no CPU, memory or worker governance, and Jest's and Stryker's
cores − 1 defaults are how a mutation run can black-screen a large machine. One machine-scoped slider
(`atlasmind.testing.resourceShare`) now bounds every path; the budget is the lower of the share and what
the host reserve leaves; Jest/Vitest runs get `--maxWorkers` and Stryker `--concurrency` (only where the
script's runner is recognised and it does not state its own limit); every governed Node process gets a
merged `NODE_OPTIONS` heap cap; and agent-issued commands run at below-normal priority.

Docker Desktop cleanup records who opened it. The default stops it only when AtlasMind did; the operator
may keep it open or request an always-close policy, but an unreadable inventory or unrelated running
container inhibits shutdown. Linux system services are outside this lifecycle. Windows, macOS and Linux
can host the control plane, while native Windows/macOS evidence still requires native executors.

The dashboard re-reads the effective runner permission before every snapshot. The manager remembers the
last configuration so identical reads do not reset an inspected runner, while a profile/extension-host
change invalidates readiness and requires inspection again. The webview receives the effective setting
source for explanation only and cannot submit a replacement value.

The surrounding **Pipeline Studio** is a progressive webview over those host-owned services. A four-decision
beginner route follows the real order—choose checks, prepare the computer, queue GitHub, lend one temporary
runner—then presents result reading as the follow-up. Start here derives the first incomplete decision and
shows one primary action with a compact progress strip; the full step list, specialist shortcuts, and recent
history begin collapsed. Six local subviews cover workflow, runner, tests,
analytics, and packages/monorepo context around the Start view. Runner setup explicitly says no permanent
daemon is required and separates permission, Docker, GitHub CLI/sign-in and pinned-image readiness.
The current runner action and critical blockers precede the setup disclosure. Missing prerequisites expand
that disclosure automatically; completed diagnostics collapse, while hardware, GPU, providers, resource
limits, lifecycle and evidence remain available in a separate technical disclosure.
Installation help appears only for a missing item and opens a host-allowlisted official page from an opaque
webview id; raw machine installer commands are not presented as repository steps. The page explicitly
distinguishes operating-system applications from project dependencies.
Queue guidance renders the trusted branch as prose and only complete `gh` commands as code. Standard Copy
and Send controls post no queue command string; the host rebuilds it from validated configuration. Cancel
posts only a positive run id that must still belong to the current waiting-run issue. Send writes without a
newline into a workspace-rooted terminal using the configured Windows, macOS, or Linux shell.
Accessible information disclosures reuse persisted open/focus state;
measured dials, test cells and charts have reduced-motion final states. The draggable workflow graph saves
only presentation coordinates in webview state and cannot edit or supply workflow YAML.

Workspace topology is derived from declared Node workspaces or a bounded first-level manifest scan, with
candidate paths constrained under the workspace. “Affected” means a current worktree path falls inside a
unit; it is not dependency-graph evidence. The package inventory checks only manifest, lockfile, dependency
monitor and registry-configuration presence. It never reads registry values, and external cache, approval,
vulnerability or publication state stays unconfigured until a provider adapter supplies it.

The Branches panel follows the same host-authority boundary for daily Git work. An expanded card groups
**Work** separately from **Review**, but a work button sends only the card's opaque inventory id and a
closed action name. The host rebuilds live branch, working-tree, tracking, remote and commit state before
it can switch, prepare a commit, fast-forward pull, non-force push or publish, create a branch at the
selected commit, or open GitHub's pull-request form. The compact surface never performs an automatic
commit, selects merge versus rebase, force-pushes, or bypasses remote branch protection. The owner and
toolbar share one flexible column; daily actions render as fixed-size icons whose native tooltip and
accessible label retain the complete action and safety description at narrow widths.

Branch presentation state is split deliberately: the webview copy makes re-renders immediate, while a
host-validated workspace-state copy restores saved view, sort, direction, grouping, and SCM colours after
the panel is closed and recreated. Folded local/upstream cards derive activity from the newer of their two
visible commits; recency sorting therefore describes the logical branch rather than always describing its
local ref.

Three registers record things somebody found and wrote down — the gap analysis, the tech-debt register
and the risk register — and every finding in all three can become work. **Add to roadmap** and **Raise
as issue** sit on each finding. The page names a finding by an opaque key and nothing else; the host
resolves it against the snapshot it last published, derives the wording from a declared table, and shows
the exact line in a confirmation before anything reaches a tracked file. An issue draft opens in the
composer, where the existing confirmation is still the only route to GitHub. A prefix is added only where
it changes what the sentence commits to, and provenance runs both ways: the raised item says where it
came from and routes back, the register says "on the roadmap" rather than letting the same finding be
raised twice. That link is stored on the roadmap side, because the gap analysis is regenerated wholesale
on every run and a link written there would not survive the next scan. Each register still decides what
*outstanding* means for itself — an accepted risk is a closed decision, accepted debt is work somebody
agreed to carry.

AtlasMind can also record **where the producer portal is hosted and who may read it**
(`src/core/portalHosting.ts`; the host is chosen in Settings, the audience on Dashboard → **Director**,
and both write one committed file). **Authentication is not authorisation** is the whole point:
signing in with GitHub admits every GitHub account there is, so a sign-in without an allowlist is a
public portal with a turnstile in front of it — and the turnstile is what persuades somebody to publish
the cost figures. Each host is shown with what it can *actually* enforce, read from its own
documentation on a pinned date: only **Cloudflare Pages** signs somebody in with GitHub *and*
restricts to a list you name without an enterprise plan; **Vercel** restricts to your Vercel team, a
seat per viewer; **Netlify**'s shared password is one secret that gets passed on; and **GitHub Pages**
cannot restrict at all unless Enterprise Cloud, an organization-owned private repository and a project
site all line up — and then the audience is everyone who can read the repository. A public repository
gets its own louder warning, and an unreadable visibility is treated as public. **AtlasMind declares;
the host enforces**: nothing here makes a page private, every surface says so and names the console
where the policy lives, and removing somebody from the list does not revoke their access. The audience
stores contact ids rather than addresses, and somebody who has no email or GitHub handle is reported as
unlistable rather than silently dropped.

AtlasMind can also read **what each person is carrying** (`src/core/teamWorkload.ts`, the Workload
card on Dashboard → **Director**). The roster knew who owned what and the roadmap knew what each item
was estimated to cost; nothing joined them. The first rule is not about arithmetic: **this is not a
performance measure**, it counts work somebody was *given* against capacity they *declared*, and the
card says so above the numbers. **Capacity is declared, never inferred** — nothing is derived from
commit rates, which would be surveillance wearing planning's clothes and wrong besides. Six published
rules read an allocation and **anything unrecognised stays unknown rather than being read as a full
week**; a person with no declared allocation is excluded from the verdict and counted separately, so a
tidy-looking reading cannot rest on silence. **An estimate absent is not an estimate of zero**, and
because the roadmap grades unestimated items from a rule, a derived estimate is counted but stated as
derived. **An empty rota means nothing was recorded**, not that everybody is available — the opposite
reading to capacity, and deliberately so. The window is always stated, and **overload is reported,
never resolved**: nothing here reassigns anybody.

AtlasMind can also **import absence from the rota app your team already uses**
(`src/core/rotaImport.ts`, the **Import from a calendar** button on the Workload card). Deputy, When I
Work, Google Calendar or anything else that exports an `.ics`: it reads the published iCalendar
format rather than a vendor API, so one thing works everywhere. **A rota says when you are working,
which is the opposite of an absence** — importing a shift feed wholesale would mark somebody away on
exactly the days they are rostered on, so only events naming a declared absence are imported and
everything left alone is counted and shown; a file of shifts is refused with that reason. `DTEND` is
read as non-inclusive, as RFC 5545 defines it, or every absence gains a phantom day. A date needing a
guessed timezone is refused rather than converted. **The person is chosen, never matched from the
addresses in the file**, and **nothing is fetched** — a calendar feed URL is a password, so you
download the file yourself. Importing is additive: absence you typed by hand is kept, and re-importing
updates in place.

AtlasMind can also **name a baseline and compare against it** (`src/core/baselineRegister.ts`, on
Dashboard → **Workflow**, under *What moved*). That card could only ever answer "since you last
looked" — the one span nobody chose — so *what changed since the release*, *since this branch
started*, *since the audit* could not be asked. **The comparison is the same one**, not a second
implementation, so two cards can never disagree about one fortnight. **A baseline is captured
deliberately, never on a render**, because one that moved by itself would erase the span it was made
to measure. **The age is always stated**: eleven changes over six weeks is not eleven changes today.
**Past the cap a capture is refused and names what to remove — the oldest is never evicted**, since it
is the only one that can speak about the whole project; nothing expires, and removing one is confirmed
in a dialog saying the reading cannot be recovered. A baseline captured against another repository is
**reported as not comparable here, never deleted**.

The **Ideation page** is two panes and a drawer (`src/views/projectIdeationPanel.ts`,
`media/projectIdeation.js`). The canvas sits beside a rail that follows what you click — a card shows
its inspector, a link its editor, nothing shows the prompt, and an empty board shows the brief and
the starter frames. There is no stage bar: three earlier layouts rearranged chrome above and below a
single column, and every one of them left the inspector under a canvas that filled the first screen,
so editing a card meant scrolling away from the board. The toolbar only draws; per-card actions live
beside the card; there is **one way off the board**, with the readiness reading inside it; and
everything Atlas has said lives in one drawer under the canvas that opens itself when it speaks.

AtlasMind can also hold **brand presets** (`src/core/brandPresets.ts`): one named set of colours,
fonts, spacing and radius, applied to many surfaces **by alias**. UI Studio held its visual decisions
in two places that could not agree — a flat *legacy* design system and the typed token graph beneath
it — and a preset is the object that was missing: change it and every surface aliasing it follows,
and a surface that keeps its own value is **reported as an override** rather than pretending to wear
the brand. A preset can be **read out of a stylesheet's custom properties**, naming the file and line
for every role it filled and listing what it could not read — a `var()` reference, a `rem` value, a
name matching no rule — instead of guessing. The old design system **folds into a preset at
migration, only if you had changed it**, and is projected from the default preset from then on.

The Studio's shell (0.472.0) is built around those presets and the workspace scan rather than around
steps: a **Surfaces rail** beside the canvas lists what `uiSurfaceScan` found and has not been picked
up, every surface designed here — a picked-up one records its origin in `WebsitePagePlan.source`
(`WebsitePageSource`), validated on every read and dropped whole rather than repaired — and the brands;
unnumbered views (Design, Sitemap or Screens & flows, Brands & system, Content design, Handoff,
Brief) replace the eight numbered steps, whose ids survive as renames. The boundary is
the same one every other surface keeps: a pick-up posts one path and the host re-scans and refuses any
file the scan did not itself classify; brand actions post ids only.

From the Handoff view a drawn surface can be **emitted** (`src/core/uiSurfaceEmit.ts`, 0.473.0) for
Web, Unity UI Toolkit or Godot 4 — or as a handoff specification for Unreal UMG, SwiftUI and
Compose, whose syntax was not verified. The rule is **divergence, not regeneration**: the layout
is emitted once, a manifest under `project_memory/domain/ui-emit/` records what was written, and a
second emit over changed files is refused with *Layout: owned by Unity since the emit on …*. The
words stay Studio's because every node's copy is emitted inside a region anchored by its id
(element names in HTML and UXML, scene node names in Godot — structural, since both editors
re-serialise their files and drop comments), and **Push content** patches those regions by anchor
in the file as it is now, refusing a missing anchor by name and showing a hand-edited region rather
than overwriting it. Launch plans are constant argvs filled with the workspace root and scene, run
through `spawn` with no shell after a modal that shows them.

A found surface can also be **rendered as itself** (`src/core/uiSurfaceRender.ts` +
`src/views/uiSurfaceRenderHost.ts`, 0.494.0), in a **Rendered output** card beside the canvas. A
declared rule table decides the mode and names the rule: an HTML page renders as the real file in a
companion panel with scripts off (at the webview and in a policy put ahead of the file's markup),
only its own folder loadable, refreshed on change, and labelled with its path, its time and what did
not load; a React, Vue or Svelte component renders through the project's own dev server — the `dev`
script recognised from a declared table, started only after a modal showing the exact argv, held by
dry run, opened in the built-in browser at the loopback address it printed, on a route only where
Next.js, SvelteKit or Nuxt routing makes one verifiable; a webview script, a token stylesheet and an
engine file say why not (*cannot render in the editor*, beside Launch). The webview posts a
scan-derived id and nothing else, and the full preview says it is the Studio's draft.

A found static page can also be **edited element by element** (`src/core/htmlSourceMap.ts`,
`src/core/uiSurfaceElementEdit.ts`, `src/core/uiSurfaceEditDocument.ts` + `src/views/uiSurfaceEditHost.ts`,
0.495.0). A tolerant parser maps the file to source offsets — every element's tags, attributes, how it ended
and an id from its position — and the page opens in its own panel with its scripts, handlers and script URLs
left out, each element labelled with that id, and AtlasMind's nonce'd selection script the only one that runs.
Where an element may go comes from a declared containment table over the whole HTML element index; the
palette is the Studio's blocks plus a list item and a form field; attributes come from an allowlist. Each
edit — text, attribute, insert, remove, move — is one splice against the file's offsets, confirmed with the
lines before and after, held by dry run (`source-edit`), and refused if the file changed since it was
parsed. The page posts element ids only; values are asked for in VS Code's own pickers. A framework component
is not edited in place and says so, with **Open in editor**.

Website delivery — the framework, the three hosting environments, the platform targets and the n8n
map — is a card on the Project Dashboard's Delivery page since 0.474.0, not a Studio view:
`buildWebsiteDeliveryView` grades, assesses readiness and checks drift against the pipeline on every
render, the webview posts three bounded arrays and a catalog id, and both writers of `website.json`
re-read the plan from disk at the moment of a save and touch only what they own.

AtlasMind can also take **the project in your own words** (`src/core/projectBrief.ts`, the brief
composer on an empty ideation board). Everything else it starts from is *detected* — the archetype
from manifests, the starter frames from the archetype — and none of it can know what the project is
**for**. A couple of sentences about who it is for and what should be true once it works is read into
cards, under one rule: **every card either quotes your brief word for word, or is a question.** The
quote is checked against the brief rather than trusted, and one that is not really there is **demoted
to a question rather than dropped**, with the count stated — a proposal that quietly discarded its
invented half would look like a flawless reading. **Your brief is stored exactly as you wrote it** and
never edited, which is what makes every derived card checkable against it, and the quote travels onto
the card so the provenance survives. A brief too thin to derive from is **refused with what to add**,
because asking a model to make a project out of "an app" produces one nobody described. Writing the
brief, reading it into cards and raising roadmap items are **three separate confirmations**, and no
edges are drawn between derived cards — inferring the argument as well as the content is a step too
far.

The brief is now **asked for at the start** (`src/bootstrap/projectBriefOnboarding.ts`): `/bootstrap`
asks it before any specific question, and the Get Started walkthrough has a step for it (**AtlasMind:
Describe the Project in Your Own Words**). Skipping is recorded as *not given* and nothing is filled in;
the brief is never handed to the model that drafts the other bootstrap documents. On the board, a
**From your brief** card shows the chain (`src/core/projectBriefChain.ts`) — read the brief into cards,
raise the cards that quote it as roadmap items, and optionally file a plan for each and quote the brief
in the project soul. **The chain's state is read from the files, never stored**, so it resumes wherever
they say it is. **Only a card whose quote is in the brief as it is now can become work**; questions stay
on the board. Every step shows exactly what it writes — the roadmap lines with their quotes, the plan
paths, the soul insertion — and writes nothing until confirmed; the plan is recomputed after each dialog
so what is written is what the files still support. Plan files are create-only, and the soul is appended
to (or created) and never rewritten.

AtlasMind can also **search your own source**, not just its memory of decisions
(`src/core/codebaseIndex.ts`, two new commands). **Nothing leaves your machine, and no option would
change that**: the default embedder needs no model, a local Ollama model gives genuinely semantic
results, and there is deliberately no remote embedder — offering one from a dropdown would mean
sending an entire repository to a third party. **The fallback is honest**: token-hash matching finds
shared vocabulary rather than shared meaning, says so in every result, and explains *why* when a
configured model could not be used. **A stale result is excluded, not flagged** — chunks carry their
file's content hash, and the index stores a path and a line range rather than a copy of the code, so
nothing can be returned after an edit. **Coverage travels with every search**, so three hits from a
tenth of the tree never read like three hits from all of it. **A file that looks like it holds a
credential is never indexed**, because an indexed secret is a retrievable one. And a misaligned index
— wrong vector count or width — is refused rather than built, on write and again on read.

AtlasMind also holds the six **cross-cutting utilities** — authentication, payments, transactional
email, analytics, internationalisation and accessibility (`src/core/utilityPacks.ts`, rendered on
Dashboard → **Gap Analysis**). Unlike the other architecture packs these are not project templates:
nobody starts a project called “payments”. Each opens with **the decision that comes first** and
treats libraries as answers to it — merchant of record versus payment processor, cookieless versus
identified analytics, who owns the sending domain, who translates. **Every install line is a constant
read from the vendor's own documentation on a pinned date and nothing runs one**; where a line was not
verified none is shown, because a plausible wrong package name installs somebody else's code. **What
leaves your machine is stated for every candidate.** **A capability already present is reported, never
proposed again**, and two candidates answering opposite sides of one decision are reported as two
answers — a security problem rather than a redundancy. **Accessibility is never offered as
installable**: automated tooling catches roughly 30–40% of WCAG barriers, so the pack lists tools and
then states the human half. Gates are statements about the world rather than files that exist, and
with no manifest readable every pack reads *not assessed* rather than absent.

AtlasMind can also be woken by **repository events** rather than only by somebody typing
(`src/core/ambientTriggers.ts`). A failed CI run, a new advisory, a review waiting on you, a blocker
defect: all of them happen while you are looking elsewhere. A VS Code extension does not run when the
editor is closed, so this is *ambient* rather than *background* — it works while you are in the editor
and not looking at AtlasMind. **An event is a change, not a state**: a red pipeline fires once rather
than on every check, and a condition that clears is forgotten so the same one returning later fires
again. **Deny by default, twice** — a master switch and a per-event subscription, both off. **An
ambient response never exceeds `propose`**, whatever a workflow stage permits, because nobody is
watching; a security advisory and a blocked release are capped at reporting by declaration. **A missed
window is not a backlog**, **a source that could not be read is reported as not observed rather than as
quiet**, and **spend defaults to nothing** while reporting is never capped. Nothing runs unattended:
the service returns a plan, and the notification offers a draft.

**Scheduled routines** (`src/core/routineSchedule.ts`, `src/core/scheduledRoutinePolicy.ts`,
`src/core/routineScheduler.ts`) let a routine that declares `schedule: daily at 02:00` run on its own and
report back. Ambient again, not background: it runs only while the editor is open, and a missed window is
caught up **once**, never once per missed night. The schedule is a three-form grammar, validated rather than
coerced, in local time with the zone always stated; cron is refused by name. **The file asks; three other
facts decide** — a master setting (off, user-scope only), your approval of the exact steps (a fingerprint, so
editing a step withdraws it) and a trusted workspace — and approvals live in your workspace state, never in
the committed memory. **The ceiling is `propose`**: each run happens in a new worktree on its own
`chore/scheduled-…` branch, never your working tree; a step that pushes, publishes, changes git history or
installs packages stops the run and is reported as needing you, never auto-approved. No worktree means no
run. A dry run is recorded, not executed. The executor holds no model, so an unattended run spends nothing.
It reports through the Run Center, a notification and the Overview's attention band.

A sixth register (`src/core/testCaseRegister.ts`, rendered as a card on Dashboard → **Testing**)
holds the manual half of testing. Everything else AtlasMind knows about tests is derived from files,
which is the half a machine can answer; exploratory testing, an accessibility pass with a screen
reader and a device matrix leave nothing for a scanner to grade. **Priority is derived, not asked
for** — what breaks if this is wrong, and how often the path is taken — by a published table, and
recomputed on read so a hand-edited grade does not survive. **A case that was not run is never run,
not passed**, and an unrecognised stored result reads as blocked rather than as a pass. **A result
belongs to a revision**: editing the steps bumps it, and an earlier result reads as stale rather than
staying green — a pass against steps somebody has since rewritten is a pass for a test nobody ran.
**An automated case is never given a manual result**, because its result comes from the test report;
the refusal is returned and shown rather than swallowed. **A test asset names where a credential
lives and never holds one** — anything credential-shaped refuses the whole asset, on write and on
read, since a silently scrubbed record reports success while the secret stays where it was pasted
from — and an unowned asset is unassigned rather than shared. Nothing here grades a methodology:
file-derived coverage still owns that, and a manual case is additional evidence rather than a
substitute.

A fifth register (`src/core/changeApprovals.ts`, Dashboard → **Approvals**) records who agreed to a
change and to which version of it. AtlasMind already had approvals in two senses and neither is this
one: a tool approval is a *permission* answered in seconds, a release gate is a *condition* evaluated
from evidence. **An approval here is neither** — it grants no capability, unlocks no branch and blocks
no release, because a gate AtlasMind cannot enforce is one people learn to route around. **Pending is
never read as approved**: there is no auto-approval and deliberately no timeout that grants one, and an
unrecognised status in the committed file reads as pending rather than as consent. **An approval names
what was approved** — a fingerprint of the subject's content, never the content itself, since the file
is committed and mirroring a legal draft into it would publish the thing under review. When that
content changes the approval goes **stale** rather than carrying over; the decision is neither revoked
nor edited, it simply stops describing what is there. A subject that can no longer be found reads as
**unknown**, never as still current. **Nobody is substituted**: a declared table routes each category
to a role — code to a reviewer, documentation to a maintainer, roadmap, legal and commercial to the
Director — and where the role is unheld the request has no approver and says so, because a
reassigned approver reads later as somebody having agreed. **Self-approval is permitted and always
stated**, since refusing it would make the register useless on a solo project and hiding it would let a
formality look like a review. Rejected, withdrawn and superseded are kept apart. Subjects come from a
host-derived allowlist of outstanding roadmap items and tracked documents, addressed by opaque id, so
nothing the webview sends can name a file.

A fourth register (`src/core/defectRegister.ts`, Dashboard → **Defects**) records what is *broken*, as
opposed to what was deferred. It is a local committed file rather than a GitHub issue, because an issue
needs a repository, a remote and a working `gh` while a bug is something somebody saw thirty seconds ago
and will lose if writing it down costs a network round trip; filing an issue stays a separate,
confirmed act. **Severity is never asked for** — the reporter says what the defect does (loses work,
exposes something, does not work at all, works badly, looks wrong) and how many people meet it, and an
eight-rule published table grades those two facts. The grade is **recomputed on every read**, so a
severity hand-edited into the committed file does not survive; data loss and a security exposure are
blockers whatever their reach, because the one person it happened to lost exactly as much as if it had
happened to everybody. **How reliably a defect reproduces is a separate fact and does not move its
severity** — *sometimes* says how confident we are that we can see it, not how bad it is when it
happens — and *could not reproduce* is never quietly read as fixed. **`fixed` is kept apart from
`verified`**, because a fix nobody checked is a claim, and **a defect that came back is the same defect,
reopened**: recurrence lives on the entry, since two rows would make a bug that recurred four times look
like four bugs each fixed once. Nothing is deleted — *verified*, *won't fix*, *duplicate* and *not
reproducible* record four different decisions — and nothing is gated: an open blocker reaches the
*Needs you* band as a statement, while release gates stay with the Release page. It is the one attention
group with no "never assessed" item, because recording a defect means finding one and an item no action
could satisfy would nag forever; an unused register instead supplies no group at all, so the Overview
still reads *unexamined* rather than clear.

The Roadmap page holds two different facts about the same backlog, and keeps them apart. The
**prioritised backlog** is an ordered list, and its order is the only thing that sets Atlas's default
next-work weighting. The **dependency canvas** answers a question a list cannot: which item cannot start
until another lands. Nodes carry the item, its branch name, its deadline, the days left and an estimate;
arrows carry the order. Asking for the *route* to a node hides everything that is not that node or a
prerequisite of it — completed prerequisites included, because the route is how you got here, and
everything downstream excluded, because that is a different question. Filtering, panning and switching
views are offline: the host sends every route with the snapshot, so a way of looking at the plan is never
something that can fail.

AtlasMind proposes links from three declared rules and applies none of them. A suggestion is drawn dashed,
names the rule and the evidence behind it, moves no column and blocks no node, and changes nothing until
somebody accepts it; it can never contradict a link drawn by hand, and it can never make the plan
circular. Dismissing one is remembered, since a rule-derived suggestion would otherwise reappear on the
next render. Estimates come from a published table rather than a model, with a per-node AI-assistance
toggle — the same backlog grades identically on two machines, which is what makes an estimate on a
committed plan worth comparing. Delivered work moves to its own canvas, defaulting to completion-month columns with independent pins and tree controls
and keeping the links between pieces of work, unless something outstanding still depends on it, in which
case it stays on the plan as the left-hand end of a route somebody is still walking.

Looking around never rebuilds the page. Pan, zoom and fit apply straight to the canvas transform — the
full render each zoom step used to trigger rebuilt every page's markup per wheel tick, which is what
made the canvas feel unresponsive. Zoom is anchored at the cursor (or the frame's centre, from the
buttons), so the point under it stays under it instead of the plan flying off-screen; a plain wheel
pans, because the frame does not scroll and letting the wheel fall through scrolled the whole dashboard
out from under the canvas; Shift turns a single-axis wheel horizontal. The whole card is a drag handle —
its buttons, chips and fields stay clicks — since most of a card's area is body, and a grab that only
worked on the title bar read as a canvas that mostly ignored the mouse.

Density is handled by interaction, not just layout. Clicking a card's body highlights its
neighbourhood — the card, its direct prerequisites and dependents, and every incident edge — while
everything else recedes; classes only, reapplied after each render, with nothing sent. The toolbar
search keeps matching items plus their whole connected closure and hides the rest, re-fitting on each
keystroke; like the route filter it is computed in the webview from the shipped snapshot, because a way
of looking must not be something that can fail. Fans of edges get deterministic, evenly spaced
connection points across each node's face (`rmBuildEdgePorts`, computed from the full drawn set so a
partial mid-drag repaint never shifts an untouched edge), and edges render quieter by default —
selection is what brings the ones that matter to full strength.

Four toolbar controls arrange the canvas without changing the plan. **Fit all** puts everything on
screen, measured from the frame the canvas is in and never zooming past 100% to fill space. **Snap to
grid** applies while you drag rather than on drop, and every layout constant is a multiple of that grid
so a hand-placed node lines up with an auto-aligned one. **Auto tree** re-flows the tree by *releasing* hand-placed
positions rather than writing new ones — so the result is the same deterministic layout everybody's copy
shows, and the next item added lands in its own column; drag a node again to pin it. The layout itself
is a compact Sugiyama pipeline: a prerequisite sits one step before the earliest thing it unlocks
(longest-path alone put every parentless item in one first row wider than the plan), unrelated sub-plans
lay out as separate blocks that never interleave, alternating barycentre sweeps take the crossings out,
coordinates settle children under parents so a chain reads as one straight line, and items with no links
park in a block of their own — they carry no arrows, so the block cannot be misread as dependency. The
layout is shaped for the canvas it is drawn in (`ROADMAP_REFERENCE_FRAME`, 620px tall like the frame):
the outstanding plan is laid out without slots for delivered work, which gets its own blocks beside it; a
layer too wide for the frame folds into sub-rows; and blocks pack into strips rather than one long row.
Nothing is folded or wrapped while the plan already fits two frames. On this repository's roadmap that
took the outstanding plan from 9,210 × 2,360px, where Fit all wanted 12%, to 4,330 × 1,640px at 25%. Edges anchor to each card's measured height, so an arrow enters a tall card at its middle
rather than above it. **→** and **↓**
beside it choose the direction, which is stored in the committed plan because which way a graph reads
best depends on its shape rather than on who is looking; snap-to-grid is remembered per editor, because
it only changes where your next drag lands. Every arrangement is followed by a fit, computed in the
webview from the rendered geometry: a re-flow moves every node while pan and zoom stay where they were,
so on any plan wider than the frame the entire result used to happen out of view — which is why the
arrange controls read as buttons that did nothing. The same fit runs when the plan gains an item, and
only on a genuine arrival, so redrawing does not fight the pan of somebody reading a large plan. Where
nothing is linked yet the canvas states why every item sits at one level — the tree is built from
accepted links, and a suggestion moves no node by design — and the banner that says so carries
**Calculate tree** itself, because that state is exactly where somebody concludes the canvas cannot make
a tree.

A drag ends on a `window` listener rather than on the canvas root. Bound to the root, a release over the
editor tabs, past the edge of the webview, or after a re-render removed the element holding the pointer
capture left the drag state set permanently — which read as the canvas refusing input. `lostpointercapture`
covers a swap that still happens mid-drag and a window blur covers an alt-tab away — but a snapshot
arriving mid-drag is *held* rather than applied, so a background refresh cannot swap the DOM out from
under the pointer and eat the gesture; the drag's own end applies the last one held, keeping the dropped
node where it was dropped. A graph write redraws by rebuilding only the roadmap snapshot and patching it
into the last full one (`syncRoadmapState`), because recollecting every page — git subprocesses, SSOT and
testing scans — put seconds between dropping a node and seeing it land.

`layoutRoadmapByAssignee` is a **separate layout**, for the reason `layoutRoadmapCompletion` is: the
by-person view is a way of *reading* the plan rather than the plan's own arrangement. That decides the
rule which would otherwise be wrong — stored positions are ignored, because a coordinate dragged on the
dependency canvas means something there and nothing in a lane arrangement, and honouring it would place a
node in another person's band. Depth still runs along the reading axis inside each lane, so a band is
that person's own chain and a crossing arrow is one person waiting on another. Lanes are ordered by name
(unassigned last, an unresolved id between the two) rather than by workload, so finishing something does
not reshuffle the canvas. `RoadmapNodeRecord.assigneeId` is a Director contact id, kept even when the
contact is gone — deleting somebody from the roster is not a statement that their work became
unassigned — and validated against the live roster in the host rather than trusted from the webview.
**Show completed** brings finished work back onto any roadmap view that leaves it off, and is a way of
looking rather than a change: `buildRoadmapCompletedOverlay` ships positions only — where the tree
already put each delivered item (in blocks beside the plan, so nothing on screen moves), and a by-person
layout that includes them — built after the critical path, routes and timeline, none of which read it.
Toggling it re-fits the view, because the delivered blocks sit past the edge of a plan-sized viewport. The webview filters client-side, posts nothing, and
remembers the choice per editor. **Release-gate dots** mark every roadmap card with the gates it is on,
coloured by `assignRoadmapGateColors` (`roadmapGates.ts`) from each gate's declared position — never a
hash, so two gates never share a colour and every machine agrees — with a colour key beside the Gate
picker. The host ships the colour, the webview only draws it, each dot is named by its gate, and pressing
a dot or a key sets the same offline highlight the picker does. **Find candidates**, also carrying the
AtlasMind mark, is the gate scan (`roadmapGateCandidates.ts`): per declared gate it lists the backlog
items that may belong on it, each naming the published rule that matched — what the gate already waits
on through declared links, the gate's name, the MVP foundation heuristic (MVP only, the same function the
suggested MVP route uses), shared subject with work already on the gate — ranked by the most
consequential rule, capped with the remainder stated, and saying *could not assess* rather than showing
an empty list when no rule could run. The scan ships with the snapshot; **Add to gate** posts a gate id
and item ids only, and the host re-runs the scan, refuses anything that is no longer a candidate, and
names every item in a modal before the one roadmap writer adds the tag. **Calculate tree**, carrying the AtlasMind mark, works the
whole dependency tree out from the wording of the backlog and offers it behind one confirmation naming
how many links it would add.

Every entry — canvas card and backlog row alike — carries three Atlas hand-offs (`roadmapPlanning.ts`):
**Plan** files a dedicated markdown plan under `roadmap/plans/` (a deterministic scaffold, created once
and never overwritten — `wx`), records its path on the item's graph record, and hands the drafting to
Atlas in chat; **Resolve** hands the work itself over, following the filed plan when there is one; and
**Completion check** asks for evidence that the item is actually done — a report, never a tick, because
marking work complete stays a human act on the page. Once filed, the plan is linked from the entry as
its filing record; the link sends the item's opaque id and the host resolves the path from the record,
so the page can never name a file. All three prompts fence the item text as reported content, since an
imported backlog line is third-party text. A delivered entry keeps only the Completion check.

**Items have stages, not just a checkbox.** `roadmapItemStage.ts` reads an item as `not-started`,
`planned`, `in-progress`, `awaiting-verification` or `complete`, derived from a filed plan, the item's
branch, and whether that branch merged. It is never a flag anybody sets — a status somebody ticks is
true for a week and misleading afterwards — and it never completes an item, which a property test
enforces: the checkbox stays a human act. `awaiting-verification` is the rung the Completion-check
hand-off was written for and previously had nowhere to record. With no branch inventory available the
git-dependent stages are unreachable and the reading says so, so "not started" stays distinguishable
from "not looked at". Not yet shown on the Roadmap page.

**A chat turn can outlive its window.** Closing the chat used to abort whatever it was doing — fine
when you meant to close it, and wrong for the thing it also covered: VS Code throws a sidebar view's
webview away when you click another view, so *looking away* killed the run. The view now keeps its
contents when hidden, and a chat that genuinely loses its window keeps going. That is safe because
the transcript was never the window's: every chunk is written to the chat session before it is pushed
to the browser, so reopening shows the finished answer. A detached run is given an inert host rather
than the panel learning to check whether it still has one — a missed check throws "Webview is
disposed" into the middle of a run, which is the failure being removed. It is announced in the status
bar and stays stoppable from there, because closing the window is no longer the way to stop a run.
Reopen the chat and it adopts the run outright — the answer streams in, the stop button works, and
asking something else starts a new conversation rather than interleaving two answers into one.

The chat panel answers a few turns itself rather than routing them — a roadmap status summary, a
conversation recall — and until v0.402.6 that matcher swallowed all three hand-offs: each ends with the
sentence saying the model must not tick the item off, so each carried both "roadmap" and "complete",
which was exactly the trigger. AtlasMind answered its own instruction with a status dump, and the
Completion check was unreachable by construction. The bypass is structural rather than another pattern —
a guard matching on wording is what failed, so wording cannot be what fixes it. Nothing but AtlasMind
writes a composer draft, so a prompt sent unedited from one is AtlasMind's own text and is never
intercepted; the marker is one-shot and compared by exact text, so editing the draft hands the turn back
to the operator, and a status question somebody typed is still answered deterministically as before.
A second layer narrows the matcher itself: an imperative opening a prompt — "update the roadmap to mark
the workflow item complete" — is a request to act, and was being answered with a summary of what had not
changed. The two layers are not redundant. The Completion check opens with "Check", which no list of
write verbs should contain because it asks for a report, so wording alone still swallows it and only the
structural marker keeps it reachable.

**Stated intent is not completion.** `runGoalConformance.ts` grades a run on evidence — a changed file,
a tool call, or a recorded verification — after an autonomous run ended with "I will now edit README.md"
and was reported as a completed phase. Two refusals shape it: "no files changed" is never treated as
failure, since plenty of honest work produces prose; and where nothing was observable at all (an ACP
agent runs its tools inside its own session) the run reads as unassessed rather than as having done
nothing. It reports and never blocks, retries or re-runs.

**A plan is checked against the levels the project declares.** `plannedActionCeiling.ts` compares each
planned subtask's implied action against the automation level of the stage that owns it, after an
autonomous plan proposed committing, version-bumping and pushing on a project declaring Release at
`observe`. The estimated file count was the only gate, and it measures blast radius rather than
authority. The action-to-stage mapping is shared with the chat guard rather than copied, so a push
cannot be refused in chat and permitted by the planner; an undeclared workflow, and a stage the file
does not carry, both stay silent.

The graph is an overlay. `improvement-plan.md` remains the one file that says what the work is; the
deadlines, positions and links live in `roadmap-graph.json` beside it, keyed on a durable id the backlog
line carries as an invisible comment, so a rename or a reorder no longer orphans an item's history. The
ids are written once, when the dashboard first loads — writing them on the first change left every id
provisional exactly when the first save needed it durable. A record whose anchor is hand-deleted is
repaired by text match; a record whose item left the backlog is dropped, along with the links touching
it. The view and the write resolve ids through one shared function (`resolveRoadmapItemIds`), because
the two once disagreed for unanchored items with surviving records — the same item was `slug` on screen
and `slug-2` on disk, and every save against it missed silently; an action that still cannot resolve
its node now warns and resyncs rather than doing nothing.

Secondary roadmap files are import sources, not a second authority. On first dashboard load AtlasMind
searches a bounded set of roadmap-named markdown files and files under `roadmap/` directories, excluding
the configured SSOT, dependencies, Git internals, and generated agent worktrees. Automatic parsing
refuses detailed implementation-plan scaffolds and ignores verification, acceptance, and
definition-of-done checklists; an explicit Markdown import stays broad because the user deliberately
selected its glob. It plans additions, source-link adoptions, renames, and checkbox changes, shows the
plan in labelled sections before writing, and never deletes an item or applies a conflict. Import
provenance records both the last source title and checkbox; a
source-only completion or reopen can therefore flow into `improvement-plan.md`, while a local change or
an older record with no status baseline is reported rather than overwritten.

**Check integrity** is the governed recovery path for an earlier over-broad import. It joins current
source classification to stored Markdown-import provenance, highlights only rows that can be tied to a
detailed plan or validation checklist, and asks the user to select exact entries. A second confirmation
names the roadmap and graph files before removing those rows, their node metadata, and touching edges.
Hand-written, unreadable-source, missing-source, ambiguous, and unselected work stays untouched; source
plan documents are never edited.

The same load gate writes an AtlasMind-managed roadmap block into repository-agent instructions and
seeds `AGENTS.md` if no Codex/cross-tool file exists. It names
`project_memory/roadmap/improvement-plan.md` as canonical and requires any agent changing another roadmap
to reconcile the applicable item there in the same change. Two-way instruction alignment strips this
block before merging and restores it separately, so generated policy is never re-ingested as authored
guidance.

Human ownership also follows one contract across the dashboard. Branches, active roadmap items, open
issues and pull requests, unresolved gaps, risks and debt, and documents needing attention all render
the Director's contact picker beside the work; Director → Assignments changes the same records. The
browser submits only a short-lived target token. The host resolves that token from the latest snapshot,
validates the contact, and stores a closed work-kind/id link in the Project Director assignment source
of truth. Branch tokens are checked once more against fresh Git state before saving, so a stale card
cannot assign a renamed or replaced ref.

Project State is the personal ToDo projection of that contract, and Project Director is deliberately
**not** the same list. Project State answers *what is waiting on me*: active assignments and due or
overdue follow-ups that **name** the Director contact marked as **me**, one per row under **Waiting on
you**, carrying status, priority, and a link to the work's owning page. Completed, cancelled, and
colleague-owned records are omitted, and an unowned record counts only on a solo project, where there is
nobody else it could belong to.

Project Director answers a different question: *what should be worked on first, and what is somebody
else sitting on*. Its **Work on next** group is a ranked board built by `directorPriority.ts` from a
declared rule table, and every row publishes the rule that graded it. Work that other outstanding work
declares a dependency on leads, then work past its date or with nothing recorded against it for a
fortnight, then work that is simply ready to pick up. Rows say whose the work is and how late it is,
because the flag is the fact this view exists to surface. What is holding other work up comes from the
roadmap graph's *declared* edges only — a suggested link must not tell somebody their colleague is
blocking the release — and when that graph cannot be read the view says so in its own row rather than
reporting that nothing is blocked.

The two views therefore no longer report the same number for the same reason. VS Code treats a native
tree view's `badge` as container activity and hides a view's description when the panel collapses, so
AtlasMind projects each count through the three public channels that own these locations:
`TreeView.badge` on the AtlasMind activity-bar icon, a dynamic **Project State · N waiting** title that
remains visible when closed, and a coloured file-decoration badge on **Waiting on you**. Project
Director repeats those three channels with a dynamic **Project Director · N flagged** title, counting
only what is late or holding somebody up — never the ready-to-pick-up rows, because a badge that counts
the backlog is permanently non-zero and stops being read. Dashboard owner saves refresh both trees
immediately, and external Project Director file changes follow the same path.

Tree commands use a guarded `ProjectDashboardOpenTarget`: a validated page plus an optional allowlisted
work kind and bounded stable id. Matching focus markers live on branch, roadmap, issue, pull-request,
gap, risk, debt, document, assignment, and follow-up records. The dashboard clears any presentation
filter hiding that record, scrolls and focuses it, and draws a temporary focus outline. A removed or
not-yet-loaded record safely degrades to its owning page.

**Every vital file has an owner.** Each tracked document and each artifact the repository is expected to
keep carries a chip saying who keeps it current: an explicit assignment first, then the person holding
the Director role, then you, then a stated gap. It is *derived*, not written — `project-director.json`
is committed, and seeding assignments because a page was opened would put words in somebody's mouth — so
replacing the Director re-points every unassigned file at once. A derived default is drawn as a dashed
"default" chip and a recorded one as a filled tag, because a derivation must never read as a decision.
With no Director named the file falls to you rather than to the first name on the roster, which is
frequently a bot. One confirmed action on the Delivery page records the defaults as real assignments,
showing every one before it is written.

The Delivery page's **artifact inventory** can now act on what it reports. Every row carries an
AtlasMind action, and what it asks for comes from the row's own facts. A missing document the repository
is expected to keep opens a draft that searches for an equivalent under another name first, then writes
the file from what the repository already says about itself, marking anything it cannot determine rather
than inventing it. A present file gets reviewed rather than rewritten — what is stale, missing, or
contradicted elsewhere, with "this is current" a valid answer. A produced artifact (`out/`, `dist/`,
`coverage/`, a packaged `.vsix`) is never authored: its row asks how it is produced and whether the
ignore rules are right, and the draft says so in the text the model reads. The filename opens the file
and the logo opens the hand-off; the row itself is no longer a click target, because a control nested
inside a control is invalid markup and unreachable by keyboard.

The Delivery page carries **one runbook per delivery stage**, not one for the project. Local, Staging and
Production each get their own Prerequisites → Validate → Package → Deploy → Publish columns, derived from
that stage's own record: its gates, its declared checks, its backup, its target, and whether it publishes
at all. The local runbook's *Deploy* column becomes **Run it here** — the `dev`/`start`/`watch` script or
the F5 launch path — and it never lists a publish command; uncommitted work is normal there and blocking
on a stage you promote into. A **What is different** card states what the open stage asks that the stage
below it does not, including anything the stage below requires and this one does not, and a side-by-side
table shows every stage against the same declared rule list. Switching stage is offline: the whole set is
already in the snapshot.

Detected commands can be copied, typed into a terminal, or run a column at a time, and `deliveryRunPlan.ts`
decides what a terminal is asked to do before anything is sent. The webview posts an opaque step or phase
key — which carries the stage id verbatim, so it names exactly one runbook — and the host rebuilds the
guide to resolve the command, so the page can name a step but never supply one. Send-to-terminal withholds
the newline, leaving your keystroke as the last gate on a single command; a column run names the stage in
its confirmation, lists every command in order, marks the ones that leave the machine, and states whether
the shell can stop on failure. Guarded promotion is untouched and remains the only path that executes
commands from a reviewed `delivery.json`.

Runbook phases render as collapsed disclosures whose numbered marker reflects the strongest step state.
A non-green step can be handed to Chat through its Atlas action, but the browser posts only the
step id: the host rebuilds the guide, refuses a now-green or missing id, and composes the bounded repair
draft from the current record. The same compact action is shared by Dashboard, Lens, MCP, Website
Studio, and Project Run surfaces. It is a **pill carrying two symbols** — the AtlasMind mark on the left
saying who is being asked, an intent glyph on the right saying what it will do. It was the mark alone
until v0.360.0, which named the who and never the what, so a row of these was a row of identical circles
you had to hover one at a time. The glyph narrows the meaning and never carries it alone: it is hidden
from assistive technology, and a precise `title` and `aria-label` still preserve the whole sentence for
hover, keyboard and assistive-technology users.

On the Workflow page, the **Your workflow file** card makes each stage's enablement visible without
tinting its contents: the segment outline and standard **Enabled** status tag carry the colour, while
the larger marker stays neutral. The words **Enabled** / **Disabled** and `aria-pressed` preserve the
same distinction without colour.

**The Project Dashboard header names the project rather than itself.** It used to open with a generic
44px title, a three-line description of the tabs directly beneath it, a version strip, and then two
full-width cards — one repeating the project name, one holding a 150px score ring — which is most of a
screen before the first real signal. It is one band now: your project's name is the largest text on the
page, the line under it is the project's health summary, provenance is one muted line, and the score is a
chip beside **Refresh** that opens the Score page, where the full ring lives. The band sits outside the
subtree the dashboard re-renders, so it is filled before the body is replaced — a page that fails to
render cannot leave the title blank — and everything it took from a collection is cleared when a refresh
fails, rather than being left on screen as though it were current.

**They share one design language.** Each webview is an isolated document, so a panel cannot inherit
another's stylesheet — which is how nineteen panels ended up with nineteen palettes, four of them drifted
copies of the Project Dashboard's. `src/views/dashboardTheme.ts` is now the single definition, and the
shared shell wraps every panel in it: tokens and the page frame *before* the panel's own CSS, and the
surfaces — card, header, nav, button, input, table — *after*. The ordering is the design. A panel keeps
its layout, which it legitimately owns, and loses its private palette, which it never decided on. The
Personality Profile is the one deliberate exception; its warm palette is a choice, not drift.

**Every surface has an edge you can see, in every theme.** The shell declares one boundary token,
`--atlas-boundary`, that every card, chip, chat bubble, badge and field is outlined with. It is derived
from the active theme's own text colour mixed into its background — or, in high contrast, the theme's
own contrast border — so it moves with whatever theme is installed instead of being tuned for one. It
clears the 3:1 WCAG asks of a component boundary in Dark Modern, Light Modern and both high-contrast
themes; before, a card's outline was about 1.1:1 and its fill a few percent off the page. Status colours
used as text are deepened on light themes, where VS Code's own are pastel, and accents fall back to the
contrast colours in high contrast, where the button colour is black. The test suite measures every text
colour (4.5:1) and every edge (3:1) on every panel, in all four theme kinds.

---

## Some structural rules

These are worth knowing because they explain a lot of AtlasMind's behaviour.

**Selection is not authorisation.** Choosing which tools to offer a model happens *after* eligibility and
*after* your turn's limits, so it can only ever narrow. Approval classification and the execution-time
check still run for every single call.

Selection also reads prior work in either supported session representation. A short direct Git follow-up
keeps the bounded file tools only when the legacy session text or the structured goal, summary, decisions,
and open threads show an unfinished workspace mutation. That prevents an incoherent turn with commit/push
available but no way to finish the source edit, without widening the agent ceiling or bypassing approval.

**A panel supplies data, never a command.** The dashboard can trigger a promotion and attest a check, but
it can never supply the command string that runs. What executes comes from your saved configuration, read
on the extension side. This is why a tampered panel message can't do much.

**Policy is shown, not summarised.** The Settings → Agents page renders the actual immutable guardrail
constant from the runtime, rather than a copy in the panel that could drift from what really happens.

**Registries own their thing.** The agent registry owns agent definitions, the skills registry owns tools,
the orchestrator owns execution. That separation is what lets the number of agents grow without agent
management, execution and logging collapsing into one service.

---

## Other tools driving AtlasMind

AtlasMind can be the agent rather than the client. A local tool can drive it over a standard protocol,
and it keeps agent selection, memory, model routing, tool resolution, approvals and execution on its own
side.

That endpoint opens **no network port**. Sessions are bound to a workspace and bounded. Commands the
client declares are **never launched**. Only one loop runs at a time. Safe reads follow the headless
default; anything risky asks the calling client for a **one-turn** decision — and a permanent grant is
never accepted.

---

## Where the code lives

| Path | What's in it |
|---|---|
| `src/core/` | Buzz persona teams — the persona file, the suggestion rule table, the per-turn member scope and the runtime manifest (`buzzPersonaProfiles.ts`, `buzzAgentRecommendations.ts`, `personaScope.ts`, `buzzPersonaManifest.ts`), the signed check that proves which Buzz identity runs a persona and where each stands on this machine (`buzzPersonaVerification.ts`, `buzzPersonaDeployments.ts`); Orchestration, routing, planning, safety, cost, project services, pure game-engine identity/divergence/build-log interpretation (`gameEngineIdentity.ts`, `gameEngineDivergence.ts`, `gameBuildLog.ts`), the declared game profile (`gameProfile.ts`), and CI inspection, trusted-workflow generation, the route model, routing policy, build ledger, act adapter and local CI setup guidance (`ciManager.ts`, `trustedLocalCiStarter.ts`, `ciRoutes.ts`, `ciRoutingPolicy.ts`, `ciCreditMeter.ts`, `ciBuildLedger.ts`, `ciActRoute.ts`, `nodeVersionDetection.ts`, `localCiSetupPlan.ts`, `localCiInstaller.ts`, `localCiInspectionMemory.ts`), the guarded local CI executor (`localCiRunner.ts`), the machine-wide CI gate queue, the runner version pin check and the verified TLS-inspection root (`ciGateQueue.ts`, `runnerVersionPin.ts`, `localCiTrustAnchor.ts`), where the reviewed-PR route stands in the open folder, read from files and git (`reviewedPrLocalCiState.ts`), each open pull request judged against the checks its base branch requires (`requiredCheckGap.ts`), why a runner container died, from a declared rule table over its redacted output (`localCiFailureHints.ts`), what on the Pipeline page needs a person, ranked (`pipelineAttention.ts`), who may start a local-CI job — the repository owner, or the one account an organisation-owned repository pins by id (`localCiActorGuard.ts`), the confirmed-write echo that shows an issue or pull-request write before the re-read lands (`trackerWriteOutcome.ts`), the live security advisory feed and the per-turn context breakdown and the producer-portal hosting guide (`advisoryFeed.ts`, `contextBudget.ts`, `producerPortalPlan.ts`), the defect register — what is broken, graded by a published table rather than asked for (`defectRegister.ts`), the approval register — who agreed, to which version, and what goes stale when it changes (`changeApprovals.ts`), the test-case register — the manual half of testing, its owners and the assets it needs (`testCaseRegister.ts`), the ambient event bus — what may wake AtlasMind up, how far it may go, and why it stayed quiet (`ambientTriggers.ts`), the six cross-cutting utility decisions with their date-pinned vendor facts (`utilityPacks.ts`), the retrievable codebase index and its per-developer store (`codebaseIndex.ts`, `codebaseIndexStore.ts`), the portal host declaration and its audience, and the one-press publish plan (`portalHosting.ts`, `portalPublishPlan.ts`), golden cases for an agent and the gate on an unattended rewrite (`agentEvalHarness.ts`), what each person has been asked to do against the capacity they declared, and declared absence read out of an exported calendar (`teamWorkload.ts`, `rotaImport.ts`), baselines you can name so "what changed" can be asked about a moment you chose (`baselineRegister.ts`), the project in your own words and the grounding rule for anything read out of it (`projectBrief.ts`), the chain from that brief to board, roadmap, plans and soul, planned from the files (`projectBriefChain.ts`), handing a subtask to an ACP agent with AtlasMind keeping the rollback point and its own record of what changed (`acpDelegation.ts`), which human authorised a Buzz agent (verified NIP-OA) and which Buzz identities AtlasMind no longer trusts (`buzzOwnerAttestation.ts`, `buzzRevocation.ts`), brand presets applied to many surfaces by alias and extracted from a stylesheet with a citation (`brandPresets.ts`), the roadmap dependency graph with its on-disk overlay, the chain the finish rests on and the plan against time (`roadmapGraph.ts`, `roadmapGraphStore.ts`, `roadmapCriticalPath.ts`, `roadmapTimeline.ts`, `roadmapBoard.ts`), whether the configured team can work and how much of it is used (`agentCapacity.ts`), and the git trailers that link a commit to the work it was for (`commitTrailers.ts`), and the evidence-triggered MCP capability offer (`capabilityOffer.ts`), the declared table saying where each release gate’s evidence lives and how gates rank by urgency (`releaseGateNavigation.ts`), roadmap ingestion from markdown, issues, Projects and spreadsheets with re-runnable reconciliation (`roadmapImport.ts`), the register-to-work hand-off that turns a gap, a debt entry or a risk finding into planned work (`registerHandoff.ts`), and how the project numbers its software across branches — the semver primitives plus the declared scheme, source and branch-to-channel map (`semver.ts`, `versioningPolicy.ts`), how a Windows `bin` shim is resolved to something spawnable without a shell — the module that makes model-generated command arguments unable to become commands (`windowsShimBypass.ts`), and how parallel steps are kept from writing over each other — where each one runs, the git plumbing, getting the work back and the run that ties the three together (`worktreeIsolation.ts`, `worktreeManager.ts`, `worktreeMerge.ts`, `worktreeRun.ts`) |
| `src/core/releaseMatrix.ts` | Pure schema, bounded mutations, roadmap relationship keys, and coverage/readiness metrics for the planned Editions matrix |
| `src/core/releaseMatrixImport.ts` | Pure bounded design-document ranking/parsing, roadmap and Issue matching, and preservation-first reviewed merge for Editions |
| `src/core/toolGrants.ts` | Chat tool grants: the key and scope model, the store, the installed-but-inactive listing and the published term table behind the enable chips |
| `src/views/toolGrantActions.ts` | Resolving a grant key against the live registries, the scope confirmation, revoke, and the Manage Chat Tool Access command |
| `src/core/capabilitySearch.ts` | What chat does when no installed tool fits: asks only the Agent Finders you switched on, with a short redacted query, and offers what comes back for you to review and install |
| `src/core/contextProvenance.ts` | What a task has read, and which writes and network calls need a fresh approval after it — the tables, the shared REPORTED CONTENT fence, and the release valve's rules |
| `src/core/egressDestinationPolicy.ts` | Where a fetch a model asked for may go — the URL rules and the private and reserved address ranges, judged by value |
| `src/core/egressFetch.ts` | The connection that goes only there: pinned to the checked addresses, redirects checked hop by hop |
| `src/core/dryRun.ts` | Dry run: which tool calls still run (built-in local reads only), the description the rest get instead, the context that refuses every effect, and the session's record |
| `src/core/dryRunHost.ts` | Dry run outside the tool loop: the host every routine, promotion, panel button, message, terminal send and automatic write asks, recording what it stopped in the same output |
| `src/core/hostCommandEnvironment.ts` | What an agent's command inherits on the host — every credential-shaped variable withheld by a declared rule, a proxy's password removed, a named one passed only when you list it in `atlasmind.terminal.passEnvironment`. Pure |
| `src/core/sandboxPlan.ts` | Where an agent command runs — the sandbox attestation, the commands never sandboxed, the constant-shaped engine argv, and the rule that `require` never falls back to the host. Pure |
| `src/core/sandboxProbe.ts` | Reads the container engine for the sandbox on request — engine order, the pinned image present locally (never pulled), a canary in the real argv — plus the settings reader that keeps the image machine-scoped, and the rule-by-rule report |
| `src/core/sandboxApprovalRelaxation.ts` | Whether a terminal write bound for a confirmed sandbox may skip its approval prompt — your opt-in, `require`, a confirmed attestation, this exact command routed to the container — below dry run, the terminal-write ceiling, taint and the never-bypassable list; decided on the session that will run it, and audited. Pure |
| `src/core/sandboxRunner.ts` | Under `atlasmind.sandbox.mode = require`, runs an agent's command in the container or refuses it — never on the host: one frozen session per decision, a bounded single-flight re-probe, dry run first, removal by name on a timeout or deactivation, and an orphan sweep that never touches another window's live command |
| `src/core/sandboxDependencies.ts` | The dependency volume a sandboxed command loads installed packages from: lockfile detection by named rule, the content-addressed key, readiness from a record and a labelled volume that agree, and the one network-on preparation planned in full before it runs |
| `src/core/quarantinedReader.ts` | How a long third-party result is read by a model with no tools, what its extract must look like to be believed, and how the raw text is released only after you approve |
| `src/runtime/` | The built-in agents and how the runtime is composed |
| `src/providers/` | Provider adapters (including the ACP bridge's launch-path checks, `acpAgentEnvironment.ts`), catalogues, health, local model discovery, `modelRole.ts` (what a model is *for*), the local-GPU support layer that measures VRAM and reads what each runtime has loaded, and Unsloth Studio's management API (`unslothStudio.ts`) |
| `src/skills/` | Built-in tools and skill handlers |
| `src/memory/` | Memory retrieval, scanning, redaction, persistence |
| `src/chat/` | The chat participant and interaction protocol |
| `src/views/` | Settings, dashboards, editors and sidebar surfaces, the Buzz revoke/restore commands (`buzzRevocationCommands.ts`), the Buzz persona recommend/prepare/verify commands (`buzzPersonaCommands.ts`, shown on the Director page's *Buzz agents* card), the Check Execution Sandbox report (`sandboxCheckCommand.ts`), the Prepare / Remove Sandbox Dependencies commands (`sandboxDependenciesCommand.ts`) and the Connect Unsloth Studio / Manage Unsloth Models commands (`unslothModelCommands.ts`) |
| `src/mcp/` and `src/ard/` | MCP connectivity and resource discovery, including tool pinning and the tool-description scan (`mcpToolPins.ts`) |
| `src/voice/` and `src/remote/` | Voice backends and remote control |
| `src/cli/` | The command-line tool and the agent endpoint, including the subscription agents a Buzz persona's manifest names (`manifestModelAccess.ts`), and the CI gate queue step bundled as `media/bin/atlasmind-ci-gate.mjs` (`ciGateQueue.ts`) |
| `src/acp/` | Agent-side sessions and permission brokering |
| `tests/` | Unit, integration, webview, security and regression coverage |

Shared types live in one place, and provider adapters implement one shared contract. Type definitions are
never duplicated across files.

## Project Dashboard DOM boundary

The Project Dashboard renders static controls first, then hydrates user-authored Director text with
`textContent`. Its delivery editor uses a fixed field-to-property switch. These are security boundaries,
not presentation conventions: the webview never treats a dynamic dotted path as an object write.

## Roadmap reconciliation boundary

Roadmap synchronization is implemented by `src/core/roadmapSync.ts`. The dashboard reads the explicit manifest, previews changes derived from durable item IDs and the last synchronized state, and rechecks the inputs before applying them. The graph continues to own layout. GitHub issue status uses the existing workflow write policy. See the repository roadmap sync guide for the manifest format.


The automatic secondary-roadmap scan belongs to the repository that is open, not every directory below
it. Known agent worktrees, the complete AtlasMind SSOT, common SSOT backups, and test fixtures are
excluded by path; each remaining candidate is resolved and rejected if an ancestor below the workspace
contains its own `.git` marker. This second check covers nested checkouts from tools AtlasMind has never
heard of. Repeated normalized titles become one proposal, while contradictory checkbox states are
withheld for explicit import rather than settled by file order. Automatic discovery also requires a
checkbox: bullet-only narrative documents are not flattened into work. The explicit Markdown importer
remains broad because selecting its source supplies the intent automatic discovery lacks.

---

## Related

- [`docs/architecture.md`](../docs/architecture.md) — the full service map, for contributors
- [[Contributing]] — dev setup, conventions, and how to add things
- [[Model Routing]] — how a model gets chosen
- [[Memory System]] — how memory works
- [[Tool Execution]] — the approval pipeline
- [[Security]] — the boundaries
- [[CLI]] — the terminal host

## Operational evidence discovery

Project Dashboard outcome evidence reads the complete level-two Vision and References sections of Project Soul, retaining nested subheadings and handling LF/CRLF. Testing discovery scans across workspaces up to a 10,000-file safety bound, excludes nested repositories and agent worktrees, and states when results are partial. The 600-case display limit does not cap the policy-evidence scan. Regression coverage is in `tests/views/operationsEvidence.test.ts`; score weights remain unchanged.

Ownership evidence uses one CODEOWNERS reader for the score, branch review routing, and Director seeding, checking .github, root, then docs in [GitHub precedence order](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners#codeowners-file-location). Regression checks cover all locations, precedence, empty files, and absent workspaces.

### Delivered roadmap layout and saved baseline endpoints (0.506.0)

Delivered-node management uses independent `completionPosition` pins and an optional
`completionLayout` (`chronological`, `horizontal`, `vertical`) in the graph overlay. Existing
files default to month columns. Auto tree and orientation controls reuse the deterministic layout
on the delivered subgraph; returning to completion month releases only delivered pins. Single and
group moves carry a validated `view: completed` scope. Unscoped legacy messages still address plan
positions. Each arrangement preserves the other view, and temporary drag offsets clear when views
change. The delivered Route control uses the same host-derived route lookup as the plan.

Workflow also compares **two saved baselines** through `compareNamedBaselines`, using the same
`compareObservedState` engine. Both labels and capture timestamps travel with the result; selecting
an earlier target states the reverse chronological direction. Repository identity is read from the
snapshot envelope, component coverage from the captured scope, and incompatible snapshots report
not comparable. Each changed field exposes its before/after readings; an absent reading is labelled
not observed. The host resolves both opaque ids from its local register. Selecting or comparing
never rewrites either observation, and the target can return to **Current project** at any time.


### Project-produced performance reports (0.507.0)

`src/core/performanceReport.ts` owns the bounded v1 measurement exchange format and fixed-path local
reader. The pure parser refuses incomplete reports, unsupported versions, non-finite/non-positive
values, future dates and duplicate tuples. It retains only closed metric/statistic fields plus
sanitised scenario text; raw reports and unknown fields never enter the payload. The collector uses
only the SSOT home and two fixed paths, never scans recursively, rejects symlink descendants and checks
descriptor identity/size before a capped read. It writes and executes nothing.

`collectTestingDashboardSnapshot` reads reports only when performance is enabled and the home is
unambiguous. `deriveTestingPolicyCoverage` accepts this evidence on the performance row, labels it
Measured and leaves test-file/case counts alone. `testingPolicyDetail` recognises this report independently
of JUnit and invents no passing case mix. The Project Dashboard renders an escaped measurement table;
budget compliance remains not assessed. `schemas/performance-report.schema.json` is the editor contract.
The normative format and scope are documented in `docs/game-engine-integration.md` §4.4.


### Game-shaped debt derivation (0.508.0)

`src/core/gameDebt.ts` joins a validated `GameProfile`, declared composition, caller-resolved roots,
existing source reads, confirmed `GameAssetInventoryReport`, and generic `UpstreamDivergenceReport`.
It applies the same published `DEBT_RULES` as written debt. `collectGameDebtForScan` in the Project
Dashboard binds the SSOT home and custom SSOT folder, runs only after debt-scan confirmation, and
passes bounded read-only Git calls. The collector never runs an engine or fetch. Tuning points are
explicit author markers, not inferred numeric literals.

`GameProfile.forkDebtThresholds` declares component/metric maxima without defaults. Its selector
validates finite non-negative safe integers, retains unknown entry fields, and reports unresolved
engine/upstream references. `game.md` mirrors the declarations. The debt overlay optionally stores
`evidenceDetail` and `lastGameScanNotes`. Game finding ids hash the full evidence identity; measured
counts are excluded from identity. Reconciliation requires the exact game finding to be assessed
before obsoleting it; ordinary scanned paths cannot clear it. Manual decisions/history survive count
changes. The normative bounds, policies and evidence limitations are in game-engine integration §4.5.
