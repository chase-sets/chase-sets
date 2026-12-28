/** Runs one piece of image work when the process has room for it. */
type ImageWork = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * The memory one API process has for decoding and encoding pictures, shared by the contexts that do it. A listing
 * photo takes all of it; a support or return evidence redraw takes half, so two of those still run at once.
 * First come, first served: a listing photo waiting for both halves is not passed by later redraws.
 */
export function createImageWorkBudget(): Readonly<{ listingPhoto: ImageWork; evidenceRedraw: ImageWork }> {
  let free = 2;
  const waiting: { size: number; start: () => void }[] = [];
  const startNext = () => {
    while (waiting[0] && waiting[0].size <= free) {
      const next = waiting.shift()!;
      free -= next.size;
      next.start();
    }
  };
  const take =
    (size: number): ImageWork =>
    async (work) => {
      await new Promise<void>((start) => {
        waiting.push({ size, start });
        startNext();
      });
      try {
        return await work();
      } finally {
        free += size;
        startNext();
      }
    };
  return { listingPhoto: take(2), evidenceRedraw: take(1) };
}
