import type { ChildProcessByStdio } from "node:child_process";
import { createInterface } from "node:readline";
import type { Readable } from "node:stream";

export const evidenceWindowSourceReady = "READY:evidence-window-source";
export const evidenceWindowSourceRestartTimeoutMs = 40_000;
const defaultDeadlines = { startupMs: 30_000, checkpointMs: 8_000, exitMs: 5_000 };

export async function killEvidenceWindowSourceAtCut(
  child: ChildProcessByStdio<null, Readable, Readable>,
  cut: string,
  deadlines = defaultDeadlines,
): Promise<void> {
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  child.stderr.resume();
  const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once("close", (code, signal) => resolve({ code, signal }));
  });
  let watchdog: ReturnType<typeof setTimeout> | undefined;
  let ready = false;
  let reached = false;
  const checkpoint = new Promise<void>((resolve, reject) => {
    const arm = (ms: number, reason: string) => {
      clearTimeout(watchdog);
      watchdog = setTimeout(() => reject(new Error(reason)), ms);
    };
    arm(deadlines.startupMs, `Ordering fixture did not start before checkpoint ${cut}`);
    child.once("error", reject);
    void closed.then(({ code, signal }) => {
      reject(
        new Error(`Ordering fixture exited before ${ready ? "checkpoint" : "startup for"} ${cut}: ${code ?? signal}`),
      );
    });
    lines.on("line", (line) => {
      if (!ready && line === evidenceWindowSourceReady) {
        ready = true;
        arm(deadlines.checkpointMs, `Ordering fixture started but did not reach checkpoint ${cut}`);
      } else if (line.startsWith("CUT:")) {
        if (!ready || line !== `CUT:${cut}`) {
          reject(new Error(`Ordering fixture reported an unexpected checkpoint while waiting for ${cut}`));
        } else {
          resolve();
        }
      }
    });
  });
  try {
    await checkpoint;
    reached = true;
  } finally {
    clearTimeout(watchdog);
    lines.close();
    const killed = child.exitCode === null && child.signalCode === null && child.pid !== undefined && child.kill();
    let exitWatchdog: ReturnType<typeof setTimeout> | undefined;
    try {
      const { signal } = await Promise.race([
        closed,
        new Promise<never>((_, reject) => {
          exitWatchdog = setTimeout(
            () => reject(new Error(`Ordering fixture did not exit after stopping at checkpoint ${cut}`)),
            deadlines.exitMs,
          );
        }),
      ]);
      if (reached && (!killed || signal !== "SIGTERM")) {
        throw new Error(`Ordering fixture was not killed at checkpoint ${cut}`);
      }
    } finally {
      clearTimeout(exitWatchdog);
    }
  }
}
