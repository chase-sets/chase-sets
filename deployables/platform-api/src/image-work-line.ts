/** Runs one piece of image work when it is its turn. */
export type ImageWork = <T>(work: () => Promise<T>) => Promise<T>;

/**
 * One line for every picture an API process decodes or encodes, whichever context asks: first come, first served,
 * one at a time. A single large photo takes most of the memory a process has beside its own.
 */
export function createImageWorkLine(): ImageWork {
  let last: Promise<unknown> = Promise.resolve();
  return (work) => {
    const turn = last.then(work);
    last = turn.catch(() => undefined);
    return turn;
  };
}
