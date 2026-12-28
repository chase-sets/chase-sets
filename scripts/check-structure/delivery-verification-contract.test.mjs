import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const readProse = (relativePath) =>
  readFileSync(new URL(`../../${relativePath}`, import.meta.url), "utf8").replace(/\s+/g, " ");
const verificationContractFiles = ["AGENTS.md", "docs/runbooks/digitalocean-platform-deployment.md"].map(
  (relativePath) => ({ relativePath, text: readProse(relativePath) }),
);
const scopedVerifierCommand = ["node", "./scripts/verify-static", "scoped.mjs"].join(" ");
const scopedExitContract =
  "Exit 3 from `typecheck:changed` means full Typecheck is required and no local compiler ran; disclose it as not executed, not a pass.";

describe("direct delivery", () => {
  it("requires independent review, current-head checks and queued landing", () => {
    const direct = readProse("AGENTS.md").split("## Engineering")[0];
    expect(direct).toContain("Get independent review of the current change, resolve blockers");
    expect(direct).toContain("require green checks on the actual head and land through the merge queue");
    expect(direct).toContain("Never count a skipped check as a pass");
    expect(direct).toContain("Respect publication permissions");
    expect(direct).toContain("verify against it when available and authorized");
    expect(direct).toContain("Mocks alone do not prove compatibility");
    expect(direct).toContain("not permission to use a live service");
  });

  it("keeps scope decisions with Todd and protects running work", () => {
    const backlogModel = readProse("docs/contributing/backlog-model.md");
    expect(backlogModel).toContain(
      "Todd decides which product outcome or pilot is the current priority, and whether accepted product scope is added or dropped.",
    );
    expect(backlogModel).toContain("Do not interrupt running work to start another task.");
    expect(backlogModel).toContain("Nothing preempts a live heavy-slot owner.");
  });
});

function assertScopedContract(text) {
  expect(text).toContain(
    "The ordinary lane pre-push set is changed-file Prettier, `pnpm run format:check -- --changed`, `pnpm run typecheck:changed`, named non-DB focused tests, and `scripts/check-structure/issue-reference-comments.test.mjs` when non-test source changed.",
  );
  expect(text).toContain(
    "The scoped `typecheck:changed` runs without heavy admission; hosted exact-head `Typecheck` remains authoritative.",
  );
  expect(text).toContain(scopedExitContract);
  expect(text).toContain("Prettier is `--write` on committed changed files.");
  expect(text).toContain(
    "Lanes run no `verify:*` gate (including `verify:static:scoped`), local DB test, workspace-wide or full battery, or other unadmitted heavy command",
  );
  expect(text).not.toContain("Keep `pnpm run verify`");
  expect(text).not.toContain("Focused local `test:db`");
  expect(text).not.toContain("A focused local `test:db`");
  expect(text).not.toContain("Run pnpm run verify");
  expect(text).not.toContain("Run pnpm run test:db");
  expect(text).not.toContain("Run node ./scripts/verify-static");
  const banStart = text.indexOf("Lanes run no `verify:*` gate");
  const banEnd = text.indexOf("hosted CI owns", banStart);
  expect(banStart).toBeGreaterThanOrEqual(0);
  expect(banEnd).toBeGreaterThan(banStart);
  for (const match of text.matchAll(/verify:static:scoped|verify-static-scoped/g)) {
    expect(match.index).toBeGreaterThanOrEqual(banStart);
    expect(match.index).toBeLessThan(banEnd);
  }
}

describe("local verification contract", () => {
  it("pins the scoped contract in the repository instructions and the deployment runbook", () => {
    for (const { text } of verificationContractFiles) assertScopedContract(text);
  });

  it.each(
    verificationContractFiles.flatMap(({ relativePath, text }) => [
      [relativePath, "old verify sentence", `${text}\nKeep \`pnpm run verify\` as a local gate.\n`],
      [relativePath, "scoped verifier command", `${text}\nRun pnpm verify:static:scoped before push.\n`],
      [relativePath, "node scoped verifier command", `${text}\nRun ${scopedVerifierCommand} before push.\n`],
      [relativePath, "local database command", `${text}\nRun pnpm run test:db before push.\n`],
      [relativePath, "whole verify command", `${text}\nRun pnpm run verify before push.\n`],
      [relativePath, "typecheck removed from ordinary set", text.replace("`pnpm run typecheck:changed`, ", "")],
      [relativePath, "exit 3 relabeled as a pass", text.replace(scopedExitContract, "Exit 3 counts as a scoped pass.")],
    ]),
  )("rejects the $relativePath $1 mutant", (_relativePath, _name, mutant) => {
    expect(() => assertScopedContract(mutant)).toThrow();
  });
});
