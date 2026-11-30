import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { PolicyDefinition } from "@chase-sets/platform-policy/define-policy";
import type { PolicyConsoleCrossContextSource, PolicyConsoleWritePort } from "@chase-sets/platform-policy/runtime";
import type { JsonValue } from "@chase-sets/primitives/json";

export type { PolicyConsoleCrossContextSource, PolicyConsoleWritePort } from "@chase-sets/platform-policy/runtime";

/**
 * The platform policy console is registry-driven: it lists
 * every policy registered with it (this context's own definitions and each
 * cross-context source's `definitions`), grouped by owning context, with
 * history and scheduled-revision support. The structure check
 * `scripts/check-structure/policy-console-registration.mjs` fails on a
 * `definePolicy` declaration that is neither registered nor on its reviewed
 * exception list.
 *
 * Reads go straight at each owning context's own `platform_policy_documents`
 * table -- the shared read model, one copy per context's own database --
 * using the generic query functions the machinery already exports
 * (`listPolicyRegistry`, `listActivePolicyDocuments`, `getPolicyDocument`,
 * `listPolicyDocumentHistory`). Writes delegate to that context's own,
 * already-running `PolicyRuntime` instance -- reusing its cache and its
 * event store -- instead of building a parallel one. A console revision
 * reaches a process's cache when that process applies the policy projection,
 * and otherwise within the cache's one-second age bound; while a refresh
 * fails, a process keeps serving the set it last loaded.
 *
 * Each owning context constructs its source. The `platform-api` composition
 * root supplies the pools and late service access and injects the sources via
 * the `policyConsoleCrossContext` host port. Platform Operations never
 * imports other contexts' domain code directly.
 *
 * Commercial Terms' schedules and agreements (per-account-type /
 * per-account policy keys) deliberately do NOT appear here -- they keep
 * their own `/terms` admin surface with its richer, account-targeted
 * semantics. The console links out to that
 * surface instead of listing every schedule/agreement policy key.
 */

/** The host port Platform Operations declares and `platform-api` fulfills at composition time. */
export type PolicyConsoleCrossContextPort = Readonly<{
  sources: readonly PolicyConsoleCrossContextSource[];
}>;

/** One registry entry the console renders: a resolved (context, db, definition, write port) tuple. */
export type PolicyConsoleEntry = Readonly<{
  policyKey: string;
  contextName: string;
  db: PgQueryable;
  definition: PolicyDefinition<JsonValue>;
  write: PolicyConsoleWritePort;
}>;

export type PolicyConsoleRegistryItem = Readonly<{
  policyKey: string;
  contextName: string;
  schemaSummary: string;
  status: string;
  value: JsonValue;
  effectiveFrom: string;
  effectiveUntil: string | null;
  updatedAt: string;
}>;

export type PolicyConsoleUpcomingRevision = Readonly<{
  documentId: string;
  status: string;
  value: JsonValue;
  effectiveFrom: string;
  effectiveUntil: string | null;
}>;

export type PolicyConsoleOverview = Readonly<{
  policyKey: string;
  contextName: string;
  schemaSummary: string;
  current: Readonly<{
    source: "policy" | "fallback";
    documentId: string | null;
    status: string | null;
    value: JsonValue;
    effectiveFrom: string | null;
    effectiveUntil: string | null;
  }>;
  upcoming: readonly PolicyConsoleUpcomingRevision[];
}>;

export type CreatePolicyConsoleRevisionRequest = Readonly<{
  value: JsonValue;
  status: "active" | "inactive";
  effectiveFrom: string;
  effectiveUntil: string | null;
}>;
