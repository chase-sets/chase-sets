import { execFileSync } from "node:child_process";
import { isAbsolute } from "node:path";
import type { PgQueryable } from "@chase-sets/event-core-postgres";
import { createPostgresDurableJobStore } from "@chase-sets/platform-runtime/durable-job-store";
import type { SourceObservationRouteServices } from "../route";
import type { SourceObservationBulkJobReader } from "./bulk-review-job-routes";
import {
  createSourceObservationBulkReviewJobRuntime,
  type SourceObservationBulkReviewJobRuntimeDeps,
} from "../source-observation-bulk-review-job-runtime";
import {
  createSourceObservationMergeCandidateBulkJobRuntime,
  type SourceObservationMergeCandidateBulkJobRuntimeDeps,
} from "../source-observation-merge-candidate-bulk-job-runtime";
import { buildApp, context, viewOnlyActor } from "./route-test-harness";

export const bulkStatusTables = {
  jobsTable: "catalog_source_observation_bulk_review_jobs",
  eventsTable: "catalog_source_observation_bulk_review_job_events",
  notifyChannel: "catalog_source_observation_durable_job_events",
};

export function mountBulkStatus(
  db: PgQueryable,
  actor = viewOnlyActor,
  bulkJobReader?: SourceObservationBulkJobReader,
) {
  const store = createPostgresDurableJobStore(db, bulkStatusTables);
  // Only the actual owner read services are installed.
  const observation = createSourceObservationBulkReviewJobRuntime({
    deps: { db },
    bulkReviewJobStore: store,
    promotionReapply: {},
  } as unknown as SourceObservationBulkReviewJobRuntimeDeps).services;
  const candidate = createSourceObservationMergeCandidateBulkJobRuntime({
    deps: { db },
    jobStore: store,
  } as unknown as SourceObservationMergeCandidateBulkJobRuntimeDeps).services;
  const services = {
    ...(bulkJobReader ? { bulkJobReader } : {}),
    getBulkReviewJob: observation.getBulkReviewJob,
    getBulkReviewPromotionOutcome: observation.getBulkReviewPromotionOutcome,
    listBulkReviewJobEvents: observation.listBulkReviewJobEvents,
    waitForBulkReviewJobEvents: observation.waitForBulkReviewJobEvents,
    getCatalogMergeCandidateBulkJob: candidate.getCatalogMergeCandidateBulkJob,
    listActiveBulkReviewJobs: observation.listActiveBulkReviewJobs,
    listActiveCatalogMergeCandidateBulkJobs: candidate.listActiveCatalogMergeCandidateBulkJobs,
    listCompletedCatalogMergeCandidateBulkJobs: candidate.listCompletedCatalogMergeCandidateBulkJobs,
    listFailedCatalogMergeCandidateBulkJobs: candidate.listFailedCatalogMergeCandidateBulkJobs,
  } satisfies Pick<
    SourceObservationRouteServices,
    | "bulkJobReader"
    | "getBulkReviewJob"
    | "getBulkReviewPromotionOutcome"
    | "listBulkReviewJobEvents"
    | "waitForBulkReviewJobEvents"
    | "getCatalogMergeCandidateBulkJob"
    | "listActiveBulkReviewJobs"
    | "listActiveCatalogMergeCandidateBulkJobs"
    | "listCompletedCatalogMergeCandidateBulkJobs"
    | "listFailedCatalogMergeCandidateBulkJobs"
  >;
  return buildApp(services as SourceObservationRouteServices, undefined, actor);
}

export function bulkStatusProbePath(path: string | undefined) {
  if (path !== undefined && (!isAbsolute(path) || /^[/\\]{2}/u.test(path))) {
    throw new Error("Bulk status parity requires a local absolute probe path.");
  }
  return path;
}

export function observeBulkStatus(executable: string, id: string, rows: readonly unknown[]): unknown {
  return observeBulkStatusFrame(executable, { id, rows });
}

export function observeBulkStatusFrame(executable: string, frame: object): unknown {
  return executeBulkProbe(executable, { ...frame, owner: context });
}

export function executeBulkProbe(executable: string, frame: unknown): unknown {
  try {
    return JSON.parse(
      execFileSync(executable, [], {
        env: {},
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 128 * 1024,
        input: JSON.stringify(frame),
      }),
    );
  } catch {
    throw new Error("Bulk status probe did not return one valid bounded frame.");
  }
}
