/**
 * Reads at once and then every minute how long refunds wait. It is a timer and no scheduled job, so it goes on
 * while the jobs stand still, among them the one that asks for the refunds. A read that is still out is not
 * repeated. The result stops it.
 */
export function watchWaitingRefunds<Ages>(
  input: Readonly<{
    read: () => Promise<Ages>;
    report: (ages: Ages) => void;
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
