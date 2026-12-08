import { randomUUID } from "node:crypto";
import { expect } from "vitest";
import type { PgPoolClient, PgTransactionalPool } from "@chase-sets/event-core-postgres";
import { listActivePolicyDocuments } from "@chase-sets/platform-policy/queries";
import { queryVocabularyPolicy } from "../domain/query-vocabulary-policy";
import { discoverySuggestionVocabularyReaderViewSql } from "./suggestion-vocabulary-reader-view";

export async function assertVocabularyReaderBoundary(setup: PgTransactionalPool, database: string) {
  const role = `suggest_vocabulary_${randomUUID().replaceAll("-", "")}`;
  const client: PgPoolClient = await setup.connect();
  try {
    await client.query("BEGIN");
    // The caller has already checked the generated loopback database and its owner.
    await client.query(`SET LOCAL ROLE ${database}`);
    await client.query(discoverySuggestionVocabularyReaderViewSql);
    const policyKey = queryVocabularyPolicy.policyKey;
    await client.query(
      `INSERT INTO public.platform_policy_documents
        (document_id, policy_key, context_name, schema_summary, status, value,
         effective_from, effective_until, created_at, updated_at)
       VALUES
        ('v1', $1, 'discovery', 'test', 'active', $2,
         '2026-01-01T00:00:00Z', '2026-06-01T00:00:00Z', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('v2', $1, 'discovery', 'test', 'active', $3,
         '2026-06-01T00:00:00Z', NULL, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'),
        ('v2-older', $1, 'discovery', 'test', 'active', $2,
         '2026-06-01T00:00:00Z', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('v2-same-update', $1, 'discovery', 'test', 'active', $3,
         '2026-06-01T00:00:00Z', NULL, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z'),
        ('draft', $1, 'discovery', 'test', 'draft', $2,
         '2026-07-01T00:00:00Z', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('unrelated', 'discovery.unrelated', 'discovery', 'test', 'active', $3,
         '2026-08-01T00:00:00Z', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`,
      [policyKey, { expansions: { zard: "charizard" } }, { expansions: { zard: "shiny charizard" } }],
    );
    const expected = (await listActivePolicyDocuments(client, policyKey)).map(
      ({ document_id, value, effective_from, effective_until }) => ({
        document_id,
        value,
        effective_from,
        effective_until,
      }),
    );
    expect(expected.map(({ document_id }) => document_id)).toEqual(["v2-same-update", "v2", "v2-older", "v1"]);

    await client.query("RESET ROLE");
    await client.query(`CREATE ROLE ${role} NOLOGIN`);
    await client.query(`GRANT USAGE ON SCHEMA public TO ${role}`);
    await client.query(`GRANT SELECT ON public.discovery_suggestion_vocabulary_candidates TO ${role}`);
    await client.query(`SET LOCAL ROLE ${role}`);
    expect((await client.query("SELECT current_user AS reader")).rows).toEqual([{ reader: role }]);
    const { rows } = await client.query<{
      document_id: string;
      value: unknown;
      effective_from: Date | string;
      effective_until: Date | string | null;
    }>(
      `SELECT document_id, value, effective_from, effective_until
       FROM public.discovery_suggestion_vocabulary_candidates
       ORDER BY effective_from DESC, updated_at DESC, document_id DESC`,
    );
    expect(
      rows.map((row) => ({
        ...row,
        effective_from: new Date(row.effective_from).toISOString(),
        effective_until: row.effective_until === null ? null : new Date(row.effective_until).toISOString(),
      })),
    ).toEqual(expected);
    for (const denied of [
      "SELECT value FROM public.platform_policy_documents LIMIT 0",
      "SELECT value FROM public.platform_policy_document_history LIMIT 0",
      "UPDATE public.discovery_suggestion_vocabulary_candidates SET value = '{}'::jsonb WHERE false",
    ]) {
      await client.query("SAVEPOINT vocabulary_privilege_probe");
      await expect(client.query(denied)).rejects.toMatchObject({ code: "42501" });
      await client.query("ROLLBACK TO SAVEPOINT vocabulary_privilege_probe");
      await client.query("RELEASE SAVEPOINT vocabulary_privilege_probe");
    }
  } finally {
    try {
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  }
}
