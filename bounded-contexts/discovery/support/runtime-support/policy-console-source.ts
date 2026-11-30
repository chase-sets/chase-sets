import type { PgQueryable } from "@chase-sets/event-core-postgres";
import {
  lazyPolicyConsoleWritePort,
  type PolicyConsoleCrossContextSource,
  type PolicyConsoleWritePort,
} from "@chase-sets/platform-policy/runtime";
import { queryVocabularyPolicy } from "../../features/search/domain/query-vocabulary-policy";

export function createDiscoveryPolicyConsoleSource(
  db: PgQueryable | undefined,
  getPolicies: () => PolicyConsoleWritePort | undefined,
): PolicyConsoleCrossContextSource | undefined {
  if (!db) return undefined;
  return {
    contextName: "discovery",
    db,
    definitions: [queryVocabularyPolicy],
    write: lazyPolicyConsoleWritePort(getPolicies),
  };
}
