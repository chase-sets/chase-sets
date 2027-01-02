import { Hono } from "hono";
import type { EventStoreContext } from "@chase-sets/event-core/storage";
import { apiErrorResponse, notFoundResponse } from "@chase-sets/http/responses";
import { parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import type { ReferenceRecordId } from "../../../ids";
import type { CatalogAuthoringEnv } from "../../../support/authoring-support/api";
import { CatalogDomainError } from "../../../support/runtime-support/common";
import { REFERENCE_ARTWORK_KINDS, type ReferenceArtworkKind } from "../domain/domain";
import { t } from "../../reference-data/ui/localization/translator";
import { ReferenceArtworkSourceUnavailableError } from "./artwork-picture";
import type { ReferenceArtworkServices, ReferenceArtworkSources } from "./runtime";

function parseReferenceArtworkSources(body: unknown): ReferenceArtworkSources {
  const given = typeof body === "object" && body !== null ? (body as Readonly<Record<string, unknown>>) : {};
  const sources: Partial<Record<ReferenceArtworkKind, string | null>> = {};
  for (const kind of REFERENCE_ARTWORK_KINDS) {
    const source = given[kind];
    if (source === undefined) continue;
    if (source !== null && typeof source !== "string") {
      throw new CatalogDomainError(`The ${kind} must be an address, or null to remove it.`);
    }
    sources[kind] = source;
  }
  if (Object.keys(sources).length === 0) {
    throw new CatalogDomainError("Name the address of a logo, of a symbol, or of both.");
  }
  return sources;
}

/** Sets the pictures of one Reference Record, for operators and agents alike. Null when there is no such record. */
export async function setReferenceArtwork(
  services: ReferenceArtworkServices,
  input: Readonly<{ referenceRecordId: unknown; sources: unknown; context: EventStoreContext }>,
) {
  const referenceRecordId = parseTypedIdBoundary(
    input.referenceRecordId,
    "ref",
    "referenceRecordId",
  ) as ReferenceRecordId;
  const result = await services.setReferenceArtwork({
    referenceRecordId,
    sources: parseReferenceArtworkSources(input.sources),
    context: input.context,
  });
  return result && { id: referenceRecordId, version: result.version, snapshot: result.state };
}

export function referenceArtworkRoutes(services: ReferenceArtworkServices) {
  const app = new Hono<CatalogAuthoringEnv>();

  app.put("/reference-records/:id/artwork", async (c) => {
    try {
      const set = await setReferenceArtwork(services, {
        referenceRecordId: c.req.param("id"),
        sources: await c.req.json().catch(() => null),
        context: c.get("context"),
      });
      return set
        ? c.json(set)
        : c.json(notFoundResponse(t("catalog.features.referenceData.api.route.reference.record.not.found")), 404);
    } catch (error) {
      if (!(error instanceof ReferenceArtworkSourceUnavailableError)) throw error;
      return c.json(apiErrorResponse("provider_failed", error.message), 502);
    }
  });

  return app;
}
