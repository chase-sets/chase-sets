import { withPgTransaction, type PgQueryable, type PgTransactionalPool } from "@chase-sets/event-core-postgres";

const EVIDENCE_WINDOW_ID_PATTERN = /^[0-9a-f]{32}$/;

export type EvidenceWindowCurrent = Readonly<{
  windowId: string;
  expiresAt: string;
  version: number;
}>;

export type EvidenceWindowById = Readonly<{
  windowId: string;
  openedAt: string;
  expiresAt: string;
  state: "open" | "closed";
  observedMode: "test";
}>;

/** Private by-id lookup; expiry does not erase the opened-at recovery fact. */
export function createPostgresEvidenceWindowById(db: PgQueryable) {
  return async (windowId: string): Promise<EvidenceWindowById | null> => {
    if (!EVIDENCE_WINDOW_ID_PATTERN.test(windowId)) return null;
    const result = await db.query<{
      window_id: string;
      opened_at: Date | string;
      expires_at: Date | string;
      state: "open" | "closed";
      observed_mode: "test";
    }>(
      `SELECT window_id, opened_at, expires_at, state, observed_mode
       FROM evidence_window WHERE window_id = $1`,
      [windowId],
    );
    const row = result.rows[0];
    return row
      ? {
          windowId: row.window_id,
          openedAt: formatInstant(row.opened_at),
          expiresAt: formatInstant(row.expires_at),
          state: row.state,
          observedMode: row.observed_mode,
        }
      : null;
  };
}

export type EvidenceWindowCorrelation = Readonly<{
  currentOpenWindow: () => Promise<Readonly<{ windowId: string; expiresAt: string }> | null>;
}>;

export type EvidenceWindowRegistration = Readonly<{
  open: (input: Readonly<{ windowId: string; retentionSeconds: number }>) => Promise<
    Readonly<{
      windowId: string;
      state: "open";
      openedAt: string;
      expiresAt: string;
      version: number;
    }>
  >;
  current: () => Promise<EvidenceWindowCurrent | null>;
  close: (input: Readonly<{ windowId: string; expectedVersion: number }>) => Promise<
    Readonly<{
      windowId: string;
      state: "closed";
      closedAt: string;
      version: number;
    }>
  >;
}>;

export type EvidenceWindowRegistrationErrorCode =
  | "evidence-window-already-open"
  | "evidence-window-unknown"
  | "evidence-window-stale-write-rejected"
  | "evidence-window-storage-failed";

export class EvidenceWindowRegistrationError extends Error {
  readonly code: EvidenceWindowRegistrationErrorCode;

  constructor(code: EvidenceWindowRegistrationErrorCode) {
    super(code);
    this.name = "EvidenceWindowRegistrationError";
    this.code = code;
  }
}

type EvidenceWindowOpenRow = Readonly<{
  window_id: string;
  opened_at: Date | string;
  expires_at: Date | string;
  version: string | number;
}>;

type EvidenceWindowClosedRow = Readonly<{
  window_id: string;
  closed_at: Date | string;
  version: string | number;
}>;

type EvidenceWindowCurrentRow = Readonly<{
  window_id: string;
  expires_at: Date | string;
  version: string | number;
}>;

type EvidenceWindowStateRow = Readonly<{
  window_id: string;
  state: "open" | "closed";
  closed_at: Date | string | null;
  version: string | number;
}>;

export function createPostgresEvidenceWindowRegistration(db: PgTransactionalPool): EvidenceWindowRegistration {
  return {
    open: async (input) => {
      try {
        return await withPgTransaction(db, async (transaction) => {
          await transaction.query(
            `UPDATE evidence_window
             SET state = 'closed',
                 closed_at = expires_at,
                 version = version + 1
             WHERE state = 'open'
               AND expires_at <= statement_timestamp()`,
          );

          const result = await transaction.query<EvidenceWindowOpenRow>(
            `WITH authority AS (
               SELECT statement_timestamp() AS opened_at
             )
             INSERT INTO evidence_window (
               window_id,
               state,
               opened_at,
               expires_at,
               retention_seconds,
               closed_at,
               observed_mode,
               version
             )
             SELECT
               $1,
               'open',
               authority.opened_at,
               authority.opened_at + ($2::integer * interval '1 second'),
               $2,
               NULL,
               'test',
               1
             FROM authority
             RETURNING window_id, opened_at, expires_at, version`,
            [input.windowId, input.retentionSeconds],
          );
          const row = requireRow(result.rows[0]);
          return {
            windowId: row.window_id,
            state: "open" as const,
            openedAt: formatInstant(row.opened_at),
            expiresAt: formatInstant(row.expires_at),
            version: Number(row.version),
          };
        });
      } catch (error) {
        throw sanitizeStorageError(error);
      }
    },
    current: async () => {
      try {
        const result = await db.query<EvidenceWindowCurrentRow>(
          `SELECT window_id, expires_at, version
           FROM evidence_window
           WHERE state = 'open'
             AND expires_at > statement_timestamp()
           LIMIT 1`,
        );
        const row = result.rows[0];
        return row
          ? {
              windowId: row.window_id,
              expiresAt: formatInstant(row.expires_at),
              version: Number(row.version),
            }
          : null;
      } catch (error) {
        throw sanitizeStorageError(error);
      }
    },
    close: async (input) => {
      try {
        const result = await db.query<EvidenceWindowClosedRow>(
          `UPDATE evidence_window
           SET state = 'closed',
               closed_at = LEAST(expires_at, statement_timestamp()),
               version = version + 1
           WHERE window_id = $1
             AND state = 'open'
             AND version = $2
           RETURNING window_id, closed_at, version`,
          [input.windowId, input.expectedVersion],
        );
        const closed = result.rows[0];
        if (closed) {
          return mapClosedRow(closed);
        }

        const reread = await db.query<EvidenceWindowStateRow>(
          `SELECT window_id, state, closed_at, version
           FROM evidence_window
           WHERE window_id = $1`,
          [input.windowId],
        );
        const row = reread.rows[0];
        if (!row) {
          throw new EvidenceWindowRegistrationError("evidence-window-unknown");
        }
        if (row.state === "closed" && row.closed_at) {
          return mapClosedRow({ window_id: row.window_id, closed_at: row.closed_at, version: row.version });
        }
        throw new EvidenceWindowRegistrationError("evidence-window-stale-write-rejected");
      } catch (error) {
        throw sanitizeStorageError(error);
      }
    },
  };
}

export function createEvidenceWindowCorrelation(
  registration: Pick<EvidenceWindowRegistration, "current">,
): EvidenceWindowCorrelation {
  return {
    currentOpenWindow: async () => {
      const current = await registration.current();
      return current ? { windowId: current.windowId, expiresAt: current.expiresAt } : null;
    },
  };
}

export function createNullEvidenceWindowCorrelation(): EvidenceWindowCorrelation {
  return { currentOpenWindow: async () => null };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeStorageError(error: unknown): EvidenceWindowRegistrationError {
  if (error instanceof EvidenceWindowRegistrationError) return error;
  if (isUniqueViolation(error)) return new EvidenceWindowRegistrationError("evidence-window-already-open");
  return new EvidenceWindowRegistrationError("evidence-window-storage-failed");
}

function isUniqueViolation(error: unknown) {
  return isRecord(error) && error.code === "23505" && error.constraint === "evidence_window_single_open_idx";
}

function requireRow<Row>(row: Row | undefined): Row {
  if (!row) throw new EvidenceWindowRegistrationError("evidence-window-storage-failed");
  return row;
}

function mapClosedRow(row: EvidenceWindowClosedRow) {
  return {
    windowId: row.window_id,
    state: "closed" as const,
    closedAt: formatInstant(row.closed_at),
    version: Number(row.version),
  };
}

function formatInstant(value: Date | string) {
  return new Date(value).toISOString();
}
