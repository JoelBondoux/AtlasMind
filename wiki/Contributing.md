# Contributing

The v0.528.2 dependency review moves the ACP SDK to 2.12.0 (still stable protocol v1 through the
app API; run the ACP agent tests when touching it), ws to 8.23.1, and the Node types, ESLint,
Vitest coverage, vsce, fast-check and jsdom tooling together, with Vitest aligned to its coverage
plugin at 5.1.2. Reviewed versions are listed in
[development guidance](https://github.com/JoelBondoux/AtlasMind/blob/develop/docs/development.md#reviewed-dependency-updates).

The v0.516.7 follow-up uses ESLint 10.14.0 after reviewing the new dependency PR #276.
Historical secret-scan exceptions pin individual reviewed findings; see [Security](Security.md).

The v0.516.6 dependency review updates database/WebSocket drivers, MCP/ACP SDKs and build tooling
together. ACP SDK 2.2.0 still uses stable protocol v1 through the app API; run the ACP agent
tests when changing it, including the JSON-transport permission and cancellation regression.
The reviewed versions and Actions pins are listed in
[development guidance](https://github.com/JoelBondoux/AtlasMind/blob/develop/docs/development.md#reviewed-dependency-updates).
Dependabot should request only repository labels that already exist. Delivery policy remains in
[the repository workflow](https://github.com/JoelBondoux/AtlasMind/blob/develop/docs/github-workflow.md).

ACP agent commands and runtime pins belong in local User settings; repository settings do not
override them. Include completion-only reply checks when testing an adapter, because session
creation can succeed with an expired login or unsupported model. See [Model Routing](Model-Routing.md).

**Thanks for wanting to help.** AtlasMind is MIT licensed, has no commercial edition, and welcomes
contributions of any size — a typo fix counts.

This page covers getting set up, the conventions, and how to add the things people most often want to add.

---

## Getting set up

You'll need **Node.js 22+**, **npm 9+**, **VS Code 1.120+** and **git**. CI builds on Node 24, which is
what AtlasMind is developed against; the floor moved off 18 because the dev toolchain did — `jsdom` and
Stryker both require 22 or newer now.

```bash
git clone https://github.com/JoelBondoux/AtlasMind.git
cd AtlasMind
npm install
```

Then press **F5** in VS Code to launch an Extension Development Host with AtlasMind loaded. `@atlas`
becomes available in chat there. Both debug profiles run a finite full compile before launch and disable
the JavaScript debugger's experimental Node network inspection, avoiding both a retained heavyweight
`tsc -watch` process and the `Missing dataLength in event` inspector failure seen on VS Code 1.137.0.
The default **Run Extension** profile also disables built-in GitHub Copilot Chat and other installed
extensions because VS Code 1.137.0 with Copilot Chat 0.65.0 has an open exit-code-134 regression
([microsoft/vscode#335916](https://github.com/microsoft/vscode/issues/335916)). Choose **Run Extension
(Copilot integration)** only when testing AtlasMind's Copilot-provider path.

### The commands you'll use

```bash
npm run watch        # Watch mode — what you want during development
npm run compile      # Full build: desktop, web type-check, web bundle, and the committed media/ bundles (highlighter, CI gate queue step)
npm test             # All tests
npm run lint         # ESLint
npm run typecheck:tests # Type-check the tests (the build config only covers src/)
npm run ci:local:quick  # Compile, lint, integration audit, and full suite
```

`npm run compile` type-checks `src/` only, because that is what it builds. Tests are checked separately by
`typecheck:tests`, and the suite carries a ratcheting baseline of the errors that already exist — so a new
test that does not type-check fails `npm test` and is named in the failure, while the existing backlog does
not block anyone. If you fix some of it, lower `TEST_TYPE_ERROR_CEILING`; the baseline test will tell you
the number.

And occasionally:

```bash
npm run watch:web            # Watch the browser bundle
npm run open-in-browser      # Load the web build in Chromium
npm run test:coverage        # The CI coverage gate, locally
npm run test:mutation        # The slower mutation suite (its own vitest config; see docs/development.md)
npm run ci:local             # Complete local gate, including coverage and VSIX
npm run package:vsix         # Build a .vsix
npm run resolve:release-conflicts   # Settle a merge's version-marker conflicts
```

The committed mutation gate excludes static mutants. They were 4% of the configured mutations but the
runner projected them to consume 96% of roughly an hour because each reloads the entire suite. The normal
gate still evaluates every non-static mutant in the three selected policy modules.

BDD uses Gherkin specifications under `tests/features/` paired with matching `Scenario:` tests in the
normal Vitest suite. Keep both sides linked: a feature file alone does not prove the behavior runs.

The suite runs on **half this machine's threads** locally (`maxWorkers: '50%'` in `vitest.config.ts`) and on
the Vitest default in CI. Many of these tests write real project trees into real temporary directories, so
the default 23 workers on a 24-thread machine saturated CPU and disk together and left the editor
unresponsive for the duration — which is how a pre-commit hook gets skipped. Set `VITEST_MAX_WORKERS=<n>`
when you want the whole machine.

Run `npm ci` and then `npm run ci:local` before pushing an integration-ready change. For the full-history
secret scan and GitHub-connected path, follow
[Local CI and safe self-hosted runners](../docs/local-ci-and-safe-runners.md). The short version is
important: run directly by default and never register a persistent runner on a personal workstation. The
trusted workflow accepts only the owner's `develop` push or exact-ref manual dispatch on an isolated runner; public
pull-request code stays on provider-hosted or disposable workers.

### Your branch will conflict on the release files

Every commit here bumps `package.json` and writes release notes, so two branches doing entirely
unrelated work still collide on the same five files — `package.json`, `package-lock.json`,
`CHANGELOG.md`, `README.md`, `wiki/Changelog.md` — every time. If your branch stays open while
someone else is pushing, expect to re-merge within hours.

`npm run resolve:release-conflicts`, run mid-merge, settles exactly those: version files take the
incoming version patch-bumped, notes files keep **both** sides with yours relabelled above. It
resolves nothing else, and it refuses to report success while a marker survives — a conflict in
source, tests or docs is a real disagreement and wants you, not a script.

### Two build targets

AtlasMind builds a **Node desktop build** and a **browser web build**. Anything under `src/web/`, and any
shared module it imports, **must not use Node built-ins** — that's the most common way to break the web
build without noticing.

### Packaging

AtlasMind has real runtime dependencies. **Don't package or publish with `--no-dependencies`** unless
they've been bundled into the output first.

Transitive advisory fixes use caret-version floors in `package.json`'s `overrides` block, with matching
minimum-version assertions in `tests/packageManifest.test.ts`. Confirm the real path with
`npm ls <package> --all`, regenerate the lockfile, and require `npm audit` to return zero; do not dismiss
a Dependabot alert merely because its vulnerable package is indirect or development-only.

When CI's **Secret scan** flags a string in a test that is genuinely synthetic, read the finding first.
If the whole file exists to hold synthetic secrets, add the file to `.gitleaks.toml`'s path allowlist.
If it is one value in an ordinary test, pin that single finding in `.gitleaksignore` by the fingerprint
gitleaks prints, with a comment saying what it was. Never allowlist a pattern: that switches detection
of that shape off everywhere, including where it matters.

If `vsce package` ever shows a workspace-memory directory or a local assistant worktree such as
`.kilo/` in the package contents, treat that as a release blocker — it means project notes, fixtures,
or token-shaped test data are about to ship to every user. Fix `.vscodeignore`; do not bypass the
package secret scanner.

---

## Conventions

### TypeScript

- **Strict mode.** No implicit `any`
- **`.js` extension on every relative import** — Node16 module resolution requires it
- **`import type`** for types used only in type positions
- **One class per file** for core services
- **Shared interfaces live in `src/types.ts`.** Never duplicate a type across files

### Where things go

| Directory | What belongs there |
| --------- | ------------------ |
| `src/core/` | Core services — orchestrator, agents, skills, router, planner |
| `src/chat/` | The chat participant and slash commands |
| `src/providers/` | Model provider adapters |
| `src/skills/` | Built-in skill implementations |
| `src/memory/` | The memory manager and scanner |
| `src/mcp/` | MCP client and server registry |
| `src/views/` | Webview panels and tree views |
| `src/voice/` | Speech in and out |
| `src/bootstrap/` | Project bootstrap and import |
| `src/cli/` | The headless CLI and the agent endpoint |
| `src/acp/` | Agent-side sessions, permissions, and the messaging boundary |
| `tests/` | Test suites, mirroring the `src/` structure |
| `docs/` | Technical documentation |

### Commits

Conventional Commits:

```
feat: add new skill for Docker management
fix: prevent path traversal in memory-write
docs: update routing algorithm documentation
refactor: extract cost calculation into helper
chore: update dependencies
```

**Every commit must include:**

1. **A version bump** in `package.json` — patch for fixes, docs and refactors; minor for new features,
   commands or UI; major for breaking changes to config, agent definitions or memory format
2. **A matching `CHANGELOG.md` entry**
3. **Documentation updates in the same commit** — not a follow-up

### Branches

The workflow itself is described in [[GitHub Workflow]]. This repository's specific values:

- **`develop`** is the default branch and the normal push target
- **`main`** is release-ready only, and reached through a reviewed pull request
- Branch names are `<type>/<issue>-<slug>` where an issue exists, otherwise `feat/*`, `fix/*`, `chore/*`
- Feature PRs target `develop`. `develop` → `main` is a **release promotion**, not a feature PR
- AtlasMind stays branded Beta until 1.0.0

`main` relies on required CI and PR-only merges rather than mandatory approving reviews. That's the
**solo profile**, and it's deliberate: requiring a maintainer to approve their own work trains them to
dismiss the gate. CI is the reviewer instead.

### Releasing

Use the **Release — promote develop to main** workflow. Once that PR merges, run `npm run tag:release`.
The tag does not publish by itself: the next scheduled publish window (10:30 or 22:00 UK) runs the
release gate and publishes the release only if every check passes. See
[releasing](https://github.com/JoelBondoux/AtlasMind/blob/main/docs/releasing.md).

`publish:release` runs the gate and publishes only if it passes; it does **not** tag. There is no
way to publish around the gate.

CI authenticates to the Marketplace through Microsoft Entra ID rather than a token, so there's no
Marketplace secret in the repository. **Marketplace — verify publishing identity** checks that credential
without publishing anything, which matters because a published version can never be replaced.

---

## Documentation is part of the change

Update these in the **same commit**:

| If you change | Update |
| ------------- | ------ |
| A source file (add, remove, rename) | `README.md`, `docs/architecture.md`, `docs/development.md` |
| A command, slash command, or setting | `README.md`, `package.json` |
| A type in `src/types.ts` | `docs/architecture.md` |
| Agent or skill behaviour | `docs/agents-and-skills.md` |
| The model router or a provider | `docs/model-routing.md`, `CONTRIBUTING.md` |
| The memory system | `docs/ssot-memory.md` |
| Webview panels or tree views | `docs/development.md`, `README.md`, `docs/architecture.md` |
| Build config or dependencies | `docs/development.md`, `README.md` |
| Anything shipped | `CHANGELOG.md`, `package.json` |

The wiki mirrors the user-facing side of those and should be updated alongside.

---

## Adding a model provider

1. Create `src/providers/<name>.ts` implementing the provider contract
2. Register it in `src/providers/index.ts`
3. Add the provider ID to `src/types.ts`
4. Add model metadata to the catalogue
5. Update `docs/model-routing.md` and `CONTRIBUTING.md`

**Keep it free of direct `vscode` imports** if it should also work in the CLI, and use the shared secret
contract in `src/runtime/secrets.ts`.

The same applies to anything reachable from `src/cli/acpAgent.ts`. After changing shared core code, run
both CLI entry points with `--help` — a transitive `vscode` import compiles fine and only fails when the
headless executable starts.

Useful references: `src/providers/registry.ts` for the local provider's offline fallback and configurable
endpoint, and `src/providers/acp.ts` for a subprocess-backed provider that relies on a local install and
the agent's own authentication rather than an AtlasMind-managed key.

**Before you submit:**

- Adapter tests in `tests/providers/`
- Routing or orchestrator regression coverage if you touched failover, health, pricing or capability
  selection
- An entry in the integration monitor manifest if you've added a third-party dependency

**When changing routing heuristics**, check both low-stakes and high-stakes follow-up prompts. Free and
local models should stay attractive for simple turns without dominating later thread-based requests where
the task genuinely needs more reasoning.

**If an upstream API isn't a chat backend**, or needs modality-specific workflows, keep it on the
specialist integration surface rather than forcing it into the routed provider list.

---

## Adding a skill

1. Create the file in `src/skills/`
2. Export a factory returning a skill definition
3. Register it in `src/skills/index.ts`
4. Add tests in `tests/skills/`
5. Update `docs/agents-and-skills.md`

## Adding an agent

1. Add the agent definition in `activate()` in `src/extension.ts`, marked as built-in
2. Register it
3. Update `docs/agents-and-skills.md`

## Adding a runtime plugin

The shared runtime accepts plugin contributions through `src/runtime/core.ts` — register agents, skills or
providers, optionally listen to lifecycle events, and pass the plugin when the runtime is created. Add
tests in `tests/runtime/` and update the architecture docs.

---

## Debugging orchestration

1. **Work out where the problem actually is first** — agent selection, skill availability, provider
   routing, or tool execution — before editing shared orchestrator code
2. For autonomous-run failures, look at the Run Center state, run history and webhook events
3. Capture real editor state with the diagnostics and observability tools rather than guessing from the
   final model response
4. For race conditions and ordering problems, **add the regression test before changing concurrency**
5. For routing regressions, add coverage near the orchestrator tool tests before touching heuristics

One thing that catches people out: **failover is capped at three invoked endpoints, not three model
labels.** ACP model and effort variants share an endpoint, as do local models on the same server. Use the
recorded model attempts for diagnostics — router previews and abandoned stream fragments are not evidence
that a model actually ran.

There's no formal load-test harness yet. For performance-sensitive changes, repeated local execution plus
targeted regression tests is the current bar.

---

## Before you open a pull request

- [ ] `npm run compile` passes with zero errors
- [ ] `npm test` — everything passes
- [ ] `npm run lint` — no new warnings
- [ ] Any new test file type-checks (`npm test` enforces this; `npm run typecheck:tests` shows the detail)
- [ ] Version bumped in `package.json`
- [ ] `CHANGELOG.md` entry added
- [ ] Relevant docs updated **in the same commit**
- [ ] Conventional commit message

CI runs compile, lint and the full test suite on Ubuntu, Windows and macOS. Coverage thresholds are
enforced for the service layer — `src/core`, `src/skills`, `src/memory`, `src/providers`, `src/mcp` and
`src/bootstrap`. Webview code and chat wiring are excluded for now, until they have dedicated integration
tests.

`evals/` is deliberately outside all of that. `npx vitest run --config evals/vitest.stress.config.ts`
runs the chat-window stress battery, whose failures are **findings about the shipped surface, not
regressions** — it is a measuring instrument, not a gate, and putting it in the suite would turn every
finding into a blocked commit. Run it when you change chat, and expect it to be red.

---

## Code of conduct

Be respectful, constructive and inclusive. Standard open-source community guidelines apply.

---

## Related

- [[Architecture]] — how the system fits together
- [[Agents]] · [[Skills]] · [[Model Routing]] — the areas people most often extend
- [[GitHub Workflow]] — the workflow this repository follows
- [[Funding and Sponsorship]] — the other way to help

The Vitest VS Code alias uses `fileURLToPath` so temporary worktrees with spaces in their Windows paths resolve the same test stub as the main checkout.
