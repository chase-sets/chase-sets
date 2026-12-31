import { parseTypedIdBoundary } from "@chase-sets/http/typed-id";
import { z } from "zod";
import { commandSnapshotResponse } from "../../../support/authoring-support/api-command-response";
import { CatalogDomainError } from "../../../support/runtime-support/common";
import { productPhysicalFlags, productStackBehaviors } from "../domain/profile";
import type { ProductMeasureProfileChange, ProductMeasureProfileResult } from "./profiles";

const id = (prefix: string, name: string) => z.string().transform((value) => parseTypedIdBoundary(value, prefix, name));

const target = {
  profileId: id("pmp", "profileId"),
  acceptedProfileIds: z.array(z.string()).optional(),
};
const values = {
  name: z.string(),
  matchBlueprintId: id("bpr", "matchBlueprintId").nullable().optional(),
  matchCategoryIds: z.array(id("ctg", "matchCategoryIds")).optional(),
  matchSelectedOptions: z
    .array(z.strictObject({ dimensionId: id("dim", "dimensionId"), optionId: id("chc", "optionId") }))
    .optional(),
  matchFieldValues: z.array(z.strictObject({ fieldId: id("fld", "fieldId"), value: z.string() })).optional(),
  precedence: z.int().optional(),
  unitLengthInches: z.number(),
  unitWidthInches: z.number(),
  unitHeightInches: z.number(),
  unitWeightOunces: z.number(),
  physicalFlags: z.array(z.enum(productPhysicalFlags)),
  stackBehavior: z.enum(productStackBehaviors),
  // An operator gives a size that was measured, or that the maker or a provider states. Only the seed estimates.
  confidence: z.enum(["measured", "provider"]),
};
const create = z.strictObject({ ...target, key: z.string(), ...values });
const revise = z.strictObject({ ...target, ...z.object(values).partial().shape });
const archive = z.strictObject(target);
const preview = z.looseObject({ action: z.enum(["create", "revise", "archive"]) });

function read<T extends z.ZodType>(schema: T, value: unknown): z.output<T> {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new CatalogDomainError(`Product Measure Profile is not valid. ${z.prettifyError(result.error)}`);
  }
  return result.data;
}

export function readCreate(value: unknown): ProductMeasureProfileChange {
  const { acceptedProfileIds, ...profile } = read(create, value);
  return {
    profileId: profile.profileId,
    command: { type: "CreateProductMeasureProfile", profile },
    acceptedProfileIds,
  };
}

export function readRevise(value: unknown): ProductMeasureProfileChange {
  const { profileId, acceptedProfileIds, ...changes } = read(revise, value);
  return { profileId, command: { type: "ReviseProductMeasureProfile", changes }, acceptedProfileIds };
}

export function readArchive(value: unknown): ProductMeasureProfileChange {
  const { profileId, acceptedProfileIds } = read(archive, value);
  return { profileId, command: { type: "ArchiveProductMeasureProfile" }, acceptedProfileIds };
}

export function readPreview(value: unknown): ProductMeasureProfileChange {
  const { action, ...change } = read(preview, value);
  return { create: readCreate, revise: readRevise, archive: readArchive }[action](change);
}

export function profileResponse(profileId: string, { version, state, impact }: ProductMeasureProfileResult) {
  return { ...commandSnapshotResponse(profileId, { version, state }), impact };
}
