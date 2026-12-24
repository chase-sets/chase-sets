/** One import shares the worker's database connections with every other runner, so it uses only a few at once. */
const IMPORT_STREAM_CONCURRENCY = 3;

/**
 * Runs `run` for every item, a few at a time, and returns the results in item order. After the first failure or an
 * abort no further item starts, and the items already running settle before it throws, so nothing is still writing.
 */
export async function mapBounded<T, R>(
  items: readonly T[],
  run: (item: T) => Promise<R>,
  signal?: AbortSignal,
): Promise<readonly R[]> {
  const results = new Array<R>(items.length);
  const failures: unknown[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length && failures.length === 0) {
      const index = next++;
      try {
        signal?.throwIfAborted();
        results[index] = await run(items[index]!);
      } catch (error) {
        failures.push(error);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(IMPORT_STREAM_CONCURRENCY, items.length) }, worker));
  if (failures.length > 0) {
    throw failures[0];
  }
  return results;
}
