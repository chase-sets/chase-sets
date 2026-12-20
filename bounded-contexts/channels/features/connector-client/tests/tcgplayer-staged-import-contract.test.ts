import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import {
  decodeTcgplayerStagedImportFieldClassification,
  tcgplayerStagedImportCandidateClassification,
} from "../domain/tcgplayer-staged-import-classification";
import { buildTcgplayerStagedImportEnvelope } from "../domain/tcgplayer-staged-import-envelope";
import { createTcgplayerStagedImportReleaseGate } from "../domain/tcgplayer-staged-import-release-gate";
import {
  decodeTcgplayerStagedImportReadback,
  deriveTcgplayerStagedImportExpectedState,
  deriveTcgplayerStagedImportReconciliationVerdict,
  deriveTcgplayerStagedImportReadbackVerdict,
  isTcgplayerStagedSkuRowId,
  parseTcgplayerStagedImportReadback,
  preflightTcgplayerStagedImport,
} from "../domain/tcgplayer-staged-import-readback-verdict";

const row = {
  "TCGplayer Id": "1001",
  "Product Line": "Cards",
  "Set Name": "Synthetic Set",
  "Product Name": "Synthetic Card",
  Title: "Synthetic Card",
  Number: "1",
  Rarity: "C",
  Condition: "Near Mint",
  "TCG Market Price": "9.00",
  "TCG Direct Low": "",
  "TCG Low Price With Shipping": "",
  "TCG Low Price": "",
  "Total Quantity": "1",
  "Add to Quantity": "2",
  "TCG Marketplace Price": "1.25",
  "Photo URL": "",
};
const continuation = { stagedPricingUploadId: "upload-1", batchFileName: "batch.csv" };
const member = {
  externalKey: "product:1001",
  basisTotalQuantity: 1,
  basisPriceAmountMinor: 100,
  csvRow: { "Add to Quantity": "2", "TCG Marketplace Price": "1.25" },
};

describe("tcgplayer-staged-import-classification-contract", () => {
  it.each([
    ["unknown top-level", { ...tcgplayerStagedImportCandidateClassification, extra: true }, "invalid-record"],
    [
      "nested unknown",
      {
        ...tcgplayerStagedImportCandidateClassification,
        initialize: [{ ...tcgplayerStagedImportCandidateClassification.initialize[0], extra: true }],
      },
      "invalid-record",
    ],
    [
      "duplicate field",
      {
        ...tcgplayerStagedImportCandidateClassification,
        initialize: [
          ...tcgplayerStagedImportCandidateClassification.initialize,
          tcgplayerStagedImportCandidateClassification.initialize[0],
        ],
      },
      "duplicate-field",
    ],
    [
      "credential-shaped",
      {
        ...tcgplayerStagedImportCandidateClassification,
        initialize: [{ key: "sessionToken", class: { kind: "closed-constant", value: "x" } }],
      },
      "credential-shaped-field",
    ],
    [
      "unclassified",
      { ...tcgplayerStagedImportCandidateClassification, initialize: [{ key: "x", class: null }] },
      "unclassified-field",
    ],
  ])("rejects %s", (_name, value, code) =>
    expect(() => decodeTcgplayerStagedImportFieldClassification(value)).toThrow(`staged-import-classification-${code}`),
  );

  it("refuses a row index outside a repeated field", () => {
    expect(() =>
      decodeTcgplayerStagedImportFieldClassification({
        ...tcgplayerStagedImportCandidateClassification,
        finalize: [
          ...tcgplayerStagedImportCandidateClassification.finalize,
          { key: "rowIndex", class: { kind: "closed-derivation", derivation: "composed-row-index" } },
        ],
      }),
    ).toThrow("staged-import-classification-invalid-record");
  });

  it("sends the founder automation app's values for the fields both send", () => {
    // Values from the founder app's working staged import (seller_portal.rs): ProductConditionId is the
    // SKU and every hop says type=Pricing. The app numbers rows from zero, but the pricing page numbers
    // them from one (founder session run 4 refused zero), and the probe compares the page exactly. The
    // app sends a subset of the page's fields; the candidate keeps the page's full key list.
    const envelope = buildTcgplayerStagedImportEnvelope({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row, { ...row, "TCGplayer Id": "1002", "Add to Quantity": "-1", "TCG Marketplace Price": "0.27" }],
      continuation,
    });
    const upload = new URLSearchParams(envelope.upload);
    expect([upload.get("data[0][Id]"), upload.get("data[1][Id]")]).toEqual(["1", "2"]);
    expect([upload.get("data[0][ProductConditionId]"), upload.get("data[1][ProductConditionId]")]).toEqual([
      "1001",
      "1002",
    ]);
    expect([upload.get("data[1][AddToQuantity]"), upload.get("data[1][MyPrice]")]).toEqual(["-1", "0.27"]);
    expect(upload.get("data[0][ConditionName]")).toBe("Near Mint");
    for (const hop of ["initialize", "upload", "finalize"] as const)
      expect(new URLSearchParams(envelope[hop]).getAll("type")).toEqual(["Pricing"]);
    expect(envelope.finalize).toBe("stagedPricingUploadId=upload-1&productCount=2&type=Pricing");
  });

  it("requires founder-session authority when requested", () => {
    expect(() =>
      decodeTcgplayerStagedImportFieldClassification(tcgplayerStagedImportCandidateClassification, {
        requireSource: "founder-session",
      }),
    ).toThrow("staged-import-classification-founder-session-required");
  });
});

describe("tcgplayer-staged-import-builder-isolation", () => {
  it("derives every classified field and value for every hop and repeated row", () => {
    const rows = [row, { ...row, "TCGplayer Id": "1002", "Product Name": "Second Card" }];
    const classifications = [
      tcgplayerStagedImportCandidateClassification,
      {
        ...tcgplayerStagedImportCandidateClassification,
        initialize: [...tcgplayerStagedImportCandidateClassification.initialize].reverse(),
        upload: tcgplayerStagedImportCandidateClassification.upload.map((field) =>
          field.key === "data[n][ProductName]" ? { ...field, key: "data[n][RenamedProduct]" } : field,
        ),
        finalize: [...tcgplayerStagedImportCandidateClassification.finalize].reverse(),
      },
    ];
    for (const classification of classifications) {
      const envelope = buildTcgplayerStagedImportEnvelope({ classification, composedRows: rows, continuation });
      for (const hop of ["initialize", "upload", "finalize"] as const) {
        const fields = classification[hop];
        const repeated = fields.filter((field) => field.key.includes("[n]"));
        const scalar = fields.filter((field) => !field.key.includes("[n]"));
        const expected: [string, string][] = [];
        const valueFor = (field: (typeof fields)[number], source: (typeof rows)[number], index: number | null) => {
          switch (field.class.kind) {
            case "closed-constant":
              return field.class.value;
            case "verbatim-reference-column":
            case "composed-column":
              return String((source as Readonly<Record<string, unknown>>)[field.class.column]);
            case "closed-derivation":
              return field.class.derivation === "prior-hop-continuation"
                ? continuation.stagedPricingUploadId
                : field.class.derivation === "batch-file-name"
                  ? continuation.batchFileName
                  : field.class.derivation === "composed-row-index"
                    ? String(index! + 1)
                    : String(rows.length);
          }
        };
        for (const [index, source] of rows.entries())
          for (const field of repeated)
            expected.push([field.key.replaceAll("[n]", `[${index}]`), valueFor(field, source, index)]);
        for (const field of scalar) expected.push([field.key, valueFor(field, rows[0]!, null)]);
        expect([...new URLSearchParams(envelope[hop])]).toEqual(expected);
      }
    }
  });

  it.each([
    ["empty rows", [], "staged-import-envelope-zero-composed-rows"],
    [
      "invalid price",
      [{ ...row, "TCG Marketplace Price": "" }],
      "staged-import-envelope-row-outside-observed-input-classes",
    ],
    ["missing id", [{ ...row, "TCGplayer Id": "" }], "staged-import-envelope-row-outside-observed-input-classes"],
    [
      "missing classified reference",
      [{ ...row, Condition: undefined }],
      "staged-import-envelope-missing-reference-column",
    ],
  ])("refuses %s before creating bytes", (_name, composedRows, code) => {
    expect(() =>
      buildTcgplayerStagedImportEnvelope({
        classification: tcgplayerStagedImportCandidateClassification,
        composedRows,
        continuation,
      }),
    ).toThrow(code);
  });

  it("keeps a successful unclassified sentinel out of every DTO", () => {
    const sentinel = "SENTINEL-builder-7d1";
    const envelope = buildTcgplayerStagedImportEnvelope({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [{ ...row, Title: sentinel }],
      continuation,
    });
    for (const body of Object.values(envelope)) {
      expect(body).not.toContain(sentinel);
      expect(decodeURIComponent(body)).not.toContain(sentinel);
    }
    expect(JSON.stringify(tcgplayerStagedImportCandidateClassification)).not.toContain(sentinel);
    for (const name of [
      "tcgplayer-staged-import-classification.ts",
      "tcgplayer-staged-import-envelope.ts",
      "tcgplayer-staged-import-release-gate.ts",
      "tcgplayer-staged-import-readback-verdict.ts",
    ])
      expect(readFileSync(new URL(`../domain/${name}`, import.meta.url), "utf8")).not.toMatch(
        /tcgplayer\.com|chrome\.cookies/,
      );
  });
});

describe("tcgplayer-staged-import-release-gate", () => {
  it("checks builder bytes and refuses a second initialize release", async () => {
    const sink = vi.fn();
    const gate = createTcgplayerStagedImportReleaseGate({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
      sink,
    });
    const envelope = buildTcgplayerStagedImportEnvelope({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
    });
    const request = {
      phase: "initialize" as const,
      method: "POST" as const,
      path: "/admin/pricing/initializeexportcsv",
      body: envelope.initialize,
      redirect: "error" as const,
    };
    await gate.release(request);
    await expect(gate.release(request)).rejects.toThrow("staged-import-release-phase-released");
    expect(sink).toHaveBeenCalledTimes(1);
    expect(gate.stopped()).toBe(true);
  });

  it("rejects an out-of-order phase and latches STOP", async () => {
    const sink = vi.fn();
    const gate = createTcgplayerStagedImportReleaseGate({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
      sink,
    });
    await expect(
      gate.release({
        phase: "upload",
        method: "POST",
        path: "/admin/pricing/uploadexportcsv",
        body: "x",
        redirect: "error",
      }),
    ).rejects.toThrow("staged-import-release-invalid-request");
    expect(sink).not.toHaveBeenCalled();
    expect(gate.stopped()).toBe(true);
  });

  it("rejects mismatched bodies without invoking the sink", async () => {
    const sink = vi.fn();
    const gate = createTcgplayerStagedImportReleaseGate({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
      sink,
    });
    await expect(
      gate.release({
        phase: "initialize",
        method: "POST",
        path: "/admin/pricing/initializeexportcsv",
        body: "body-mismatch",
        redirect: "error",
      }),
    ).rejects.toThrow("staged-import-release-body-mismatch");
    expect(sink).not.toHaveBeenCalled();
    expect(gate.stopped()).toBe(true);
  });

  it("rejects redirects without touching the sink and latches STOP", async () => {
    const sink = vi.fn();
    const gate = createTcgplayerStagedImportReleaseGate({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
      sink,
    });
    await expect(
      gate.release({
        phase: "initialize",
        method: "POST",
        path: "/admin/pricing/initializeexportcsv",
        body: "x",
        redirect: "manual" as "error",
      }),
    ).rejects.toThrow("staged-import-release-redirect-refused");
    expect(sink).not.toHaveBeenCalled();
    expect(gate.stopped()).toBe(true);
    await expect(
      gate.release({
        phase: "initialize",
        method: "POST",
        path: "/admin/pricing/initializeexportcsv",
        body: "x",
        redirect: "error",
      }),
    ).rejects.toThrow("staged-import-release-stopped");
  });

  const phasePath = {
    initialize: "/admin/pricing/initializeexportcsv",
    upload: "/admin/pricing/uploadexportcsv",
    finalize: "/admin/pricing/finalizeexportcsv",
  } as const;
  const phases = ["initialize", "upload", "finalize"] as const;
  const releaseRequest = (phase: (typeof phases)[number], path: string = phasePath[phase]) => ({
    phase,
    method: "POST" as const,
    path,
    body: buildTcgplayerStagedImportEnvelope({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
    })[phase],
    redirect: "error" as const,
  });
  const spyGate = () => {
    const sink = vi.fn();
    const gate = createTcgplayerStagedImportReleaseGate({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
      sink,
    });
    return { gate, sink };
  };

  it("releases the three mapped phases in order exactly once each", async () => {
    const { gate, sink } = spyGate();
    for (const phase of phases) await gate.release(releaseRequest(phase));
    expect(sink).toHaveBeenCalledTimes(3);
    expect(sink.mock.calls.map(([request]) => request.path)).toEqual(phases.map((phase) => phasePath[phase]));
    expect(sink.mock.calls.map(([request]) => request.body)).toEqual(
      phases.map(
        (phase) =>
          buildTcgplayerStagedImportEnvelope({
            classification: tcgplayerStagedImportCandidateClassification,
            composedRows: [row],
            continuation,
          })[phase],
      ),
    );
    expect(gate.stopped()).toBe(false);
  });

  it.each(phases)("refuses an off-map %s path with the builder body without invoking the sink", async (phase) => {
    const { gate, sink } = spyGate();
    for (const prior of phases.slice(0, phases.indexOf(phase))) await gate.release(releaseRequest(prior));
    const before = sink.mock.calls.length;
    await expect(gate.release(releaseRequest(phase, "/off/map"))).rejects.toThrow(
      "staged-import-release-invalid-request",
    );
    expect(sink).toHaveBeenCalledTimes(before);
    expect(gate.stopped()).toBe(true);
  });

  it.each([0, 1])("latches an explicit stop after %i released phases", async (released) => {
    const { gate, sink } = spyGate();
    for (const prior of phases.slice(0, released)) await gate.release(releaseRequest(prior));
    gate.stop();
    expect(gate.stopped()).toBe(true);
    await expect(gate.release(releaseRequest(phases[released]!))).rejects.toThrow("staged-import-release-stopped");
    expect(sink).toHaveBeenCalledTimes(released);
  });

  it("refuses a non-POST method before invoking the sink", async () => {
    const { gate, sink } = spyGate();
    await expect(
      gate.release({
        ...releaseRequest("initialize"),
        method: "GET" as "POST",
      }),
    ).rejects.toThrow("staged-import-release-invalid-request");
    expect(sink).toHaveBeenCalledTimes(0);
    expect(gate.stopped()).toBe(true);
  });

  it("rejects sink failures with an exact code", async () => {
    const sink = vi.fn(async () => {
      throw new Error("synthetic sink failure");
    });
    const gate = createTcgplayerStagedImportReleaseGate({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
      sink,
    });
    const body = buildTcgplayerStagedImportEnvelope({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
    }).initialize;
    await expect(
      gate.release({
        phase: "initialize",
        method: "POST",
        path: "/admin/pricing/initializeexportcsv",
        body,
        redirect: "error",
      }),
    ).rejects.toThrow("staged-import-release-sink-failed");
    expect(sink).toHaveBeenCalledTimes(1);
    expect(gate.stopped()).toBe(true);
    await expect(
      gate.release({
        phase: "upload",
        method: "POST",
        path: "/admin/pricing/uploadexportcsv",
        body: "x",
        redirect: "error",
      }),
    ).rejects.toThrow("staged-import-release-stopped");
    expect(sink).toHaveBeenCalledTimes(1);
  });

  it("closes a concurrent release race", async () => {
    const sink = vi.fn(async (): Promise<void> => {
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
    });
    const gate = createTcgplayerStagedImportReleaseGate({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
      sink,
    });
    const body = buildTcgplayerStagedImportEnvelope({
      classification: tcgplayerStagedImportCandidateClassification,
      composedRows: [row],
      continuation,
    }).initialize;
    const request = {
      phase: "initialize" as const,
      method: "POST" as const,
      path: "/admin/pricing/initializeexportcsv",
      body,
      redirect: "error" as const,
    };
    const settled = await Promise.allSettled([gate.release(request), gate.release(request)]);
    expect(settled.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(settled.find((result) => result.status === "rejected")?.reason?.message).toBe(
      "staged-import-release-phase-released",
    );
    expect(sink).toHaveBeenCalledTimes(1);
    expect(gate.stopped()).toBe(true);
  });
});

function readback(rows: unknown[], completeness: unknown = { kind: "complete", expectedRows: rows.length }) {
  return decodeTcgplayerStagedImportReadback({ rows, completeness });
}
const authority = {
  origin: "worker" as const,
  method: "GET" as const,
  path: "/Admin/Pricing/DownloadStagedInventoryExportCSV",
  status: 200,
  contentType: "text/csv",
};

describe("tcgplayer-staged-import-readback-verdict", () => {
  const preRows = [
    {
      id: "1001",
      sellerColumns: {
        "TCGplayer Id": "1001",
        "Total Quantity": "1",
        "Add to Quantity": "0",
        "TCG Marketplace Price": "1.00",
      },
    },
    {
      id: "1002",
      sellerColumns: {
        "TCGplayer Id": "1002",
        "Total Quantity": "2",
        "Add to Quantity": "0",
        "TCG Marketplace Price": "2.00",
      },
    },
  ];
  it("applies only with complete bracket and unchanged non-members", () => {
    const postRows = [
      {
        id: "1001",
        sellerColumns: {
          "TCGplayer Id": "1001",
          "Total Quantity": "3",
          "Add to Quantity": "2",
          "TCG Marketplace Price": "1.25",
        },
      },
      preRows[1]!,
    ];
    expect(
      deriveTcgplayerStagedImportReadbackVerdict({
        pre: readback(preRows),
        post: readback(postRows),
        members: [member],
        authority,
      }),
    ).toMatchObject({ kind: "applied" });
  });

  it.each([
    ["missing completeness", readback(preRows, null), "missing-completeness-discriminator"],
    ["id set changed", readback([{ ...preRows[0]!, id: "9999" }, preRows[1]!]), "id-set-changed"],
    [
      "member projection mismatch",
      readback([
        { ...preRows[0]!, sellerColumns: { ...preRows[0]!.sellerColumns, "Total Quantity": "4" } },
        preRows[1]!,
      ]),
      "member-projection-mismatch",
    ],
    [
      "non-member drift",
      readback([
        {
          id: "1001",
          sellerColumns: {
            ...preRows[0]!.sellerColumns,
            "Total Quantity": "3",
            "Add to Quantity": "2",
            "TCG Marketplace Price": "1.25",
          },
        },
        { ...preRows[1]!, sellerColumns: { ...preRows[1]!.sellerColumns, "Total Quantity": "3" } },
      ]),
      "non-member-drift",
    ],
    ["incomplete", readback(preRows, { kind: "incomplete", reason: "partial" }), "incomplete-readback"],
    ["authority unavailable", readback(preRows), "authority-unavailable"],
  ])("returns closed reason for %s", (_name, post, reason) => {
    const verdictAuthority = reason === "authority-unavailable" ? { ...authority, origin: "page" as const } : authority;
    expect(
      deriveTcgplayerStagedImportReadbackVerdict({
        pre: readback(preRows),
        post,
        members: [member],
        authority: verdictAuthority,
      }),
    ).toMatchObject({ kind: "outcome-unknown", reason });
  });

  it.each([
    ["overflow", readback([], { kind: "overflow" }), "overflow-readback"],
    ["partial rows", readback([preRows[0]!], { kind: "complete", expectedRows: 2 }), "incomplete-readback"],
  ])("refuses %s through the verdict", (_name, pre, reason) => {
    expect(
      deriveTcgplayerStagedImportReadbackVerdict({ pre, post: readback(preRows), members: [member], authority }),
    ).toMatchObject({ kind: "outcome-unknown", reason });
  });

  it("rejects a pending pre-import delta in both preflight and verdict", () => {
    const pending = readback([
      { ...preRows[0]!, sellerColumns: { ...preRows[0]!.sellerColumns, "Add to Quantity": "3" } },
      preRows[1]!,
    ]);
    expect(preflightTcgplayerStagedImport(pending, [member])).toMatchObject({ kind: "basis-diverged" });
    expect(
      deriveTcgplayerStagedImportReadbackVerdict({
        pre: pending,
        post: pending,
        members: [member],
        authority,
      }),
    ).toMatchObject({ kind: "basis-diverged" });
  });

  it.each(["intentless", "typo csv", "string basis", "zero members", "unknown nested key"])(
    "rejects %s member projection",
    (kind) => {
      const value =
        kind === "intentless"
          ? { id: "1001" }
          : kind === "typo csv"
            ? { ...member, csvRow: { AddToQuantity: "2", MyPrice: "1.25" } }
            : kind === "string basis"
              ? { ...member, basisPriceAmountMinor: "999" }
              : kind === "unknown nested key"
                ? { ...member, extra: "SENTINEL" }
                : null;
      const members = value === null ? [] : [value];
      expect(preflightTcgplayerStagedImport(readback(preRows), members)).toMatchObject({
        kind: "outcome-unknown",
        reason: "member-projection-mismatch",
      });
    },
  );

  it("parses quoted commas, all-quoted rows and quoted final fields, and refuses ragged rows", () => {
    const header = "TCGplayer Id,Product Name,Total Quantity,Add to Quantity,TCG Marketplace Price";
    const parsed = parseTcgplayerStagedImportReadback(`${header}\n1001,\"Synthetic, Comma Card\",1,0,2.00`);
    expect(parsed.rows[0]!.sellerColumns["TCG Marketplace Price"]).toBe("2.00");
    const quotedHeader = '"TCGplayer Id","Product Name","Total Quantity","Add to Quantity","TCG Marketplace Price"';
    const quotedRows = '"1001","Synthetic Card","1","0","2.00"\r\n"1002","Second Card","2","0","3.00"\r\n';
    expect(parseTcgplayerStagedImportReadback(`${quotedHeader}\r\n${quotedRows}`).rows).toHaveLength(2);
    expect(
      parseTcgplayerStagedImportReadback(`${quotedHeader}\r\n1001,Card,1,0,"2.00"\r\n1002,Card,2,0,"3.00"`).rows,
    ).toHaveLength(2);
    expect(parseTcgplayerStagedImportReadback(quotedHeader).completeness).toMatchObject({
      kind: "incomplete",
      reason: "missing",
    });
    expect(parseTcgplayerStagedImportReadback("").completeness).toMatchObject({
      kind: "incomplete",
      reason: "missing",
    });
    expect(() => parseTcgplayerStagedImportReadback(`${header}\r\n1001,Card,1,0,"2.00`)).toThrow(
      "staged-import-readback-invalid-record",
    );
    expect(() => parseTcgplayerStagedImportReadback(`${header}\n1001,Card,1`)).toThrow(
      "staged-import-readback-invalid-record",
    );
    expect(parseTcgplayerStagedImportReadback("x".repeat(16_777_217)).completeness).toMatchObject({ kind: "overflow" });
  });

  it("keeps a seller's C- row in the readback, id set and drift checks but never as a member", async () => {
    const header = "TCGplayer Id,Product Name,Total Quantity,Add to Quantity,TCG Marketplace Price";
    const parsed = parseTcgplayerStagedImportReadback(
      `${header}\r\n"1001","Card","1","0","1.00"\r\n"C-4242","Seller photo listing","0","0","3.00"\r\n`,
    );
    expect(parsed.rows.map((entry) => entry.id)).toEqual(["1001", "C-4242"]);
    expect(isTcgplayerStagedSkuRowId("1001")).toBe(true);
    expect(isTcgplayerStagedSkuRowId("C-4242")).toBe(false);
    for (const id of ["C-", "C-12a", "c-12", "X-12", "product:C-12", "C-12 "])
      expect(() => parseTcgplayerStagedImportReadback(`${header}\r\n${id},Card,1,0,1.00`)).toThrow(
        "staged-import-readback-invalid-record",
      );

    const custom = {
      id: "C-4242",
      sellerColumns: {
        "TCGplayer Id": "C-4242",
        "Total Quantity": "0",
        "Add to Quantity": "0",
        "TCG Marketplace Price": "3.00",
      },
    };
    const pre = readback([...preRows, custom]);
    const applied = [
      {
        ...preRows[0]!,
        sellerColumns: {
          ...preRows[0]!.sellerColumns,
          "Total Quantity": "3",
          "Add to Quantity": "2",
          "TCG Marketplace Price": "1.25",
        },
      },
      preRows[1]!,
      custom,
    ];
    expect(
      deriveTcgplayerStagedImportReadbackVerdict({ pre, post: readback(applied), members: [member], authority }),
    ).toMatchObject({
      kind: "applied",
      counts: { preRows: 3, postRows: 3, members: 1 },
    });
    const drifted = [
      applied[0]!,
      applied[1]!,
      { ...custom, sellerColumns: { ...custom.sellerColumns, "TCG Marketplace Price": "3.50" } },
    ];
    expect(
      deriveTcgplayerStagedImportReadbackVerdict({ pre, post: readback(drifted), members: [member], authority }),
    ).toMatchObject({
      kind: "outcome-unknown",
      reason: "non-member-drift",
    });
    expect(
      deriveTcgplayerStagedImportReadbackVerdict({
        pre,
        post: readback([applied[0]!, applied[1]!]),
        members: [member],
        authority,
      }),
    ).toMatchObject({
      kind: "outcome-unknown",
      reason: "id-set-changed",
    });
    expect(preflightTcgplayerStagedImport(pre, [{ ...member, externalKey: "product:C-4242" }])).toMatchObject({
      kind: "outcome-unknown",
      reason: "member-projection-mismatch",
    });

    const expected = await deriveTcgplayerStagedImportExpectedState(pre, [member]);
    expect(expected).not.toBeNull();
    expect(
      await deriveTcgplayerStagedImportReconciliationVerdict({
        expected: expected!,
        post: readback(applied),
        authority,
      }),
    ).toMatchObject({
      kind: "applied",
    });
    expect(
      await deriveTcgplayerStagedImportReconciliationVerdict({
        expected: expected!,
        post: readback(drifted),
        authority,
      }),
    ).toMatchObject({
      kind: "outcome-unknown",
    });
  });

  it("returns unknown rather than throwing at overflow and closes decoder keys", () => {
    const many = Array.from({ length: 100_001 }, (_, index) => ({ id: String(1000000 + index), sellerColumns: {} }));
    const overflow = readback(many, { kind: "complete", expectedRows: 100_001 });
    expect(preflightTcgplayerStagedImport(overflow, [member])).toMatchObject({
      kind: "outcome-unknown",
      reason: "overflow-readback",
    });
    expect(() =>
      decodeTcgplayerStagedImportReadback({
        rows: [{ id: "1", sellerColumns: {}, SENTINEL_EXTRA: "x" }],
        completeness: null,
        extraTop: 1,
      }),
    ).toThrow("invalid-record");
  });

  it("accepts exactly 100,000 rows and holds one row over the automatic bound", () => {
    const exactRows = Array.from({ length: 100_000 }, (_, index) => ({
      id: String(2000000 + index),
      sellerColumns: {},
    }));
    expect(readback(exactRows).rows).toHaveLength(100_000);
    const overRows = [...exactRows, { id: "9999999", sellerColumns: {} }];
    expect(readback(overRows).completeness).toEqual({ kind: "overflow" });
  });

  it("composes and proves a 5,000-row bracketed readback", async () => {
    const tail = Array.from({ length: 4_999 }, (_, index) => ({
      id: String(3000000 + index),
      sellerColumns: {
        "TCGplayer Id": String(3000000 + index),
        "Total Quantity": "1",
        "Add to Quantity": "0",
        "TCG Marketplace Price": "1.00",
      },
    }));
    const pre = readback([
      {
        id: "1001",
        sellerColumns: {
          "TCGplayer Id": "1001",
          "Total Quantity": "1",
          "Add to Quantity": "0",
          "TCG Marketplace Price": "1.00",
        },
      },
      ...tail,
    ]);
    const post = readback([
      {
        id: "1001",
        sellerColumns: {
          "TCGplayer Id": "1001",
          "Total Quantity": "3",
          "Add to Quantity": "2",
          "TCG Marketplace Price": "1.25",
        },
      },
      ...tail,
    ]);
    const expected = await deriveTcgplayerStagedImportExpectedState(pre, [member]);
    expect(expected).not.toBeNull();
    expect(expected?.preRows).toBe(5_000);
    expect(await deriveTcgplayerStagedImportReconciliationVerdict({ expected: expected!, post, authority })).toEqual({
      kind: "applied",
      counts: { preRows: 5_000, postRows: 5_000, members: 1 },
    });
  });

  it("isolates sentinel values from verdicts after member comparison", () => {
    const sentinel = "SENTINEL-readback-7d1";
    const pre = readback([
      {
        id: "1001",
        sellerColumns: {
          "TCGplayer Id": "1001",
          "Total Quantity": "1",
          "Add to Quantity": "0",
          "TCG Marketplace Price": "1.00",
          Title: sentinel,
        },
      },
      preRows[1]!,
    ]);
    const post = readback([
      {
        id: "1001",
        sellerColumns: {
          ...pre.rows[0]!.sellerColumns,
          "Total Quantity": "3",
          "Add to Quantity": "2",
          "TCG Marketplace Price": "1.25",
        },
      },
      { ...preRows[1]!, sellerColumns: { ...preRows[1]!.sellerColumns, Title: "changed" } },
    ]);
    const validMember = { ...member, csvRow: { "Add to Quantity": "2", "TCG Marketplace Price": "1.25" } };
    const verdict = deriveTcgplayerStagedImportReadbackVerdict({
      pre,
      post,
      members: [validMember],
      authority,
    });
    expect(verdict).toMatchObject({ kind: "outcome-unknown", reason: "non-member-drift" });
    expect(JSON.stringify(verdict)).not.toContain(sentinel);
    for (const name of [
      "tcgplayer-staged-import-classification.ts",
      "tcgplayer-staged-import-envelope.ts",
      "tcgplayer-staged-import-release-gate.ts",
      "tcgplayer-staged-import-readback-verdict.ts",
    ])
      expect(readFileSync(new URL(`../domain/${name}`, import.meta.url), "utf8")).not.toMatch(
        /tcgplayer\.com|chrome\.cookies/,
      );
  });
});
