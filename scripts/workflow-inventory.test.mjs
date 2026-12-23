import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createWorkflowInventory, writeWorkflowInventory } from "./workflow-inventory.mjs";

function fixtureRoot() {
  const root = mkdtempSync(join(tmpdir(), "workflow-inventory-"));
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(root, ".github", "workflows", "sample.yml"),
    [
      "name: Sample",
      "on:",
      "  pull_request:",
      "  workflow_dispatch:",
      "permissions:",
      "  contents: read",
      "concurrency:",
      "  group: sample",
      "  cancel-in-progress: false",
      "jobs:",
      "  build:",
      "    name: Build",
      "    runs-on: ubuntu-latest",
      "    timeout-minutes: 15",
      "    permissions:",
      "      contents: read",
      "    outputs:",
      "      digest: ${{ steps.image.outputs.digest }}",
      "    steps:",
      "      - id: image",
      "        uses: docker/build-push-action@abc",
      "      - name: Write evidence",
      "        run: node scripts/write.mjs --out artifacts/evidence.json",
      "      - name: Upload",
      "        uses: actions/upload-artifact@abc",
      "        with:",
      "          name: evidence",
      "          path: artifacts/evidence.json",
      "          if-no-files-found: error",
      "          run-id: ${{ github.run_id }}",
      "        env:",
      "          TOKEN: ${{ secrets.DEPLOY_TOKEN }}",
      "",
    ].join("\n"),
  );
  return root;
}

describe("workflow inventory", () => {
  it("records workflow, job, artifact, permission, output and secret wiring without values", () => {
    const root = fixtureRoot();
    try {
      const [workflow] = createWorkflowInventory({ root }).workflows;
      expect(workflow).toMatchObject({
        file: ".github/workflows/sample.yml",
        name: "Sample",
        triggers: ["pull_request", "workflow_dispatch"],
        permissions: { contents: "read" },
        concurrency: { "cancel-in-progress": false, group: "sample" },
      });
      expect(workflow.secretReferences).toEqual(["DEPLOY_TOKEN"]);
      expect(workflow.jobs[0]).toMatchObject({
        id: "build",
        outputs: { digest: "${{ steps.image.outputs.digest }}" },
        permissions: { contents: "read" },
        secretReferences: ["DEPLOY_TOKEN"],
      });
      expect(workflow.jobs[0].steps[1].outputReferences).toEqual([]);
      expect(workflow.jobs[0].outputs.digest).toContain("steps.image.outputs.digest");
      expect(workflow.jobs[0].steps.at(-1).artifact).toMatchObject({
        direction: "upload",
        name: "evidence",
        path: "artifacts/evidence.json",
        ifNoFilesFound: "error",
      });
      expect(JSON.stringify(workflow)).not.toContain("DEPLOY_TOKEN_VALUE");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  it("fails check mode when a workflow is added", () => {
    const root = fixtureRoot();
    try {
      writeWorkflowInventory({ root });
      expect(() => writeWorkflowInventory({ root, check: true })).not.toThrow();
      writeFileSync(join(root, ".github", "workflows", "new.yml"), "name: New\non: workflow_dispatch\njobs: {}\n");
      expect(() => writeWorkflowInventory({ root, check: true })).toThrow(/inventory is stale/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
