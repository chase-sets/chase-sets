/**
 * Why a runner's signal aborted when its worker was asked to stop, for example by a deploy or scale-down. Any other
 * abort, such as a lost lease, has another reason. It keeps the name of an ordinary abort.
 */
export class WorkerStoppedError extends DOMException {
  constructor() {
    super("The worker is stopping.", "AbortError");
  }
}

export function stoppedByWorker(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true && signal.reason instanceof WorkerStoppedError;
}
