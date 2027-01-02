import type { ChildProcess } from "node:child_process";
import {
  catalogControlPlaneEventAttributes,
  catalogIntegrationJobAttributes,
  catalogIntegrationOptionQueryAttributes,
} from "@chase-sets/observability";
import type { SourceObservationTelemetry } from "./catalog-integration-observability";

const JOBS = "chase_sets_catalog_integration_jobs_total";
const CONTROL_PLANE = "chase_sets_catalog_control_plane_events_total";
const OPTION_QUERIES = "chase_sets_catalog_integration_option_queries_total";

/** What a native runner and the incumbent's services add to the worker's counters, as the collector gets it. */
export function counting() {
  let [ours, theirs]: [string[], string[]] = [[], []];
  // The native host bounds each label as the incumbent's `boundedMetricLabel` does.
  const line = (name: string, labels: Readonly<Record<string, unknown>>) =>
    `${name} ${JSON.stringify(
      Object.entries(labels)
        .map(([label, value]) => [
          label,
          String(value)
            .replace(/[^a-zA-Z0-9_.-]+/gu, "_")
            .slice(0, 80),
        ])
        .sort(),
    )}`;
  const telemetry: SourceObservationTelemetry = {
    recordProviderOptionQuery: (event) =>
      void theirs.push(line(OPTION_QUERIES, catalogIntegrationOptionQueryAttributes(event))),
    recordIntegrationJob: (event) =>
      void theirs.push(line(JOBS, catalogIntegrationJobAttributes({ ...event, operation: "integration-job" }))),
    recordBulkReviewWorkUnit: (event) =>
      void theirs.push(line(JOBS, catalogIntegrationJobAttributes({ ...event, operation: "bulk-review-work-unit" }))),
    recordControlPlaneEvent: (event) =>
      void theirs.push(line(CONTROL_PLANE, catalogControlPlaneEventAttributes(event))),
  };
  return {
    /** For the incumbent's services. */
    telemetry,
    /** Hears what a fixture says it counts for the Catalog, a name and its labels on each line of its stderr. */
    hear: ({ stderr }: ChildProcess) => {
      let rest = "";
      stderr?.setEncoding("utf8");
      stderr?.on("data", (chunk: string) => {
        const lines = (rest + chunk).split("\n");
        rest = lines.pop()!;
        for (const said of lines.filter((text) => text.startsWith('["chase_sets_catalog_'))) {
          const [name, labels] = JSON.parse(said) as [string, [string, string][]];
          ours.push(line(name, Object.fromEntries(labels)));
        }
      });
    },
    /** What each counted since this was last asked. */
    taken: () => {
      const taken = { ours: ours.sort(), theirs: theirs.sort() };
      [ours, theirs] = [[], []];
      return taken;
    },
  };
}
