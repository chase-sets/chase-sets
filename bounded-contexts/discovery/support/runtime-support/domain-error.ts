/** A request Discovery refuses. Its message is for the person who sent it, and the host answers 400 with it. */
export class DiscoveryDomainError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "DiscoveryDomainError";
  }
}

export function assertDiscovery(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new DiscoveryDomainError(message);
  }
}
