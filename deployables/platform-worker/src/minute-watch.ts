import type { WorkerRunner } from "@chase-sets/bounded-context-module";

// In TypeScript these two begin their interval anew with each worker and claim a row only then. So after a
// release it stays due for up to an interval although they run. The native ones go by the row.
const OWN_CLOCK_JOBS: ReadonlySet<string> = new Set([
  "channels.ebay-account-deletion-consumer",
  "channels.ebay-account-deletion-receipt-expiry",
]);

/** The runners whose row tells when they should run next. */
export function timedByTheirRow(
  runners: readonly WorkerRunner[],
  isHosted: (runner: WorkerRunner) => boolean,
): readonly WorkerRunner[] {
  return runners.filter((runner) => isHosted(runner) || !OWN_CLOCK_JOBS.has(runner.name));
}

/**
 * Reads at once and then every minute what an alert needs, as how long refunds wait or how late the jobs are. It
 * is a timer and no scheduled job, so it goes on while the jobs stand still. A read that is still out is not
 * repeated. The result stops it.
 */
export function watchEveryMinute<Reading>(
  input: Readonly<{
    read: () => Promise<Reading>;
    report: (reading: Reading) => void;
    onError: (error: unknown) => void;
    intervalMs?: number;
  }>,
): () => void {
  let isReading = false;
  const look = async () => {
    if (isReading) return;
    isReading = true;
    try {
      input.report(await input.read());
    } catch (error) {
      input.onError(error);
    } finally {
      isReading = false;
    }
  };
  void look();
  const timer = setInterval(() => void look(), input.intervalMs ?? 60_000);
  timer.unref?.();
  return () => clearInterval(timer);
}
