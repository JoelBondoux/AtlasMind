# Dependency PR review — 2026-12-01

Three open Dependabot PRs were reviewed and consolidated in source v0.528.2 with one version and
changelog update, as the repository's every-commit versioning rule requires:

| PR | Reviewed head | Change and verdict |
| --- | --- | --- |
| [300](https://github.com/JoelBondoux/AtlasMind/pull/300) | `6f7c8c2e` | Accept `@agentclientprotocol/sdk` `^2.12.0`. Retains stable ACP protocol v1 through the app API; covered by the ACP agent suite's real JSON-transport tests. |
| [301](https://github.com/JoelBondoux/AtlasMind/pull/301) | `34cc82f7` | Accept the developer-tooling group: `@types/node` 26.6.11, `@typescript-eslint/eslint-plugin` 8.74.0, `@vitest/coverage-v8` 5.1.2 (with `vitest` aligned to `^5.1.2`), `@vscode/vsce` 4.1.1, `eslint` 10.16.0, `fast-check` 4.11.0, and `jsdom` 31.0.1. |
| [304](https://github.com/JoelBondoux/AtlasMind/pull/304) | `506dfcb0` | Accept `ws` `^8.23.1` (`@types/ws` `^8.18.2` remains compatible). |

Raising `vitest` from `^5.0.0` to `^5.1.2` moves `tests/output-schema-drift.test.ts`'s Vitest pin
from `^5.0` to `^5.1` alongside the Vitest 5.1.2 JUnit fixture. Draft PR #297 (the earlier
2026-11-25 rollup) is closed as superseded by this integration.

Added `"cross-spawn": "^7.1.2"` to `overrides` to patch critical Windows batch-file command injection
(`GHSA-ghv9-86vm-4v8m`), bringing `npm audit --omit=dev --audit-level=high` to zero findings.
