/** Internal, per-composition selection. No browser headers, cookies, or URL origin cross this port. */
export type SourceObservationBulkJobReader = (
  read: Readonly<{
    method: "GET" | "HEAD";
    target: string;
    owner: Readonly<{
      tenantId: string;
      audit: Readonly<{ forAccountId: string; performedByUserId: string }>;
    }>;
  }>,
) => Promise<Readonly<{ status: 200 | 202 | 400 | 404 | 500; body: Readonly<Record<string, unknown>> | null }>>;
