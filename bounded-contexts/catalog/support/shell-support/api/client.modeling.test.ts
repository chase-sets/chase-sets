import { getMutationResultCommandReceipt } from "@chase-sets/http/responses";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createCatalogRequestApiClient } from "../../request-support/api-client";
import { ApiError, createCatalogApiClient, type CatalogAuthoringBulkJob } from "./client";

const baseUrl = "https://catalog.synthetic.test/api/catalog";
const body = { key: "synthetic", name: "Synthetic" };
const template = {
  ...body,
  description: "",
  target: { kind: "global" },
  priority: 2,
  titleTemplate: "{{name}}",
  subtitleTemplate: null,
} as const;
const field = {
  ...body,
  valueType: "string",
  behavior: { filterable: true, searchable: false, sortable: false },
};
const fieldRules = [{ fieldId: "fld_synthetic", required: true }];
const dimensionRules = [
  { dimensionId: "dim_synthetic", required: true, allowedOptionIds: ["chc_synthetic"], appliesWhen: [] },
];
const record = {
  ...body,
  typeKey: "synthetic-type",
  attributes: { color: "blue" },
  relationships: [{ relationshipType: "parent", referenceId: "ref_parent" }],
};
const selection = { mode: "filter", query: { search: "Synthetic & test", status: "draft", page: 2 } } as const;
const result = { total: 1, succeeded_count: 1 };

function job(status: CatalogAuthoringBulkJob["status"]): CatalogAuthoringBulkJob<typeof result> {
  const timestamp = "2026-11-30T00:00:00.000Z";
  return {
    jobId: "job_synthetic/test",
    kind: "synthetic-modeling-job",
    action: "archive",
    status,
    progress: { phase: status, completed: status === "completed" ? 1 : 0, total: 1, currentName: null, status: null },
    result: status === "completed" ? result : null,
    errorMessage: null,
    createdAt: timestamp,
    startedAt: null,
    completedAt: null,
    updatedAt: timestamp,
  };
}

function event(id: number, status: "running" | "completed") {
  return new Response(`id: ${id}\nevent: status\ndata: ${JSON.stringify(job(status))}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("composed Catalog modeling clients", () => {
  it("preserves exact list queries across all seven roots", async () => {
    const data = { items: [], total: 0, count: 0 };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(data));
    const client = createCatalogApiClient({ fetch });
    const cases: ReadonlyArray<readonly [(query: string) => Promise<unknown>, string]> = [
      [client.listFields, "fields"],
      [client.listDisplayTemplates, "display-templates"],
      [client.listComponents, "components"],
      [client.listBlueprints, "blueprints"],
      [client.listCategories, "categories"],
      [client.listReferenceTypes, "reference-types"],
      [client.listReferenceRecords, "reference-records"],
    ];

    for (const [list, root] of cases) {
      await expect(list("search=old&limit=5&search=Synthetic+%26+test")).resolves.toEqual(data);
      const [url, init] = fetch.mock.lastCall!;
      expect(url).toBe(`/api/catalog/${root}?search=Synthetic+%26+test&limit=5`);
      expect(init).toMatchObject({ method: "GET", credentials: "include" });
      expect(init?.body).toBeUndefined();
    }
    expect(fetch).toHaveBeenCalledTimes(cases.length);
  });

  it("preserves detail requests and raw identifiers across all seven roots", async () => {
    const id = "synthetic%2Fpart:detail";
    const data = { id, status: "draft" };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(data));
    const client = createCatalogApiClient({ fetch });
    const cases: ReadonlyArray<readonly [(id: string) => Promise<unknown>, string]> = [
      [client.getField, "fields"],
      [client.getDisplayTemplate, "display-templates"],
      [client.getComponent, "components"],
      [client.getBlueprint, "blueprints"],
      [client.getCategory, "categories"],
      [client.getReferenceType, "reference-types"],
      [client.getReferenceRecord, "reference-records"],
    ];

    for (const [get, root] of cases) {
      await expect(get(id)).resolves.toEqual(data);
      const [url, init] = fetch.mock.lastCall!;
      expect(url).toBe(`/api/catalog/${root}/synthetic%2Fpart:detail`);
      expect(init).toMatchObject({ method: "GET", credentials: "include" });
      expect(init?.body).toBeUndefined();
    }
    expect(fetch).toHaveBeenCalledTimes(cases.length);
  });

  it("preserves write bodies, raw path parameters, configured credentials, and command receipt metadata", async () => {
    const data = { id: "synthetic-command", version: 2, status: "draft" };
    const fetch = vi.fn<typeof globalThis.fetch>(async () =>
      Response.json(data, {
        headers: {
          "Chase-Sets-Consistency": "eventual",
          "Chase-Sets-Commit-Position": "42",
        },
      }),
    );
    const headers = vi.fn(() => ({ "x-test": "synthetic" }));
    const client = createCatalogApiClient({ baseUrl: `${baseUrl}/`, fetch, headers, credentials: "same-origin" });
    const createField = { ...field, fieldId: "fld_synthetic" };
    const createTemplate = { ...template, displayTemplateId: "dtp_synthetic" };
    const category = { ...body, displayOrder: 2, parentCategoryId: null };
    const component = { ...body, description: "Synthetic component" };
    const blueprint = { ...body, description: "Synthetic blueprint" };
    const type = { ...body, attributeKeys: ["color"] };
    const createCategory = { ...category, categoryId: "ctg_synthetic" };
    const createComponent = { ...component, componentId: "cmp_synthetic" };
    const createBlueprint = { ...blueprint, blueprintId: "bpr_synthetic" };
    const createType = { ...type, referenceTypeId: "rft_synthetic" };
    const cases = [
      [() => client.createField(createField), "POST", "/fields", createField],
      [() => client.reviseField("fld_synthetic", field), "PUT", "/fields/fld_synthetic", field],
      [() => client.createDisplayTemplate(createTemplate), "POST", "/display-templates", createTemplate],
      [
        () => client.reviseDisplayTemplate("dtp_synthetic", template),
        "PUT",
        "/display-templates/dtp_synthetic",
        template,
      ],
      [() => client.createCategory(createCategory), "POST", "/categories", createCategory],
      [() => client.reviseCategory("ctg_synthetic", category), "PUT", "/categories/ctg_synthetic", category],
      [() => client.createComponent(createComponent), "POST", "/components", createComponent],
      [() => client.reviseComponent("cmp_synthetic", component), "PUT", "/components/cmp_synthetic", component],
      [
        () => client.addFieldRule("cmp_synthetic", fieldRules[0]!),
        "POST",
        "/components/cmp_synthetic/field-rules",
        fieldRules[0],
      ],
      [
        () => client.removeFieldRule("cmp_synthetic%2Fpart", "fld_synthetic:part"),
        "DELETE",
        "/components/cmp_synthetic%2Fpart/field-rules/fld_synthetic:part",
        undefined,
      ],
      [
        () => client.addDimensionRule("cmp_synthetic", dimensionRules[0]!),
        "POST",
        "/components/cmp_synthetic/dimension-rules",
        dimensionRules[0],
      ],
      [
        () => client.removeDimensionRule("cmp_synthetic%2Fpart", "dim_synthetic:part"),
        "DELETE",
        "/components/cmp_synthetic%2Fpart/dimension-rules/dim_synthetic:part",
        undefined,
      ],
      [() => client.createBlueprint(createBlueprint), "POST", "/blueprints", createBlueprint],
      [() => client.reviseBlueprint("bpr_synthetic", blueprint), "PUT", "/blueprints/bpr_synthetic", blueprint],
      [
        () => client.attachComponent("bpr_synthetic", "cmp_synthetic"),
        "POST",
        "/blueprints/bpr_synthetic/components/cmp_synthetic",
        undefined,
      ],
      [
        () => client.detachComponent("bpr_synthetic%2Fpart", "cmp_synthetic:part"),
        "DELETE",
        "/blueprints/bpr_synthetic%2Fpart/components/cmp_synthetic:part",
        undefined,
      ],
      [
        () => client.setBlueprintFields("bpr_synthetic", fieldRules),
        "PUT",
        "/blueprints/bpr_synthetic/fields",
        { fieldRules },
      ],
      [
        () => client.setBlueprintDimensions("bpr_synthetic", dimensionRules),
        "PUT",
        "/blueprints/bpr_synthetic/dimensions",
        { dimensionRules },
      ],
      [
        () => client.setBlueprintProductResolutionRules("bpr_synthetic", ["dim_synthetic"]),
        "PUT",
        "/blueprints/bpr_synthetic/product-resolution-rules",
        { canonicalDimensionOrder: ["dim_synthetic"] },
      ],
      [() => client.createReferenceType(createType), "POST", "/reference-types", createType],
      [() => client.reviseReferenceType("rft_synthetic", type), "PUT", "/reference-types/rft_synthetic", type],
      [() => client.reviseReferenceRecord("ref_synthetic", record), "PUT", "/reference-records/ref_synthetic", record],
    ] as const;

    for (const [invoke, method, path, requestBody] of cases) {
      const response = await invoke();
      expect(response).toEqual(data);
      expect(getMutationResultCommandReceipt(response)).toMatchObject({ mode: "eventual", commitPosition: "42" });
      const [url, init] = fetch.mock.lastCall!;
      expect(url).toBe(`${baseUrl}${path}`);
      expect(init).toMatchObject({ method, credentials: "same-origin" });
      expect(init?.body).toBe(requestBody === undefined ? undefined : JSON.stringify(requestBody));
      const sentHeaders = new Headers(init?.headers);
      expect(sentHeaders.get("x-test")).toBe("synthetic");
      expect(sentHeaders.get("content-type")).toBe(requestBody === undefined ? null : "application/json");
    }
    expect(headers).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledTimes(cases.length);
  });

  it("sends each lifecycle command to its own endpoint without a body", async () => {
    const id = "synthetic%2Fpart:command";
    const data = { id, version: 7, status: "command-result" };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(data));
    const client = createCatalogApiClient({ baseUrl, fetch });
    const cases: ReadonlyArray<readonly [string, string, (id: string) => Promise<unknown>]> = [
      ["fields", "activate", client.activateField],
      ["fields", "deprecate", client.deprecateField],
      ["fields", "archive", client.archiveField],
      ["display-templates", "publish", client.publishDisplayTemplate],
      ["display-templates", "deprecate", client.deprecateDisplayTemplate],
      ["display-templates", "archive", client.archiveDisplayTemplate],
      ["components", "activate", client.activateComponent],
      ["components", "deprecate", client.deprecateComponent],
      ["components", "archive", client.archiveComponent],
      ["blueprints", "publish", client.publishBlueprint],
      ["blueprints", "deprecate", client.deprecateBlueprint],
      ["blueprints", "archive", client.archiveBlueprint],
      ["categories", "publish", client.publishCategory],
      ["categories", "deprecate", client.deprecateCategory],
      ["categories", "archive", client.archiveCategory],
      ["reference-types", "publish", client.publishReferenceType],
      ["reference-types", "deprecate", client.deprecateReferenceType],
      ["reference-types", "archive", client.archiveReferenceType],
      ["reference-records", "publish", client.publishReferenceRecord],
      ["reference-records", "deprecate", client.deprecateReferenceRecord],
      ["reference-records", "archive", client.archiveReferenceRecord],
    ];

    for (const [root, action, invoke] of cases) {
      await expect(invoke(id)).resolves.toEqual(data);
      const [url, init] = fetch.mock.lastCall!;
      expect(url).toBe(`${baseUrl}/${root}/synthetic%2Fpart:command/${action}`);
      expect(init).toMatchObject({ method: "POST", credentials: "include" });
      expect(init?.body).toBeUndefined();
    }
    expect(fetch).toHaveBeenCalledTimes(cases.length);
  });

  it("forwards request-bound headers and preserves the API error from Reference Data", async () => {
    const errorBody = { error: { code: "conflict", message: "Synthetic reference record conflict." } };
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(errorBody, { status: 409 }));
    vi.stubGlobal("fetch", fetch);
    vi.stubEnv("CHASE_SETS_INTERNAL_API_ORIGIN", "https://catalog.synthetic.test");
    const headers = {
      origin: "https://admin.synthetic.test",
      "sec-fetch-site": "same-origin",
      cookie: "session=synthetic",
      authorization: "Bearer synthetic-token",
    };
    const client = createCatalogRequestApiClient(
      new Request(`${headers.origin}/catalog/reference-records`, { headers }),
    );
    const pending = client.createReferenceRecord({ ...record, referenceRecordId: "ref_synthetic" });

    await expect(pending).rejects.toBeInstanceOf(ApiError);
    await expect(pending).rejects.toMatchObject({ status: 409, body: errorBody, message: errorBody.error.message });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe(`${baseUrl}/reference-records`);
    expect(init).toMatchObject({ method: "POST", credentials: "include" });
    expect(Object.fromEntries(new Headers(init?.headers))).toMatchObject({
      ...headers,
      "chase-sets-read-target-context": "catalog",
      "x-forwarded-host": "admin.synthetic.test",
      "x-forwarded-proto": "https",
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  for (const [root, previewName, confirmName] of [
    ["fields", "previewBulkFieldLifecycle", "confirmBulkFieldLifecycle"],
    ["components", "previewBulkComponentLifecycle", "confirmBulkComponentLifecycle"],
    ["blueprints", "previewBulkBlueprintLifecycle", "confirmBulkBlueprintLifecycle"],
    ["categories", "previewBulkCategoryLifecycle", "confirmBulkCategoryLifecycle"],
    ["reference-types", "previewBulkReferenceTypeLifecycle", "confirmBulkReferenceTypeLifecycle"],
    ["reference-records", "previewBulkReferenceRecordLifecycle", "confirmBulkReferenceRecordLifecycle"],
  ] as const) {
    it(`previews and follows the shared durable job for ${root}`, async () => {
      const preview = { total: 1, ready_count: 1 };
      const fetch = vi
        .fn<typeof globalThis.fetch>()
        .mockResolvedValueOnce(Response.json(preview))
        .mockResolvedValueOnce(Response.json(job("queued"), { status: 202 }))
        .mockResolvedValueOnce(event(1, "completed"));
      const headers = { "x-test": "synthetic" };
      const client = createCatalogApiClient({ baseUrl, fetch, headers, credentials: "omit" });
      const { signal } = new AbortController();
      const onProgress = vi.fn();

      await expect(client[previewName]("archive", selection)).resolves.toEqual(preview);
      await expect(client[confirmName]<typeof result>("archive", selection, { signal, onProgress })).resolves.toEqual(
        result,
      );
      for (const [index, operation] of ["preview", "confirm"].entries()) {
        const [url, init] = fetch.mock.calls[index]!;
        expect(url).toBe(`${baseUrl}/${root}/bulk-lifecycle/${operation}`);
        expect(init).toMatchObject({
          method: "POST",
          credentials: "omit",
          body: JSON.stringify({ action: "archive", selection }),
        });
        expect(init?.signal).toBeUndefined();
        expect(Object.fromEntries(new Headers(init?.headers))).toEqual({
          ...headers,
          "content-type": "application/json",
        });
      }
      expect(fetch.mock.calls[2]).toEqual([
        `${baseUrl}/bulk-authoring-jobs/job_synthetic%2Ftest/events`,
        { method: "GET", credentials: "omit", signal, headers: { ...headers, accept: "text/event-stream" } },
      ]);
      expect(onProgress.mock.calls).toEqual([[job("queued").progress], [job("completed").progress]]);
      expect(fetch).toHaveBeenCalledTimes(3);
    });
  }

  it("retries a temporarily unavailable stream and resumes without reposting the confirmation", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(job("queued"), { status: 202 }))
      .mockResolvedValueOnce(event(7, "running"))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(event(8, "completed"));
    const client = createCatalogApiClient({ fetch });
    const onProgress = vi.fn();
    const { signal } = new AbortController();

    await expect(client.confirmBulkFieldLifecycle("archive", selection, { signal, onProgress })).resolves.toEqual(
      result,
    );
    expect(
      fetch.mock.calls.map(([url, init]) => [url, init?.method, new Headers(init?.headers).get("last-event-id")]),
    ).toEqual([
      ["/api/catalog/fields/bulk-lifecycle/confirm", "POST", null],
      ["/api/catalog/bulk-authoring-jobs/job_synthetic%2Ftest/events", "GET", null],
      ["/api/catalog/bulk-authoring-jobs/job_synthetic%2Ftest/events", "GET", "7"],
      ["/api/catalog/bulk-authoring-jobs/job_synthetic%2Ftest/events", "GET", "7"],
    ]);
    expect(fetch.mock.calls.slice(1).every(([, init]) => init?.signal === signal)).toBe(true);
    expect(onProgress.mock.calls).toEqual([
      [job("queued").progress],
      [job("running").progress],
      [job("completed").progress],
    ]);
  });

  it("does not reconnect after the caller cancels", async () => {
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(job("queued"), { status: 202 }))
      .mockResolvedValueOnce(event(4, "running"));
    const client = createCatalogApiClient({ fetch });
    const controller = new AbortController();

    await expect(
      client.confirmBulkReferenceRecordLifecycle("archive", selection, {
        signal: controller.signal,
        onProgress: ({ phase }) => {
          if (phase === "running") controller.abort();
        },
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
