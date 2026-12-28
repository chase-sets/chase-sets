import type { AggregateDecider, AggregateEvolver, DomainEvent } from "@chase-sets/event-core";
import {
  EMPTY_EVENT_DATA,
  assert,
  assertNever,
  localizedTextMapFromEnglish,
  normalizeLocalizedTextMap,
  type LocalizedTextMap,
  type CatalogLifecycleStatus,
  type EmptyEventData,
} from "../../../support/runtime-support/common";
import type { CategoryId } from "../../../ids";

export type CategoryState = Readonly<{
  id: CategoryId | null;
  key: string | null;
  name: LocalizedTextMap | null;
  description: LocalizedTextMap;
  status: CatalogLifecycleStatus;
  parentCategoryId: CategoryId | null;
  displayOrder: number;
}>;

export const initialCategoryState: CategoryState = {
  id: null,
  key: null,
  name: null,
  description: localizedTextMapFromEnglish(""),
  status: "draft",
  parentCategoryId: null,
  displayOrder: 0,
};

export type CreateCategoryCommand = Readonly<{
  type: "CreateCategory";
  categoryId: CategoryId;
  key: string;
  name: LocalizedTextMap;
  description?: LocalizedTextMap;
  parentCategoryId?: CategoryId | null;
  displayOrder?: number;
}>;

export type ReviseCategoryCommand = Readonly<{
  type: "ReviseCategory";
  key: string;
  name: LocalizedTextMap;
  description?: LocalizedTextMap;
  parentCategoryId?: CategoryId | null;
  displayOrder?: number;
}>;

export type PublishCategoryCommand = Readonly<{
  type: "PublishCategory";
}>;

export type DeprecateCategoryCommand = Readonly<{
  type: "DeprecateCategory";
}>;

export type ArchiveCategoryCommand = Readonly<{
  type: "ArchiveCategory";
}>;

export type CategoryCommand =
  | CreateCategoryCommand
  | ReviseCategoryCommand
  | PublishCategoryCommand
  | DeprecateCategoryCommand
  | ArchiveCategoryCommand;

type CategorySnapshot = Readonly<{
  key: string;
  name: LocalizedTextMap;
  description: LocalizedTextMap;
  parentCategoryId: CategoryId | null;
  displayOrder: number;
}>;

export type CategoryCreatedEvent = DomainEvent<
  "catalog.category.created",
  Readonly<{
    categoryId: CategoryId;
  }> &
    CategorySnapshot
>;

export type CategoryRevisedEvent = DomainEvent<"catalog.category.revised", CategorySnapshot>;

export type CategoryPublishedEvent = DomainEvent<"catalog.category.published", EmptyEventData>;

export type CategoryDeprecatedEvent = DomainEvent<"catalog.category.deprecated", EmptyEventData>;

export type CategoryArchivedEvent = DomainEvent<"catalog.category.archived", EmptyEventData>;

export type CategoryEvent =
  | CategoryCreatedEvent
  | CategoryRevisedEvent
  | CategoryPublishedEvent
  | CategoryDeprecatedEvent
  | CategoryArchivedEvent;

const INT32_MIN = -2_147_483_648;
const INT32_MAX = 2_147_483_647;

/**
 * Display order is stored in an int32 column by every reader. Absent and null keep their
 * existing meaning (0 on create, unchanged on revise); any other value must be an int32.
 */
function categoryDisplayOrder(value: unknown): number | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  assert(
    typeof value === "number" && Number.isInteger(value) && value >= INT32_MIN && value <= INT32_MAX,
    "displayOrder must be a whole number between -2147483648 and 2147483647.",
  );
  return value;
}

export const decideCategory: AggregateDecider<CategoryState, CategoryCommand, CategoryEvent> = (state, command) => {
  switch (command.type) {
    case "CreateCategory":
      assert(state.id === null, "Category has already been created.");
      assertParentIsAnother(command.categoryId, command.parentCategoryId);
      const createdOrder = categoryDisplayOrder(command.displayOrder);

      return [
        {
          type: "catalog.category.created",
          data: {
            categoryId: command.categoryId,
            key: command.key.trim(),
            name: normalizeLocalizedTextMap(command.name, { requiredEnglish: true }),
            description: command.description
              ? normalizeLocalizedTextMap(command.description)
              : localizedTextMapFromEnglish(""),
            parentCategoryId: command.parentCategoryId ?? null,
            displayOrder: createdOrder ?? 0,
          },
        },
      ];
    case "ReviseCategory":
      requireCreatedCategory(state);
      assert(state.status !== "archived", "Archived categories cannot be revised.");
      assertParentIsAnother(state.id, command.parentCategoryId);
      const revisedOrder = categoryDisplayOrder(command.displayOrder);

      return [
        {
          type: "catalog.category.revised",
          data: {
            key: command.key.trim(),
            name: normalizeLocalizedTextMap(command.name, { requiredEnglish: true }),
            description: command.description ? normalizeLocalizedTextMap(command.description) : state.description,
            parentCategoryId: command.parentCategoryId ?? null,
            displayOrder: revisedOrder ?? state.displayOrder,
          },
        },
      ];
    case "PublishCategory":
      requireCreatedCategory(state);
      assert(state.status === "draft", "Only draft categories can be published.");

      return [
        {
          type: "catalog.category.published",
          data: EMPTY_EVENT_DATA,
        },
      ];
    case "DeprecateCategory":
      requireCreatedCategory(state);
      assert(state.status === "active", "Only active categories can be deprecated.");

      return [
        {
          type: "catalog.category.deprecated",
          data: EMPTY_EVENT_DATA,
        },
      ];
    case "ArchiveCategory":
      requireCreatedCategory(state);
      assert(
        state.status === "draft" || state.status === "deprecated",
        "Only draft or deprecated categories can be archived.",
      );

      return [
        {
          type: "catalog.category.archived",
          data: EMPTY_EVENT_DATA,
        },
      ];
    default:
      return assertNever(command);
  }
};

export const evolveCategory: AggregateEvolver<CategoryState, CategoryEvent> = (state, event) => {
  switch (event.type) {
    case "catalog.category.created":
      return {
        ...state,
        id: event.data.categoryId,
        key: event.data.key,
        name: event.data.name,
        description: event.data.description,
        status: "draft",
        parentCategoryId: event.data.parentCategoryId,
        displayOrder: event.data.displayOrder,
      };
    case "catalog.category.revised":
      return {
        ...state,
        key: event.data.key,
        name: event.data.name,
        description: event.data.description,
        parentCategoryId: event.data.parentCategoryId,
        displayOrder: event.data.displayOrder,
      };
    case "catalog.category.published":
      return {
        ...state,
        status: "active",
      };
    case "catalog.category.deprecated":
      return {
        ...state,
        status: "deprecated",
      };
    case "catalog.category.archived":
      return {
        ...state,
        status: "archived",
      };
    default:
      return assertNever(event);
  }
};

function assertParentIsAnother(categoryId: CategoryId | null, parentCategoryId: CategoryId | null | undefined): void {
  assert(!parentCategoryId || parentCategoryId !== categoryId, "A Category cannot be its own parent.");
}

function requireCreatedCategory(state: CategoryState): void {
  assert(state.id !== null, "Category must be created first.");
}
