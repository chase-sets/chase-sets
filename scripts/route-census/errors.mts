type RouteCensusErrorCode = "E_PROVENANCE" | "E_ROUTE_PATTERN" | "E_ROUTE_SHAPE";

export class RouteCensusError extends Error {
  readonly code: RouteCensusErrorCode;

  constructor(code: RouteCensusErrorCode, message: string) {
    super(message);
    this.name = "RouteCensusError";
    this.code = code;
  }
}

export function fail(code: RouteCensusErrorCode, message: string): never {
  throw new RouteCensusError(code, message);
}
