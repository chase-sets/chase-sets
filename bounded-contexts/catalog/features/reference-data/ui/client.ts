import type { HonoClientResource } from "@chase-sets/http/hono-client";
import type { CommandResponse, ListResponse } from "@chase-sets/http/responses";
import type { CatalogAuthoringClientTransport } from "../../../support/shell-support/api/authoring-client-transport";
import type {
  BulkLifecyclePreview,
  BulkLifecycleResult,
  BulkSelection,
} from "../../../support/runtime-support/bulk-lifecycle";
import type { BulkLifecycleProgressOptions } from "../../../support/shell-support/ui/bulk-lifecycle-actions";
import type { ReviseReferenceRecordCommand, ReviseReferenceTypeCommand } from "../domain/domain";
import type { ReferenceRecord, ReferenceRelationship, ReferenceType } from "./contracts";

type ReferenceTypeBody = Pick<ReviseReferenceTypeCommand, "key" | "attributeKeys"> &
  Readonly<{
    name: ReviseReferenceTypeCommand["name"] | string;
    description?: ReviseReferenceTypeCommand["description"] | string;
  }>;

type ReferenceRecordBody = Pick<ReviseReferenceRecordCommand, "typeKey" | "key"> &
  Readonly<{
    name: ReviseReferenceRecordCommand["name"] | string;
    description?: ReviseReferenceRecordCommand["description"] | string;
    attributes?: ReferenceRecord["attributes"];
    relationships?: readonly Pick<ReferenceRelationship, "relationshipType" | "referenceId">[];
  }>;

export function createReferenceDataClient({
  referenceTypes,
  referenceRecords,
  headers,
  queryFromString,
  parseJsonResponse,
  waitForBulkJobResult,
}: CatalogAuthoringClientTransport & { referenceTypes: HonoClientResource; referenceRecords: HonoClientResource }) {
  return {
    async listReferenceTypes<T = ListResponse<ReferenceType>>(query: string): Promise<T> {
      const response = await referenceTypes.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getReferenceType<T = ReferenceType>(id: string): Promise<T> {
      const response = await referenceTypes[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async createReferenceType<T = CommandResponse>(body: ReferenceTypeBody & { referenceTypeId: string }): Promise<T> {
      const response = await referenceTypes.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reviseReferenceType<T = CommandResponse>(id: string, body: ReferenceTypeBody): Promise<T> {
      const response = await referenceTypes[":id"].$put({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async publishReferenceType<T = CommandResponse>(id: string): Promise<T> {
      const response = await referenceTypes[":id"].publish.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deprecateReferenceType<T = CommandResponse>(id: string): Promise<T> {
      const response = await referenceTypes[":id"].deprecate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async archiveReferenceType<T = CommandResponse>(id: string): Promise<T> {
      const response = await referenceTypes[":id"].archive.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkReferenceTypeLifecycle<T = BulkLifecyclePreview>(
      action: string,
      selection: BulkSelection<unknown>,
    ): Promise<T> {
      const response = await referenceTypes["bulk-lifecycle"].preview.$post({
        json: { action, selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkReferenceTypeLifecycle<T = BulkLifecycleResult>(
      action: string,
      selection: BulkSelection<unknown>,
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await referenceTypes["bulk-lifecycle"].confirm.$post({
        json: { action, selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
    async listReferenceRecords<T = ListResponse<ReferenceRecord>>(query: string): Promise<T> {
      const response = await referenceRecords.$get({
        query: queryFromString(query),
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async getReferenceRecord<T = ReferenceRecord>(id: string): Promise<T> {
      const response = await referenceRecords[":id"].$get({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async createReferenceRecord<T = CommandResponse>(
      body: ReferenceRecordBody & { referenceRecordId: string },
    ): Promise<T> {
      const response = await referenceRecords.$post({
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async reviseReferenceRecord<T = CommandResponse>(id: string, body: ReferenceRecordBody): Promise<T> {
      const response = await referenceRecords[":id"].$put({
        param: { id },
        json: body,
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async publishReferenceRecord<T = CommandResponse>(id: string): Promise<T> {
      const response = await referenceRecords[":id"].publish.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async deprecateReferenceRecord<T = CommandResponse>(id: string): Promise<T> {
      const response = await referenceRecords[":id"].deprecate.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async archiveReferenceRecord<T = CommandResponse>(id: string): Promise<T> {
      const response = await referenceRecords[":id"].archive.$post({
        param: { id },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async previewBulkReferenceRecordLifecycle<T = BulkLifecyclePreview>(
      action: string,
      selection: BulkSelection<unknown>,
    ): Promise<T> {
      const response = await referenceRecords["bulk-lifecycle"].preview.$post({
        json: { action, selection },
        header: headers,
      });
      return parseJsonResponse<T>(response);
    },
    async confirmBulkReferenceRecordLifecycle<T = BulkLifecycleResult>(
      action: string,
      selection: BulkSelection<unknown>,
      options: BulkLifecycleProgressOptions = {},
    ): Promise<T> {
      const response = await referenceRecords["bulk-lifecycle"].confirm.$post({
        json: { action, selection },
        header: headers,
      });
      return waitForBulkJobResult<T>(response, options);
    },
  };
}
