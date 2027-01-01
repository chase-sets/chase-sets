import { z } from "zod";

// Every receipt value is one of these bounded shapes. There is no free text:
// ids are bounded tokens and instants must carry a timezone.
export const receiptFields = {
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  instant: z.iso.datetime({ offset: true }),
  count: z.number().int().min(0).max(2_147_483_647),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  sha: z.string().regex(/^[a-f0-9]{40}$/),
};
