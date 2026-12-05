import { spawn } from "node:child_process";
import { describe, expect, it } from "vitest";
import { evidenceWindowSourceReady, killEvidenceWindowSourceAtCut } from "./evidence-window-source-child";

const cut = "pre-source";
const deadlines = { startupMs: 10_000, checkpointMs: 100, exitMs: 5_000 };

function fixture(script: string) {
  return spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
}

const ready = `console.log(${JSON.stringify(evidenceWindowSourceReady)});`;
const mark = `console.log(${JSON.stringify(`CUT:${cut}`)});`;
const park = "setTimeout(() => {}, 20_000);";

describe("Ordering crash fixture", () => {
  it("waits for READY and the exact checkpoint, then confirms the real child was killed", async () => {
    const child = fixture(`${ready} ${mark} ${park}`);
    await killEvidenceWindowSourceAtCut(child, cut, deadlines);
    expect(child.signalCode).toBe("SIGTERM");
  });

  it("kills the child on a startup timeout and identifies startup rather than the checkpoint", async () => {
    const child = fixture(park);
    await expect(killEvidenceWindowSourceAtCut(child, cut, { ...deadlines, startupMs: 100 })).rejects.toThrow(
      "did not start before checkpoint pre-source",
    );
    expect(child.signalCode).toBe("SIGTERM");
  });

  it("kills the child on a separate timeout after startup", async () => {
    const child = fixture(`${ready} ${park}`);
    await expect(killEvidenceWindowSourceAtCut(child, cut, deadlines)).rejects.toThrow(
      "started but did not reach checkpoint pre-source",
    );
    expect(child.signalCode).toBe("SIGTERM");
  });

  it("refuses a checkpoint reported without a prior READY", async () => {
    const child = fixture(`${mark} ${park}`);
    await expect(killEvidenceWindowSourceAtCut(child, cut, deadlines)).rejects.toThrow("unexpected checkpoint");
    expect(child.signalCode).toBe("SIGTERM");
  });

  it("does not confuse an early child exit with a successfully killed fixture", async () => {
    const child = fixture(`${ready} process.exitCode = 17;`);
    await expect(killEvidenceWindowSourceAtCut(child, cut, { ...deadlines, checkpointMs: 10_000 })).rejects.toThrow(
      "exited before checkpoint pre-source: 17",
    );
  });
});
