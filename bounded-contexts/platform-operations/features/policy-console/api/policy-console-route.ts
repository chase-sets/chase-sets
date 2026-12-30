import { t } from "@chase-sets/localization";
import { Hono } from "hono";
import { buildCreatePolicyDocumentCommand } from "@chase-sets/platform-policy/commands";
import {
  decidePolicyDocument,
  initialPolicyDocumentState,
  PlatformPolicyDomainError,
} from "@chase-sets/platform-policy/domain";
import {
  findOverlappingActivePolicyDocument,
  getPolicyDocument,
  listActivePolicyDocuments,
  listPolicyRegistry,
} from "@chase-sets/platform-policy/queries";
import { pickEffectiveCandidate } from "@chase-sets/platform-policy/resolver";
import type { JsonValue } from "@chase-sets/primitives/json";
import type { PlatformOperationsApiEnv } from "../../../api";
import type {
  CreatePolicyConsoleRevisionRequest,
  PolicyConsoleEntry,
  PolicyConsoleOverview,
  PolicyConsoleRegistryItem,
  PolicyConsoleUpcomingRevision,
} from "./contracts";

/**
 * The registry-driven admin surface for the platform policy console: lists every policy
 * registered with it, grouped by owning context, with history
 * and scheduled-revision support. See `contracts.ts` for the read/write
 * seam this route is built on.
 *
 * Gated by the new `platform-policy.view` / `platform-policy.manage`
 * permission pair rather than each owning context's own narrower
 * permission (`payouts.manage`, `security.manage`, ...): this console is a
 * deliberately more privileged, unified surface, so `manage` is restricted
 * to `platform-admin` alone (see the role grants in `ROLE_PERMISSIONS`,
 * `contracts/auth-context/index.ts`). Every
 * revision still stamps the acting user through the shared machinery
 * (`actorUserId` on the command), so it appears in that policy's own
 * detail history regardless of which surface wrote it.
 */

export const COMMERCIAL_TERMS_SCHEDULES_HREF = "/commerce/terms";

function requireAccess(
  c: { get(key: "actor"): PlatformOperationsApiEnv["Variables"]["actor"] },
  permission: "platform-policy.view" | "platform-policy.manage",
) {
  const actor = c.get("actor");
  if (!actor) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authentication_required",
            message: t("platformOperations.features.policyConsole.api.route.authentication.required"),
          },
        }),
        { status: 401, headers: { "Content-Type": "application/json" } },
      ),
    };
  }

  if (!actor.permissions.includes(permission)) {
    return {
      actor: null,
      response: new Response(
        JSON.stringify({
          error: {
            code: "authorization_forbidden",
            message: t("platformOperations.features.policyConsole.api.route.forbidden"),
          },
        }),
        { status: 403, headers: { "Content-Type": "application/json" } },
      ),
    };
  }

  return { actor, response: null };
}

function errorMessage(error: unknown) {
  return error instanceof Error
    ? error.message
    : t("platformOperations.features.policyConsole.api.route.request.failed");
}

function findEntry(entries: readonly PolicyConsoleEntry[], policyKey: string) {
  return entries.find((entry) => entry.policyKey === policyKey) ?? null;
}

function requestBody(body: Record<string, unknown>): CreatePolicyConsoleRevisionRequest {
  return {
    value: (body.value ?? null) as CreatePolicyConsoleRevisionRequest["value"],
    status: body.status === "inactive" ? "inactive" : "active",
    effectiveFrom: typeof body.effectiveFrom === "string" ? body.effectiveFrom : new Date().toISOString(),
    effectiveUntil:
      typeof body.effectiveUntil === "string" && body.effectiveUntil.trim().length > 0 ? body.effectiveUntil : null,
  };
}

export function createPolicyConsoleRoutes(entries: readonly PolicyConsoleEntry[]) {
  const app = new Hono<PlatformOperationsApiEnv>();

  app.get("/", async (c) => {
    const access = requireAccess(c, "platform-policy.view");
    if (access.response) {
      return access.response;
    }

    const dbByContext = new Map(entries.map((entry) => [entry.contextName, entry.db]));

    // A stored row's own schema summary is the text its document was written
    // under, so the declared definition's current summary is shown instead.
    const rowsByContext = await Promise.all(Array.from(dbByContext.values()).map((db) => listPolicyRegistry(db)));
    const items: PolicyConsoleRegistryItem[] = rowsByContext.flat().flatMap((row) => {
      const entry = findEntry(entries, row.policy_key);
      if (!entry) {
        return [];
      }
      return [
        {
          policyKey: row.policy_key,
          contextName: row.context_name,
          schemaSummary: entry.definition.schemaSummary,
          status: row.status,
          value: row.value as PolicyConsoleRegistryItem["value"],
          effectiveFrom: row.effective_from,
          effectiveUntil: row.effective_until,
          updatedAt: row.updated_at,
        },
      ];
    });

    // Policies registered but never revised have no document row yet -- the
    // registry read model is derived from documents, not a separate
    // catalog. Surface them with their compiled defaults so the console
    // still lists every registered policy.
    const seenKeys = new Set(items.map((item) => item.policyKey));
    for (const entry of entries) {
      if (seenKeys.has(entry.policyKey)) {
        continue;
      }
      items.push({
        policyKey: entry.policyKey,
        contextName: entry.contextName,
        schemaSummary: entry.definition.schemaSummary,
        status: "fallback",
        value: entry.definition.defaultValue,
        effectiveFrom: "",
        effectiveUntil: null,
        updatedAt: "",
      });
    }

    return c.json({
      items,
      commercialTermsSchedulesHref: COMMERCIAL_TERMS_SCHEDULES_HREF,
    });
  });

  app.get("/:policyKey", async (c) => {
    const access = requireAccess(c, "platform-policy.view");
    if (access.response) {
      return access.response;
    }

    const entry = findEntry(entries, c.req.param("policyKey"));
    if (!entry) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("platformOperations.features.policyConsole.api.route.policy.not.found"),
          },
        },
        404,
      );
    }

    const overview = await loadOverview(entry);
    return c.json(overview);
  });

  app.get("/:policyKey/documents/:documentId", async (c) => {
    const access = requireAccess(c, "platform-policy.view");
    if (access.response) {
      return access.response;
    }

    const entry = findEntry(entries, c.req.param("policyKey"));
    if (!entry) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("platformOperations.features.policyConsole.api.route.policy.not.found"),
          },
        },
        404,
      );
    }

    const document = await getPolicyDocument(entry.db, c.req.param("documentId"));
    if (!document || document.policy_key !== entry.policyKey) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("platformOperations.features.policyConsole.api.route.document.not.found"),
          },
        },
        404,
      );
    }

    return c.json(document);
  });

  app.post("/:policyKey/revisions", async (c) => {
    const access = requireAccess(c, "platform-policy.manage");
    if (access.response) {
      return access.response;
    }
    const context = c.get("context");
    if (!context) {
      return c.json(
        {
          error: {
            code: "authentication_required",
            message: t("platformOperations.features.policyConsole.api.route.authentication.context.missing"),
          },
        },
        401,
      );
    }

    const entry = findEntry(entries, c.req.param("policyKey"));
    if (!entry) {
      return c.json(
        {
          error: {
            code: "not_found",
            message: t("platformOperations.features.policyConsole.api.route.policy.not.found"),
          },
        },
        404,
      );
    }

    const body = requestBody(await c.req.json());

    try {
      const result = await createScheduledOrImmediateRevision(entry, body, access.actor.userId, context);
      return c.json(result, 201);
    } catch (error) {
      return c.json({ error: { code: "validation_failed", message: errorMessage(error) } }, 400);
    }
  });

  return app;
}

async function loadOverview(entry: PolicyConsoleEntry): Promise<PolicyConsoleOverview> {
  const active = await listActivePolicyDocuments(entry.db, entry.policyKey);
  const nowIso = new Date().toISOString();

  const current = active.find(
    (document) =>
      document.effective_from <= nowIso && (document.effective_until === null || nowIso < document.effective_until),
  );
  const upcoming: PolicyConsoleUpcomingRevision[] = active
    .filter((document) => document.effective_from > nowIso)
    .map((document) => ({
      documentId: document.document_id,
      status: document.status,
      value: document.value as PolicyConsoleUpcomingRevision["value"],
      effectiveFrom: document.effective_from,
      effectiveUntil: document.effective_until,
    }));

  return {
    policyKey: entry.policyKey,
    contextName: entry.contextName,
    schemaSummary: entry.definition.schemaSummary,
    current: current
      ? {
          source: "policy",
          documentId: current.document_id,
          status: current.status,
          value: current.value as PolicyConsoleOverview["current"]["value"],
          effectiveFrom: current.effective_from,
          effectiveUntil: current.effective_until,
        }
      : {
          source: "fallback",
          documentId: null,
          status: null,
          value: entry.definition.defaultValue,
          effectiveFrom: null,
          effectiveUntil: null,
        },
    upcoming,
  };
}

/**
 * Orchestrates the "effective now or future timestamp" scheduling AC. The
 * shared machinery revises a document in place (same document id, same
 * row) -- scheduling a revision for later without leaving a gap where the
 * resolver would fall back to the compiled default therefore takes two
 * steps when a document is currently active and the request is future
 * dated: close the current document's window at the new effective-from
 * instant, then create a new document for the scheduled value. Both steps
 * reuse the owning context's own `PolicyRuntime`, so both go through its
 * bounds validation (`definition.decodeValue`) and its overlap check
 * (`assertNoActiveOverlap`) unchanged.
 *
 * The two steps are separate appends, so the scheduled document is checked
 * before the current window is closed: a refused revision must leave the
 * policy in effect as it was. If the create still fails after the close (a
 * concurrent write), the current window is restored before the error is
 * returned.
 */
/**
 * Runs the scheduled document's create decision (bounds, window, status) and
 * its active-overlap check without writing. The current document is excluded
 * from the overlap check because its window is about to end where the
 * scheduled one starts.
 */
async function assertScheduledRevisionAccepted(
  entry: PolicyConsoleEntry,
  scheduled: Readonly<{
    value: CreatePolicyConsoleRevisionRequest["value"];
    status: CreatePolicyConsoleRevisionRequest["status"];
    effectiveFrom: string;
    effectiveUntil: string | null;
    actorUserId: string;
  }>,
  currentDocumentId: string,
) {
  decidePolicyDocument(
    initialPolicyDocumentState,
    buildCreatePolicyDocumentCommand(entry.definition, { ...scheduled, documentId: "pol_scheduled_check" }),
  );
  if (scheduled.status !== "active") return;
  const overlap = await findOverlappingActivePolicyDocument(entry.db, {
    policyKey: entry.definition.policyKey,
    effectiveFrom: scheduled.effectiveFrom,
    effectiveUntil: scheduled.effectiveUntil,
    excludeDocumentId: currentDocumentId,
  });
  if (overlap) {
    throw new PlatformPolicyDomainError(
      `Active policy document ${overlap.document_id} already covers policy '${entry.definition.policyKey}' for that effective window.`,
    );
  }
}

/** The document in effect when its policy cannot read the value, so an operator can still store a right one over it. */
async function findUnreadableDocumentInEffect(entry: PolicyConsoleEntry): Promise<string | null> {
  const active = await listActivePolicyDocuments(entry.db, entry.policyKey);
  const inEffect = pickEffectiveCandidate(
    active.map((document) => ({
      documentId: document.document_id,
      value: document.value,
      effectiveFrom: document.effective_from,
      effectiveUntil: document.effective_until,
    })),
    new Date().toISOString(),
  );
  if (!inEffect) return null;
  try {
    entry.definition.decodeValue(inEffect.value as JsonValue);
    return null;
  } catch {
    return inEffect.documentId;
  }
}

async function createScheduledOrImmediateRevision(
  entry: PolicyConsoleEntry,
  body: CreatePolicyConsoleRevisionRequest,
  actorUserId: string,
  context: NonNullable<PlatformOperationsApiEnv["Variables"]["context"]>,
) {
  const isFutureDated = Date.parse(body.effectiveFrom) > Date.now();
  let resolved: Awaited<ReturnType<typeof entry.write.resolvePolicy>>;
  try {
    resolved = await entry.write.resolvePolicy(entry.definition);
  } catch (error) {
    const documentId = await findUnreadableDocumentInEffect(entry);
    if (!documentId) throw error;
    if (isFutureDated) {
      throw new PlatformPolicyDomainError(
        "The value in effect cannot be read. Replace it now before you schedule a later one.",
      );
    }
    const revised = await entry.write.revisePolicyDocument(
      entry.definition,
      documentId,
      { ...body, actorUserId },
      context,
    );
    return { id: revised.documentId, version: revised.version, scheduled: false };
  }

  if (isFutureDated && resolved.source === "policy" && resolved.documentId && resolved.effectiveFrom) {
    const scheduled = {
      value: body.value,
      status: body.status,
      effectiveFrom: body.effectiveFrom,
      effectiveUntil: body.effectiveUntil,
      actorUserId,
    };
    await assertScheduledRevisionAccepted(entry, scheduled, resolved.documentId);
    const currentWindow = (effectiveUntil: string | null) => ({
      value: resolved.value,
      status: "active" as const,
      effectiveFrom: resolved.effectiveFrom as string,
      effectiveUntil,
      actorUserId,
    });
    await entry.write.revisePolicyDocument(
      entry.definition,
      resolved.documentId,
      currentWindow(body.effectiveFrom),
      context,
    );
    let created: Awaited<ReturnType<typeof entry.write.createPolicyDocument>>;
    try {
      created = await entry.write.createPolicyDocument(entry.definition, scheduled, context);
    } catch (error) {
      await entry.write.revisePolicyDocument(
        entry.definition,
        resolved.documentId,
        currentWindow(resolved.effectiveUntil),
        context,
      );
      throw error;
    }
    return { id: created.documentId, version: created.version, scheduled: true };
  }

  if (resolved.source === "policy" && resolved.documentId) {
    const revised = await entry.write.revisePolicyDocument(
      entry.definition,
      resolved.documentId,
      {
        value: body.value,
        status: body.status,
        effectiveFrom: body.effectiveFrom,
        effectiveUntil: body.effectiveUntil,
        actorUserId,
      },
      context,
    );
    return { id: revised.documentId, version: revised.version, scheduled: false };
  }

  const created = await entry.write.createPolicyDocument(
    entry.definition,
    {
      value: body.value,
      status: body.status,
      effectiveFrom: body.effectiveFrom,
      effectiveUntil: body.effectiveUntil,
      actorUserId,
    },
    context,
  );
  return { id: created.documentId, version: created.version, scheduled: isFutureDated };
}
