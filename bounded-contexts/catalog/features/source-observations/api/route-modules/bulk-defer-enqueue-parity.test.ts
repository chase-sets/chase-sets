import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";
import { describe, expect, it } from "vitest";
import type { SourceObservationRouteServices } from "../route";
import {
  createSourceObservationBulkReviewJobRuntime,
  type SourceObservationBulkReviewJobRuntimeDeps,
} from "../source-observation-bulk-review-job-runtime";
import { buildApp, context, manageActor, viewOnlyActor } from "./route-test-harness";

type Request = Parameters<SourceObservationRouteServices["enqueueBulkReviewJob"]>[0];
type Parent = Parameters<SourceObservationBulkReviewJobRuntimeDeps["bulkReviewJobStore"]["enqueue"]>[0];
type Units = Parameters<SourceObservationBulkReviewJobRuntimeDeps["bulkReviewWorkUnitStore"]["enqueue"]>[0];
type Step = "lookup" | "binding" | "parent" | "units";
const now = "2026-05-28T00:00:00.000Z";
const binary = process.env.CATALOG_OBSERVATION_DEFERRAL_PARITY_BINARY;
const path = "/source-observations/bulk-defer/jobs";

function fixture(matched: readonly string[] = [], failAt?: Step, actor = manageActor) {
  const trace: [Step, unknown][] = [];
  const requests: Request[] = [];
  const routeErrors: Error[] = [];
  const failure = new Error("fixture owner refused");
  let jobId: string | undefined;
  function call(step: Step, value: unknown) {
    trace.push([step, value]);
    if (step === failAt) throw failure;
  }
  const runtime = createSourceObservationBulkReviewJobRuntime({
    deps: {
      providerSendRuntime: {},
      db: {
        query: async (sql: string, args: readonly unknown[]) => {
          if (sql.startsWith("SELECT observation_id FROM catalog_source_observations ")) {
            expect(sql).toMatch(/ORDER BY observed_at DESC$/);
            expect(args).toEqual(expect.arrayContaining(["tcgdex", "base1"]));
            call("lookup", null);
            return { rows: matched.map((observation_id) => ({ observation_id })) };
          }
          if (sql.startsWith("INSERT INTO catalog_provider_send_job_bindings ")) {
            expect(args[0]).toMatch(/^job_/);
            expect(args.slice(1)).toEqual([null, null, null]);
            jobId = args[0] as string;
            call("binding", jobId);
            return { rows: [] };
          }
          throw new Error("unexpected statement in deferral fixture");
        },
      },
    },
    promotionReapply: {},
    bulkReviewJobStore: {
      enqueue: async (input: Parent) => {
        call("parent", input);
        return {
          ...input,
          status: "queued",
          result: null,
          errorMessage: null,
          createdAt: now,
          startedAt: null,
          updatedAt: now,
          completedAt: null,
        };
      },
    },
    bulkReviewWorkUnitStore: {
      enqueue: async (input: Units) => call("units", input),
    },
  } as unknown as SourceObservationBulkReviewJobRuntimeDeps);
  const app = buildApp(
    {
      enqueueBulkReviewJob: (input: Request) => {
        requests.push(input);
        return runtime.services.enqueueBulkReviewJob(input);
      },
    } as SourceObservationRouteServices,
    undefined,
    actor,
  );
  app.onError((error, c) => {
    routeErrors.push(error);
    return c.text("fixture caught store failure", 500);
  });
  return {
    trace,
    requests,
    routeErrors,
    failure,
    jobId: () => jobId,
    post: (body: unknown) =>
      app.request(path, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      }),
  };
}

const filter = {
  scope: { source: "tcgdex", status: "changed", expansionId: "base1", setId: "shadowed" },
  reason: " Needs review. ",
};

const cases: readonly {
  name: string;
  body: unknown;
  matched: readonly string[];
  expected: readonly string[];
  failAt?: Step;
}[] = [
  {
    name: "explicit IDs beat an otherwise valid scope",
    body: {
      scope: filter.scope,
      observationIds: ["\ufeffobs_z ", "obs_a", "obs_z", ""],
      context: { tenantId: "not_the_actor" },
    },
    matched: [],
    expected: ["binding", "parent", "units"],
  },
  {
    name: "routed filter keeps the owner's row order",
    body: filter,
    matched: ["obs_z", "obs_a"],
    expected: ["lookup", "binding", "parent", "units"],
  },
  {
    name: "routed filter with zero rows still queues",
    body: filter,
    matched: [],
    expected: ["lookup", "binding", "parent", "units"],
  },
  { name: "lookup failure refuses before writes", body: filter, matched: [], failAt: "lookup", expected: ["lookup"] },
  {
    name: "binding failure leaves no parent",
    body: filter,
    matched: [],
    failAt: "binding",
    expected: ["lookup", "binding"],
  },
  {
    name: "parent failure leaves no units",
    body: filter,
    matched: [],
    failAt: "parent",
    expected: ["lookup", "binding", "parent"],
  },
  {
    name: "unit failure does not issue success",
    body: filter,
    matched: ["obs_z"],
    failAt: "units",
    expected: ["lookup", "binding", "parent", "units"],
  },
];

describe("Catalog mounted bulk deferral enqueue boundary", () => {
  it("refuses an unscoped request before the continuation", async () => {
    const f = fixture();
    const response = await f.post({ observationIds: [" "], scope: { source: " " } });
    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "selection_required" } });
    expect(f.requests).toEqual([]);
    expect(f.trace).toEqual([]);
  });

  it("refuses a view-only actor even with valid IDs", async () => {
    const f = fixture([], undefined, viewOnlyActor);
    expect((await f.post({ observationIds: ["obs_a"] })).status).toBe(403);
    expect(f.requests).toEqual([]);
    expect(f.trace).toEqual([]);
  });

  it.skipIf(!binary).each(cases)("$name", async ({ body, matched, expected, failAt }) => {
    if (!binary || !isAbsolute(binary)) throw new Error("requires an absolute native probe path");
    const f = fixture(matched, failAt);
    const response = await f.post(body);
    expect(f.requests).toHaveLength(1);
    const request = f.requests[0]!;
    expect(request.action).toBe("defer");
    expect(request.context).toEqual(context);
    expect(f.trace.map(([step]) => step)).toEqual(expected);

    const jobId = f.jobId() ?? "job_unpublished_probe";
    if (failAt) {
      expect(response.status).toBe(500);
      expect(f.routeErrors).toEqual([f.failure]);
    } else {
      expect(response.status).toBe(202);
      expect(f.routeErrors).toEqual([]);
      await expect(response.json()).resolves.toMatchObject({ jobId, action: "defer", status: "queued" });
    }

    const child = spawnSync(binary, [], {
      input: JSON.stringify({ request, context: request.context, jobId, matched, failAt }),
      env: {},
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 64 * 1024,
    });
    expect(child.error).toBeUndefined();
    expect(child.status).toBe(0);
    expect(child.stderr).toBe("");
    // Serialize away absent JS object keys, not values or call order.
    expect(JSON.parse(child.stdout)).toEqual({
      outcome: failAt ? { error: failAt } : { receipt: jobId },
      trace: JSON.parse(JSON.stringify(f.trace)),
    });
  });
});
