# Catalog Integration Security Privacy Launch Gate

These are the security and privacy rules of the Catalog Control Plane: provider import, Source Observation review and promotion. Ordinary tests enforce them, so a change that breaks one fails its pull request.

## Rules And Their Tests

Paths without a folder are under `bounded-contexts/catalog/features/source-observations/`.

| Rule | Test |
| --- | --- |
| A request without an actor gets 401 and one without the action's permission gets 403. Every destructive action needs `catalog.manage`. | `api/admin/admin-control-plane-rbac.test.ts` |
| Every workbench write needs `catalog.manage` and an idempotency key, and stays on the Catalog Admin API. Destructive work asks for confirmation. | `api/admin/primary-workbench-admin-contracts.test.ts` |
| Stopped or restricted provider units refuse work. | `api/runtime-rollout-unit-enforcement.test.ts` |
| Every provider data class has a retention, redaction, access, export and logging policy. Raw payloads are not retained or exported, and credentials, seller facts, personal data and commerce values are redacted. | `api/governance/catalog-integration-data-governance.test.ts` |
| High-impact actions leave redaction-safe audit evidence. | `api/governance/catalog-integration-audit-evidence.test.ts` |
| The real-provider proof keeps no raw payloads, full URLs, credentials or provider labels, and writes nothing. | `tests/catalog-integration-real-provider-proof.test.ts` |
| Retired admin surfaces stay removed, and an unsupported deploy skew names the fallbacks it forbids. | `api/admin/primary-workbench-admin-contracts.test.ts` |
| The one-time reset stays retired, and its archived production NOT RUN record is unchanged. | `scripts/check-structure/catalog-integration-security-privacy-launch-gate.test.mjs` |

## Release Approval

No test can approve a release. The release issue records the owner, the reviewer, the time of approval and links to the real-provider proof, the no-confusion acceptance and the production rollout approval. Logs, metrics, traces, screenshots and CI artifacts that support it follow the redaction rules above.

## Retirement Meaning

For this milestone, retire, remove, deprecate, cleanup, and legacy removal mean complete deletion. Complete deletion includes runtime code, API routes, UI modules, product patterns, read-model contracts, clients, route aliases, feature flags, hidden flags, fallback branches, redirects, compatibility aliases, compatibility shims, migration shims, tests, fixtures, seeds, screenshots, documentation, runbooks, release notes, and operator instructions.

Forbidden outcomes include soft deprecation, compatibility shims, legacy support paths, one-to-one migration of retired admin behavior, raw JSON escape hatches, support-only preserved routes, documentation-only deprecation, hidden flag fallbacks, or any guidance that teaches operators to use retired behavior.

## Related References

- [Catalog Integration Admin Control Plane RBAC](./catalog-integration-admin-control-plane-rbac.md)
- [Catalog Integration Data Governance](./catalog-integration-data-governance.md)
- [Catalog Integration Audit Evidence](./catalog-integration-audit-evidence.md)
- [Catalog Integration Verification and Cleanup](./catalog-integration-verification-and-cleanup.md)
- [Catalog Integration Real-Provider Proof](./catalog-integration-real-provider-proof.md)
- [Catalog Primary Workbench Admin Contract](./primary-workbench-admin-contract.md)
