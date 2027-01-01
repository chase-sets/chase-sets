import { createActorEventStoreContext } from "@chase-sets/platform-runtime/auth";
import type { ResolvedActor } from "@chase-sets/auth-context";
import type { McpToolHandler } from "@chase-sets/platform-runtime/mcp";
import { commandSnapshotResponse } from "../../../support/authoring-support/api-command-response";
import { createReferenceRecord } from "./route";
import { parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import { z } from "zod";
import type { ReferenceDataServices } from "./runtime";

export type ReferenceDataMcpHandlers = Readonly<{ toolHandlers: Readonly<Record<string, McpToolHandler>> }>;
const listQuery = z.strictObject({
  search: z.string().optional(),
  status: z.string().optional(),
  typeKey: z.string().optional(),
  relationshipType: z.string().optional(),
  relatedReferenceId: z.string().optional(),
  attributeKey: z.string().optional(),
  attributeValue: z.string().optional(),
  limit: z.int().optional(),
  offset: z.int().optional(),
});
function operator(actor: ResolvedActor | null): ResolvedActor {
  if (!actor || actor.roleKey !== "platform-admin" || !actor.permissions.includes("catalog.manage")) {
    throw new Error("Missing required operator permission: catalog.manage.");
  }
  return actor;
}
function required(args: Readonly<Record<string, unknown>>, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw new Error(`${key} is required.`);
  return value.trim();
}
export function createReferenceDataMcpHandlers(services: ReferenceDataServices): ReferenceDataMcpHandlers {
  const create: McpToolHandler = async ({ actor, arguments: args }) => {
    const scoped = operator(actor);
    const result = await createReferenceRecord(
      { ...services, referenceRecordCommandHandler: services.operatorReferenceRecordCommandHandler },
      args,
      createActorEventStoreContext(scoped),
    );
    return commandSnapshotResponse(result.referenceRecordId, result.result);
  };
  const publish: McpToolHandler = async ({ actor, arguments: args }) => {
    const scoped = operator(actor);
    const referenceRecordId = parseTypedIdBoundary(required(args, "referenceRecordId"), "ref", "referenceRecordId");
    const result = await services.referenceRecordCommandHandler({
      streamId: `catalog.reference-record-${referenceRecordId}`,
      command: { type: "PublishReferenceRecord" },
      context: createActorEventStoreContext(scoped),
    });
    return commandSnapshotResponse(referenceRecordId, result);
  };
  const list: McpToolHandler = async ({ actor, arguments: args }) => {
    if (actor?.roleKey !== "platform-admin" || !actor.permissions.includes("catalog.view")) {
      throw new Error("Missing required operator permission: catalog.view.");
    }
    const input = listQuery.parse(args);
    const result = await services.listReferenceRecords({
      ...input,
      limit: input.limit || undefined,
      offset: input.offset || undefined,
    });
    return { ...result, count: result.items.length };
  };
  return {
    toolHandlers: {
      "catalog.create-reference-record": create,
      "catalog.publish-reference-record": publish,
      "catalog.list-reference-records": list,
    },
  };
}
