export type BootstrapDbExecutionUnitName = `test:db:${number}`;

export interface BootstrapDbEnrollmentCase {
  readonly name: string;
  /** Digest of the case's parsed arguments after its name; see the guard module. */
  readonly identity: string;
}

export interface BootstrapDbEnrollmentPartition {
  readonly executionUnit: BootstrapDbExecutionUnitName;
  readonly databaseSuffix: string;
  readonly cases: readonly BootstrapDbEnrollmentCase[];
}

export interface BootstrapDbEnrollmentResult {
  readonly caseCount: number;
  readonly expectedCaseCount: number;
  readonly fileCount: number;
  readonly inspectedFiles: readonly string[];
  readonly partitionUnitCount: number;
  readonly caseIdentities: Readonly<Record<string, string | null>>;
  readonly violations: readonly string[];
}

export const bootstrapDbEnrollmentManifest: Readonly<Record<string, BootstrapDbEnrollmentPartition>>;

export interface PlatformApiNonBootstrapDbCensus {
  readonly entries: Readonly<Record<string, BootstrapDbExecutionUnitName>>;
}

export const platformApiNonBootstrapDbCensus: PlatformApiNonBootstrapDbCensus;
export const platformApiProductDbProofCensus: PlatformApiNonBootstrapDbCensus;

export function derivePlatformApiDbTestCensus(options?: Readonly<{ platformApiRoot?: string }>): Readonly<{
  entries: readonly string[];
  bootstrapEntries: readonly string[];
  dbEntries: readonly string[];
  suffixEntries: readonly string[];
  violations: readonly string[];
}>;

export function checkBootstrapDbEnrollment(
  options?: Readonly<{
    platformApiRoot?: string;
    manifest?: Readonly<Record<string, BootstrapDbEnrollmentPartition>>;
    nonBootstrapCensus?: PlatformApiNonBootstrapDbCensus;
  }>,
): BootstrapDbEnrollmentResult;

export function deriveBootstrapDbCaseIdentities(
  fileName: string,
  source: string,
): readonly Readonly<{ name: string; identity: string }>[];

export function formatBootstrapDbEnrollmentResult(result: BootstrapDbEnrollmentResult): string;
