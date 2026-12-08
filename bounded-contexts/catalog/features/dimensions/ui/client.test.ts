import { getMutationResultCommandReceipt, getResponseMetadata } from "@chase-sets/http/responses";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCatalogRequestApiClient } from "../../../support/request-support/api-client";
import {
  ApiError,
  createCatalogApiClient,
  type CatalogAuthoringBulkJob,
} from "../../../support/shell-support/api/client";

const baseUrl = "https://catalog.synthetic.test/api/catalog";
const dimensionId = "dim_synthetic_test";
const dimensionPath = "/dimensions/dim_synthetic_test";
const optionId = "chc_synthetic_option";
const optionPath = `${dimensionPath}/options/chc_synthetic_option`;
const dimension = {
  key: "synthetic-grade",
  name: { defaultLocale: "en", values: { en: "Synthetic grade" } },
  valueKind: "ordered",
  optionMatching: "or-better",
} as const;
const option = {
  code: "synthetic",
  label: [{ locale: "en", value: "Synthetic option" }],
  numericValue: null,
  appliesWhen: [{ dimensionId: "dim_other", optionIds: ["chc_other"] }],
};
const selection = {
  mode: "filter",
  query: { search: "Synthetic grade", status: "draft", valueKind: "ordered", page: 2 },
} as const;
const action = "activate";
const result = {
  action,
  ids: [dimensionId],
  total: 1,
  succeeded_count: 1,
  skipped_count: 0,
  failed_count: 0,
  candidates: [],
};

function job(status: CatalogAuthoringBulkJob["status"]): CatalogAuthoringBulkJob<typeof result> {
  const timestamp = "2026-11-30T00:00:00.000Z";
  return {
    jobId: "job_synthetic/test",
    kind: "catalog.authoring.dimensions.lifecycle",
    action,
    status,
    progress: { phase: status, completed: status === "completed" ? 1 : 0, total: 1, currentName: null, status: null },
    result: status === "completed" ? result : null,
    errorMessage: status === "failed" ? "Synthetic job failed." : null,
    createdAt: timestamp,
    startedAt: status === "queued" ? null : timestamp,
    completedAt: status === "completed" || status === "failed" ? timestamp : null,
    updatedAt: timestamp,
  };
}

function sse(id: number, status: "running" | "completed") {
  return new Response(`id: ${id}\nevent: status\ndata: ${JSON.stringify(job(status))}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("composed Catalog Dimensions client", () => {
  it("preserves query serialization and uses the default API base and credentials", async () => {
    const data = { items: [], total: 0, count: 0 };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(data));
    const client = createCatalogApiClient({ fetch });

    await expect(client.listDimensions("search=old&status=active&search=Synthetic+%26+test&limit=5")).resolves.toEqual(
      data,
    );
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe("/api/catalog/dimensions?search=Synthetic+%26+test&status=active&limit=5");
    expect(init).toMatchObject({ method: "GET", credentials: "include" });
    expect(init?.body).toBeUndefined();
  });

  it("keeps caller headers, exact write paths and bodies, and shared command receipt metadata", async () => {
    const receipt = {
      mode: "eventual",
      commitPosition: "42",
      commitEventIds: ["synthetic-event"],
      commitPositions: [],
    };
    const data = { id: dimensionId, version: 2, status: "draft" };
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(data, {
        headers: {
          "Chase-Sets-Consistency": "eventual",
          "Chase-Sets-Commit-Position": "42",
          "Chase-Sets-Commit-Event-Ids": "synthetic-event",
        },
      }),
    );
    const headers = vi.fn(() => ({ "x-test": "synthetic" }));
    const client = createCatalogApiClient({ baseUrl: `${baseUrl}/`, fetch, headers, credentials: "same-origin" });
    const createBody = { ...dimension, dimensionId };
    const addBody = { ...option, optionId };
    const optionIds = [optionId, "chc_other"];
    const cases = [
      [() => client.createDimension(createBody), "POST", "/dimensions", createBody],
      [() => client.reviseDimension(dimensionId, dimension), "PUT", dimensionPath, dimension],
      [() => client.activateDimension(dimensionId), "POST", `${dimensionPath}/activate`, undefined],
      [() => client.deprecateDimension(dimensionId), "POST", `${dimensionPath}/deprecate`, undefined],
      [() => client.archiveDimension(dimensionId), "POST", `${dimensionPath}/archive`, undefined],
      [() => client.addOption(dimensionId, addBody), "POST", `${dimensionPath}/options`, addBody],
      [() => client.reviseOption(dimensionId, optionId, option), "PUT", optionPath, option],
      [() => client.deprecateOption(dimensionId, optionId), "POST", `${optionPath}/deprecate`, undefined],
      [() => client.reactivateOption(dimensionId, optionId), "POST", `${optionPath}/reactivate`, undefined],
      [() => client.reorderOptions(dimensionId, optionIds), "PUT", `${dimensionPath}/options/order`, { optionIds }],
    ] as const;

    for (const [invoke, method, path, body] of cases) {
      const response = await invoke();
      expect(response).toEqual(data);
      expect(getResponseMetadata(response)).toEqual({ consistency: receipt });
      expect(getMutationResultCommandReceipt(response)).toEqual(receipt);
      const [url, init] = fetch.mock.lastCall!;
      expect(url).toBe(`${baseUrl}${path}`);
      expect(init).toMatchObject({ method, credentials: "same-origin" });
      expect(init?.body).toBe(body === undefined ? undefined : JSON.stringify(body));
      const sentHeaders = new Headers(init?.headers);
      expect(sentHeaders.get("x-test")).toBe("synthetic");
      expect(sentHeaders.get("content-type")).toBe(body === undefined ? null : "application/json");
    }
    expect(headers).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(cases.length);
  });

  it("keeps the request-bound URL, forwarded admission headers, and HTTP error for a detail read", async () => {
    const body = { error: { code: "not_found", message: "Synthetic Dimension not found." } };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body, { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("CHASE_SETS_INTERNAL_API_ORIGIN", "https://catalog.synthetic.test");
    const headers = {
      origin: "https://admin.synthetic.test",
      "sec-fetch-site": "same-origin",
      cookie: "session=synthetic",
      authorization: "Bearer synthetic-token",
    };
    const client = createCatalogRequestApiClient(new Request(`${headers.origin}/catalog/dimensions`, { headers }));

    const pending = client.getDimension(dimensionId);
    await expect(pending).rejects.toBeInstanceOf(ApiError);
    await expect(pending).rejects.toMatchObject({ status: 404, body, message: body.error.message });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`${baseUrl}${dimensionPath}`);
    expect(init).toMatchObject({ method: "GET", credentials: "include" });
    expect(Object.fromEntries(new Headers(init?.headers))).toMatchObject({
      ...headers,
      "chase-sets-read-target-context": "catalog",
      "x-forwarded-host": "admin.synthetic.test",
      "x-forwarded-proto": "https",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("posts the filter selection unchanged, then resumes a confirmed job from its last durable event", async () => {
    const preview = {
      mode: "filter",
      action,
      ids: [dimensionId],
      total: 1,
      ready_count: 1,
      blocked_count: 0,
      candidates: [],
    };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(Response.json(job("queued"), { status: 202 }))
      .mockResolvedValueOnce(sse(7, "running"))
      .mockResolvedValueOnce(sse(8, "completed"));
    const headers = { "x-test": "synthetic" };
    const client = createCatalogApiClient({ baseUrl: `${baseUrl}/`, fetch, headers, credentials: "same-origin" });
    const { signal } = new AbortController();
    const onProgress = vi.fn();

    await expect(client.previewBulkDimensionLifecycle(action, selection)).resolves.toEqual(preview);
    await expect(client.confirmBulkDimensionLifecycle(action, selection, { signal, onProgress })).resolves.toEqual(
      result,
    );
    for (const [index, operation] of ["preview", "confirm"].entries()) {
      const [url, init] = fetch.mock.calls[index]!;
      expect(url).toBe(`${baseUrl}/dimensions/bulk-lifecycle/${operation}`);
      expect(init).toMatchObject({
        method: "POST",
        credentials: "same-origin",
        body: JSON.stringify({ action, selection }),
      });
      expect(init?.signal).toBeUndefined();
      expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
        ...headers,
        "content-type": "application/json",
      });
    }
    const streams = fetch.mock.calls.slice(2);
    expect(streams).toHaveLength(2);
    for (const [url, init] of streams) {
      expect(url).toBe(`${baseUrl}/bulk-authoring-jobs/job_synthetic%2Ftest/events`);
      expect(init).toMatchObject({ method: "GET", credentials: "same-origin" });
      expect(init?.signal).toBe(signal);
    }
    expect(streams[0]![1]?.headers).toEqual({ ...headers, accept: "text/event-stream" });
    expect(streams[1]![1]?.headers).toEqual({ ...headers, accept: "text/event-stream", "last-event-id": "7" });
    expect(onProgress.mock.calls).toEqual([
      [job("queued").progress],
      [job("running").progress],
      [job("completed").progress],
    ]);
  });

  it("does not start or retry a stream after cancellation at queued progress", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValueOnce(Response.json(job("queued"), { status: 202 }));
    const client = createCatalogApiClient({ fetch });
    const controller = new AbortController();
    const onProgress = vi.fn(() => controller.abort());
    const selected = { mode: "ids", ids: [dimensionId] } as const;

    await expect(
      client.confirmBulkDimensionLifecycle(action, selected, { signal: controller.signal, onProgress }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(job("queued").progress);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("surfaces a failed job's reason or an HTTP rejection without opening a stream", async () => {
    const rejection = { error: { code: "conflict", message: "Synthetic selection changed." } };
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(job("failed"), { status: 202 }))
      .mockResolvedValueOnce(Response.json(rejection, { status: 409 }));
    const client = createCatalogApiClient({ fetch });
    const selected = { mode: "ids", ids: [dimensionId] } as const;
    const onProgress = vi.fn();

    await expect(client.confirmBulkDimensionLifecycle(action, selected, { onProgress })).rejects.toThrow(
      "Synthetic job failed.",
    );
    await expect(client.confirmBulkDimensionLifecycle(action, selected, { onProgress })).rejects.toMatchObject({
      status: 409,
      body: rejection,
      message: rejection.error.message,
    });
    expect(onProgress).toHaveBeenCalledExactlyOnceWith(job("failed").progress);
    const confirmPath = "/api/catalog/dimensions/bulk-lifecycle/confirm";
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([confirmPath, confirmPath]);
  });
});
