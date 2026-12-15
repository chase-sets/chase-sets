import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  collectLiveMonthlyRefinedInventory,
  collectMonthlyRefinedInventory,
  canonicalRefinedInventoryProbeBytes,
  deriveMonthlyRefinedInventoryWindow,
  stabilizeMonthlyRefinedInventory,
  validateRefinedInventoryProbePayload,
} from "./roadmap-status.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const NOW = Date.parse("2026-08-30T00:00:00Z");

function refinedPage(nodes, issueCount = nodes.length, pageInfo = { hasNextPage: false, endCursor: null }) {
  return { issueCount, pageInfo, nodes };
}

function refinedNode(number, mergedAt, baseRefName = "main") {
  return { number, mergedAt, baseRefName };
}

describe("monthly refined-inventory cap authority", () => {
  it.each([{ args: [] }, { args: ["--publish"] }])("refuses a non-probe invocation: $args", ({ args }) => {
    const result = spawnSync(process.execPath, ["scripts/roadmap-status.mjs", ...args], {
      cwd: repoRoot,
      encoding: "utf8",
      env: {},
    });
    expect(result.status).toBe(2);
    expect(result.stderr).toContain("Expected --resolve-probe-job");
    expect(result.stdout).toBe("");
  });

  it.each([
    [403, {}, 250, "You have exceeded a secondary rate limit"],
    [403, { "retry-after": "0" }, 0],
    [429, { "retry-after": "2" }, 2_000],
    [429, { "retry-after": "10" }, 5_000],
    [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1_000 + 3) }, 3_000],
    [403, { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(NOW / 1_000 - 1) }, 0],
  ])("retries a read-only search after status %s and headers %j", async (status, headers, delay, message) => {
    const originalSetTimeout = globalThis.setTimeout;
    const timer = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback) => originalSetTimeout(callback, 0));
    const clock = vi.spyOn(Date, "now").mockReturnValue(NOW);
    try {
      const calls = [];
      const result = await collectLiveMonthlyRefinedInventory({
        repository: "chase-sets/chase-sets",
        token: "fixture",
        nowMs: NOW,
        request: async (url, init) => {
          expect(url).toBe("https://api.github.com/graphql");
          expect(init.method).toBe("POST");
          const { query, variables } = JSON.parse(init.body);
          expect(query).toContain("search(query:");
          expect(query).not.toMatch(/\bmutation\b/);
          calls.push(variables);
          if (calls.length === 1) return Response.json({ message }, { status, headers });
          return Response.json({ data: { search: refinedPage([refinedNode(2, "2026-07-10T00:00:00Z")]) } });
        },
      });
      expect(result.acceptedAttempts).toEqual([1, 2]);
      expect(result.collection.count).toBe(1);
      expect(calls).toEqual(Array(3).fill({ query: result.window.query, after: null }));
      expect(timer.mock.calls.map(([, ms]) => ms)).toEqual([delay]);
    } finally {
      timer.mockRestore();
      clock.mockRestore();
    }
  });

  it.each([
    [403, {}, 1],
    [429, { "retry-after": "0" }, 3],
  ])("bounds requests on persistent status %s", async (status, headers, expectedCalls) => {
    let calls = 0;
    await expect(
      collectLiveMonthlyRefinedInventory({
        repository: "chase-sets/chase-sets",
        token: "fixture",
        request: async () => {
          calls += 1;
          return Response.json({ message: "Forbidden" }, { status, headers });
        },
      }),
    ).rejects.toThrow(`GitHub request failed: ${status}`);
    expect(calls).toBe(expectedCalls);
  });

  it("rejects a successful GraphQL response that omits the search result", async () => {
    await expect(
      collectLiveMonthlyRefinedInventory({
        repository: "chase-sets/chase-sets",
        token: "fixture",
        request: async () => Response.json({ data: {} }),
      }),
    ).rejects.toMatchObject({ code: "ROADMAP_REFINED_INVENTORY_PAGE_INVALID" });
  });

  it("derives the exact UTC half-open trailing-28-day query and canonical LF identity bytes", async () => {
    const nowMs = Date.parse("2026-08-30T18:45:00.000Z");
    const window = deriveMonthlyRefinedInventoryWindow(nowMs);
    expect(window).toEqual({
      month: "2026-08",
      windowStart: "2026-07-04T00:00:00.000Z",
      windowEndExclusive: "2026-08-01T00:00:00.000Z",
      query: "repo:chase-sets/chase-sets is:pr is:merged base:main merged:2026-07-04..2026-07-31",
    });
    const pages = [
      refinedPage([refinedNode(9, "2026-07-31T23:59:59.999Z"), refinedNode(2, "2026-07-04T00:00:00.000Z")], 3, {
        hasNextPage: true,
        endCursor: "page-2",
      }),
      refinedPage([refinedNode(5, "2026-07-18T12:34:56Z")], 3),
    ];
    const result = await collectMonthlyRefinedInventory({ window, loadPage: async () => pages.shift() });
    expect(result).toMatchObject({ pages: 2, count: 3 });
    expect(result.canonicalText).toBe(
      "2|2026-07-04T00:00:00.000Z|main\n5|2026-07-18T12:34:56.000Z|main\n9|2026-07-31T23:59:59.999Z|main",
    );
    expect(Buffer.from(result.canonicalText, "utf8").at(-1)).not.toBe(0x0a);
    expect(result.digest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("accepts 999 only after ten complete pages and fails closed at 1,000 and 1,001", async () => {
    const window = deriveMonthlyRefinedInventoryWindow(Date.parse("2026-08-30T00:00:00.000Z"));
    const rows = Array.from({ length: 999 }, (_, index) =>
      refinedNode(index + 1, `2026-07-${String(4 + (index % 28)).padStart(2, "0")}T00:00:00.000Z`),
    );
    let page = 0;
    const accepted = await collectMonthlyRefinedInventory({
      window,
      loadPage: async () => {
        const nodes = rows.slice(page * 100, (page + 1) * 100);
        page += 1;
        return refinedPage(nodes, 999, { hasNextPage: page < 10, endCursor: page < 10 ? `p${page + 1}` : null });
      },
    });
    expect(accepted).toMatchObject({ pages: 10, count: 999 });
    for (const total of [1_000, 1_001]) {
      await expect(
        collectMonthlyRefinedInventory({ window, loadPage: async () => refinedPage([], total) }),
      ).rejects.toMatchObject({ code: "ROADMAP_REFINED_INVENTORY_SEARCH_LIMIT" });
    }
  });

  it("rejects cursor/total/identity/time/base defects and stabilizes only consecutive equal full digests", async () => {
    const window = deriveMonthlyRefinedInventoryWindow(Date.parse("2026-08-30T00:00:00.000Z"));
    const valid = refinedNode(1, "2026-07-10T00:00:00.000Z");
    await expect(
      collectMonthlyRefinedInventory({
        window,
        loadPage: async (after) =>
          after === null
            ? refinedPage([valid], 2, { hasNextPage: true, endCursor: "same" })
            : refinedPage([refinedNode(2, "2026-07-11T00:00:00.000Z")], 3),
      }),
    ).rejects.toMatchObject({ code: "ROADMAP_REFINED_INVENTORY_TOTAL_CHANGED" });
    for (const invalid of [
      refinedNode(0, valid.mergedAt),
      refinedNode(1, "2026-08-01T00:00:00.000Z"),
      refinedNode(1, valid.mergedAt, "release"),
    ]) {
      await expect(
        collectMonthlyRefinedInventory({ window, loadPage: async () => refinedPage([invalid]) }),
      ).rejects.toMatchObject({ code: "ROADMAP_REFINED_INVENTORY_IDENTITY_INVALID" });
    }
    const attempts = ["a".repeat(64), "b".repeat(64), "b".repeat(64)];
    const stabilized = await stabilizeMonthlyRefinedInventory(async () => ({
      pages: 1,
      count: 1,
      digest: attempts.shift(),
      rows: [],
      canonicalText: "",
    }));
    expect(stabilized.acceptedAttempts).toEqual([2, 3]);
    expect(stabilized.attempts).toHaveLength(3);
    await expect(
      stabilizeMonthlyRefinedInventory(async (attempt) => ({
        pages: 1,
        count: 1,
        digest: String(attempt).repeat(64),
        rows: [],
        canonicalText: "",
      })),
    ).rejects.toMatchObject({ code: "ROADMAP_REFINED_INVENTORY_UNSTABLE" });
  });

  it("closes and canonicalizes the nonce/run/attempt/job/head/query authority payload", () => {
    const window = deriveMonthlyRefinedInventoryWindow(Date.parse("2026-08-30T00:00:00.000Z"));
    const digest = "a".repeat(64);
    const payload = {
      schemaVersion: "roadmap-refined-inventory-authority-probe/v1",
      repository: "chase-sets/chase-sets",
      workflow: "backlog-roadmap-status.yml",
      runId: 10,
      runAttempt: 1,
      jobId: 20,
      headSha: "b".repeat(40),
      nonce: "c".repeat(32),
      checkedAt: "2026-08-30T00:00:00.000Z",
      query: window.query,
      month: window.month,
      windowStart: window.windowStart,
      windowEndExclusive: window.windowEndExclusive,
      attempts: [
        { attempt: 1, pages: 10, count: 999, digest },
        { attempt: 2, pages: 10, count: 999, digest },
      ],
      acceptedAttempts: [1, 2],
      mergedPrCount: 999,
      cap: 1998,
      identitySha256: digest,
    };
    expect(validateRefinedInventoryProbePayload(payload)).toBe(true);
    expect(canonicalRefinedInventoryProbeBytes(payload)).toEqual(Buffer.from(`${JSON.stringify(payload)}\n`, "utf8"));
    for (const mutant of [
      { ...payload, unknown: true },
      { ...payload, attempts: payload.attempts.map((attempt) => ({ ...attempt, unknown: true })) },
      { ...payload, acceptedAttempts: [2, 3] },
      { ...payload, cap: 1999 },
      { ...payload, nonce: "C".repeat(32) },
    ]) {
      expect(validateRefinedInventoryProbePayload(mutant)).toBe(false);
    }
  });
});

describe("backlog documentation", () => {
  it("binds backlog-model outcome and scheduling contract", () => {
    const prose = readFileSync(path.join(repoRoot, "docs", "contributing", "backlog-model.md"), "utf8").replace(
      /\s+/g,
      " ",
    );
    for (const literal of [
      "Milestone = finite outcome membership and exit-gate closure",
      "Every executable slice belongs to exactly one committed outcome milestone",
      "Candidate milestones hold triaged future capabilities",
      "Open milestones have `due_on: null`",
      "stable GitHub milestone identity owns",
      "Malformed or duplicate metadata is an explicit error",
      "A milestone without outcome metadata is not",
      "Completion forecasting is owned by #7465.",
      "Outcome order** is agent-owned order across all committed outcomes",
      "Committed outcomes compare by their outcome `order` alone, across tracks, then by milestone number; track names never decide rank.",
      "`scripts/next-work.mjs` is the computed Selection.",
      "An evidenced p0 emergency may run ahead of its rank only with a recorded `p0-emergency` reason (#9946).",
      "belongs to one **lane class**: `product` is `kind:product`; `ops` is `kind:ops` or a title starting `[controller]`; `other` is everything else.",
      "Blocker** is a native correctness edge, never a scheduling opinion",
      "Dispatch rank** is agent-maintained issue order inside the selected outcome",
      "p0 interrupts an active lane only",
      "p1 wins an otherwise equal next-lane choice",
      "is ordinary work; p3 is opportunistic",
      "p3 is opportunistic",
      "drained merge queue with no sibling pull",
    ])
      expect(prose).toContain(literal);
  });

  it("binds Probe ladder lifecycle and authority boundaries to the documentation contract", () => {
    const docs = readFileSync(path.join(repoRoot, "docs", "contributing", "backlog-model.md"), "utf8").replaceAll(
      "\r\n",
      "\n",
    );
    const lifecycleRequirements = [
      "time-boxed evidence gathering",
      "what a slice needs before dispatch",
      "evidence available only after its prerequisite has landed",
      "at the exact lifecycle boundary where the observed state exists",
    ];
    const authoritativeProbeContract = (markdown) => {
      const lines = markdown.split(/\r?\n/);
      const structuralLines = [];
      const rawHtmlUntilBlankTags = new Set(
        "address article aside blockquote body caption center col colgroup dd details dialog dir div dl dt fieldset figcaption figure footer form frame frameset h1 h2 h3 h4 h5 h6 head header hr html iframe legend li link main menu menuitem nav noframes ol optgroup option p param search section summary table tbody td tfoot th thead title tr track ul".split(
          " ",
        ),
      );
      let commentOpen = false;
      let fence;
      let rawHtmlClosingTag;
      let rawHtmlUntilBlank = false;

      const stripHtmlComments = (line) => {
        let visible = "";
        let cursor = 0;
        while (cursor < line.length) {
          if (commentOpen) {
            const close = line.indexOf("-->", cursor);
            if (close === -1) return visible;
            commentOpen = false;
            cursor = close + 3;
            continue;
          }

          const open = line.indexOf("<!--", cursor);
          const close = line.indexOf("-->", cursor);
          if (close !== -1 && (open === -1 || close < open)) throw new Error("Unmatched HTML comment close");
          if (open === -1) return visible + line.slice(cursor);
          visible += line.slice(cursor, open);
          commentOpen = true;
          cursor = open + 4;
        }
        return visible;
      };
      const closingFence = (line, activeFence) => {
        const match = line.match(/^ {0,3}(`{3,}|~{3,})[ \t]*$/);
        return match?.[1][0] === activeFence.marker && match[1].length >= activeFence.length;
      };

      for (const raw of lines) {
        if (fence) {
          structuralLines.push({ kind: "code", raw, visible: "" });
          if (closingFence(raw, fence)) fence = undefined;
          continue;
        }
        if (rawHtmlClosingTag) {
          structuralLines.push({ kind: "raw-html", raw, visible: "" });
          if (new RegExp(`</${rawHtmlClosingTag}\\s*>`, "i").test(raw)) rawHtmlClosingTag = undefined;
          continue;
        }
        if (rawHtmlUntilBlank) {
          if (raw.trim() === "") {
            rawHtmlUntilBlank = false;
            structuralLines.push({ kind: "normal", raw, visible: "" });
          } else {
            structuralLines.push({ kind: "raw-html", raw, visible: "" });
          }
          continue;
        }

        const visible = stripHtmlComments(raw);
        if (commentOpen && visible === "") {
          structuralLines.push({ kind: "invisible", raw, visible });
          continue;
        }
        const openingFence = visible.match(/^ {0,3}(`{3,}|~{3,})(?:[^`~]*)$/);
        if (openingFence) {
          fence = { marker: openingFence[1][0], length: openingFence[1].length };
          structuralLines.push({ kind: "code", raw, visible: "" });
          continue;
        }
        const closingTagBlock = visible.match(/^ {0,3}<(pre|script|style|textarea|code)(?=[\s>])/i)?.[1];
        if (closingTagBlock) {
          structuralLines.push({ kind: "raw-html", raw, visible: "" });
          if (!new RegExp(`</${closingTagBlock}\\s*>`, "i").test(visible)) rawHtmlClosingTag = closingTagBlock;
          continue;
        }
        const untilBlankTag = visible.match(/^ {0,3}<([A-Za-z][\w-]*)(?=[\s>])/i)?.[1]?.toLowerCase();
        const completeTagBlock = /^ {0,3}<\/?[A-Za-z][A-Za-z0-9-]*(?:[ \t]+[^>]*)?\/?>[ \t]*$/.test(visible);
        if (rawHtmlUntilBlankTags.has(untilBlankTag) || completeTagBlock) {
          rawHtmlUntilBlank = true;
          structuralLines.push({ kind: "raw-html", raw, visible: "" });
          continue;
        }
        if (/^(?: {4}|\t)/.test(visible)) {
          structuralLines.push({ kind: "code", raw, visible: "" });
          continue;
        }
        structuralLines.push({
          kind: visible.trim() === "" && raw.trim() !== "" ? "invisible" : "normal",
          raw,
          visible,
        });
      }
      if (commentOpen) throw new Error("Unclosed HTML comment");

      const headingText = ({ kind, visible }) =>
        kind === "normal" ? visible.match(/^ {0,3}##(?!#)[ \t]+(.+?)[ \t]*#*[ \t]*$/)?.[1] : undefined;
      const ladderHeadings = structuralLines
        .map((line, index) => ({ index, text: headingText(line) }))
        .filter(({ text }) => text === "The ladder");
      expect(ladderHeadings).toHaveLength(1);
      const ladderStart = ladderHeadings[0].index;
      const nextLevelTwoHeading = structuralLines.findIndex(
        (line, index) => index > ladderStart && headingText(line) !== undefined,
      );
      const ladderEnd = nextLevelTwoHeading === -1 ? structuralLines.length : nextLevelTwoHeading;

      const pipeCells = ({ kind, visible }) => {
        if (kind !== "normal") return undefined;
        const trimmed = visible.trim();
        if (!trimmed.startsWith("|") || !trimmed.endsWith("|")) return undefined;
        return trimmed
          .slice(1, -1)
          .split(/(?<!\\)\|/)
          .map((cell) => cell.trim());
      };
      const probeRows = [];
      for (let index = ladderStart + 1; index + 1 < ladderEnd; index += 1) {
        const headerCells = pipeCells(structuralLines[index]);
        const delimiterCells = pipeCells(structuralLines[index + 1]);
        if (
          !headerCells ||
          !delimiterCells ||
          headerCells.length !== delimiterCells.length ||
          !delimiterCells.every((cell) => /^:?-{3,}:?$/.test(cell))
        )
          continue;

        let tableEnd = index + 1;
        const tableProbeRows = [];
        for (let rowIndex = index + 2; rowIndex < ladderEnd; rowIndex += 1) {
          const cells = pipeCells(structuralLines[rowIndex]);
          if (!cells || cells.length !== headerCells.length) break;
          tableEnd = rowIndex;
          if (cells[0] === "**Probe**") tableProbeRows.push(rowIndex);
        }
        probeRows.push(...tableProbeRows.map((rowIndex) => ({ index: rowIndex, tableEnd })));
        index = tableEnd;
      }
      expect(probeRows).toHaveLength(1);
      const probe = probeRows[0];
      expect(probe.index).toBe(probe.tableEnd);
      const probeRow = structuralLines[probe.index].visible.trim();

      const paragraphAt = (start) => {
        if (structuralLines[start]?.kind !== "normal" || structuralLines[start].visible.trim() === "") return undefined;
        let end = start;
        while (
          end + 1 < ladderEnd &&
          structuralLines[end + 1].kind === "normal" &&
          structuralLines[end + 1].visible.trim() !== ""
        )
          end += 1;
        return {
          end,
          text: structuralLines
            .slice(start, end + 1)
            .map(({ visible: paragraphLine }) => paragraphLine)
            .join("\n")
            .trim(),
        };
      };
      const paragraphs = [];
      for (let index = ladderStart + 1; index < ladderEnd; index += 1) {
        const paragraph = paragraphAt(index);
        if (!paragraph) continue;
        paragraphs.push(paragraph);
        index = paragraph.end;
      }
      const authorityClosureParagraphs = paragraphs.filter(({ text: paragraph }) =>
        paragraph.startsWith("The **native GitHub issue type is the form of the work and is authoritative.**"),
      );
      expect(authorityClosureParagraphs).toHaveLength(1);
      const authorityClosureParagraph = authorityClosureParagraphs[0];
      let adjacentIndex = probe.index + 1;
      while (
        adjacentIndex < ladderEnd &&
        (structuralLines[adjacentIndex].kind === "invisible" ||
          (structuralLines[adjacentIndex].kind === "normal" && structuralLines[adjacentIndex].visible.trim() === ""))
      )
        adjacentIndex += 1;
      expect(paragraphAt(adjacentIndex)?.text).toBe(authorityClosureParagraph.text);
      return { probeRow, authorityClosureParagraph: authorityClosureParagraph.text };
    };
    const expectProbeContract = (markdown) => {
      const { probeRow, authorityClosureParagraph } = authoritativeProbeContract(markdown);
      for (const requirement of lifecycleRequirements) expect(probeRow).toContain(requirement);

      for (const literal of [
        "do not authorize an",
        "implementation result, staging/deploy verification, a provider or operator",
        "claim, or an ongoing-monitoring result",
        "exact authority, captured artifact, lifecycle moment, and bounded",
        "unknown/failure behavior",
        "post-landing evidence is not collected before the",
        "landed/deployed state it observes exists",
        "independent acceptance by the authorized host/reviewer may close a Probe without",
        "a pull request only after that Probe's own acceptance criteria are met;",
      ])
        expect(authorityClosureParagraph).toContain(literal);

      expect(authorityClosureParagraph).toMatch(/met;\s+acceptance is a\s+closure control, not evidence authority/);
      expect(probeRow).not.toContain("what evidence a slice needs before dispatch | as surfaced");
      for (const forbiddenConflation of [
        "a generic Probe authorizes an implementation result",
        "post-landing evidence is collected before the landed/deployed state it observes exists",
      ])
        expect(authorityClosureParagraph).not.toContain(forbiddenConflation);
      expect(authorityClosureParagraph).not.toMatch(/acceptance is\s+evidence authority/);
    };

    expectProbeContract(docs);
    const { probeRow, authorityClosureParagraph } = authoritativeProbeContract(docs);
    const probeAndAuthority = `${probeRow}\n\n${authorityClosureParagraph}`;
    for (const requirement of lifecycleRequirements) {
      const withoutRequirement = docs.replace(probeRow, probeRow.replace(requirement, ""));
      expect(() => expectProbeContract(withoutRequirement)).toThrow();
      expect(() => expectProbeContract(`${withoutRequirement}\n<!-- ${requirement} -->`)).toThrow();
    }
    expect(() => expectProbeContract(docs.replace(probeRow, probeRow.replace("**Probe**", "**Decision**")))).toThrow();
    expect(() => expectProbeContract(docs.replace(probeRow, `${probeRow}\n${probeRow}`))).toThrow();
    expect(() =>
      expectProbeContract(
        docs
          .replace(probeRow, "")
          .replace("\n## What each GitHub primitive means", `\n${probeRow}\n\n## What each GitHub primitive means`),
      ),
    ).toThrow();
    expect(() => expectProbeContract(docs.replace(probeRow, `<!-- ${probeRow} -->`))).toThrow();
    expect(() => expectProbeContract(docs.replace(probeRow, `<!--\n${probeRow}\n-->`))).toThrow();
    expect(() => expectProbeContract(docs.replace(probeRow, `> ${probeRow}`))).toThrow();
    expect(() =>
      expectProbeContract(docs.replace(authorityClosureParagraph, `<!-- ${authorityClosureParagraph} -->`)),
    ).toThrow();
    expect(() =>
      expectProbeContract(docs.replace(authorityClosureParagraph, `<!--\n${authorityClosureParagraph}\n-->`)),
    ).toThrow();
    expect(() =>
      expectProbeContract(
        docs.replace(
          authorityClosureParagraph,
          authorityClosureParagraph
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n"),
        ),
      ),
    ).toThrow();
    expect(() =>
      expectProbeContract(
        docs
          .replace(authorityClosureParagraph, "")
          .replace(
            "\n## What each GitHub primitive means",
            `\n${authorityClosureParagraph}\n\n## What each GitHub primitive means`,
          ),
      ),
    ).toThrow();
    expect(() =>
      expectProbeContract(
        docs.replace(
          probeAndAuthority,
          `${probeRow}\n\nUnrelated visible adjacency text.\n\n${authorityClosureParagraph}`,
        ),
      ),
    ).toThrow();
    expect(() =>
      expectProbeContract(docs.replace(probeAndAuthority, `\`\`\`markdown\n${probeAndAuthority}\n\`\`\``)),
    ).toThrow();
    expect(() => expectProbeContract(docs.replace(probeAndAuthority, `<pre>\n${probeAndAuthority}\n</pre>`))).toThrow();
    expect(() =>
      expectProbeContract(
        docs.replace(
          probeAndAuthority,
          probeAndAuthority
            .split("\n")
            .map((line) => `    ${line}`)
            .join("\n"),
        ),
      ),
    ).toThrow();
    expect(() => expectProbeContract(docs.replace(probeAndAuthority, `<!--\n${probeAndAuthority}`))).toThrow();
    expect(() => expectProbeContract(docs.replace(probeRow, `-->\n${probeRow}`))).toThrow();

    const weakenedRealLadder = docs.replace(
      probeRow,
      probeRow.replace("time-boxed evidence gathering", "evidence gathering"),
    );
    const duplicateHeadingMask = [
      "## The ladder",
      "",
      "| Level | Lives in | Answers | Changes |",
      "|---|---|---|---|",
      probeRow,
      "",
      authorityClosureParagraph,
      "",
      "## The ladder",
    ].join("\n");
    expect(() => expectProbeContract(weakenedRealLadder.replace("## The ladder", duplicateHeadingMask))).toThrow();

    expectProbeContract(
      docs.replace(
        probeAndAuthority,
        `${probeRow}\n<!--\n## The ladder\n${probeRow}\ninvisible adjacency note\n-->\n\n${authorityClosureParagraph}`,
      ),
    );
  });
});
