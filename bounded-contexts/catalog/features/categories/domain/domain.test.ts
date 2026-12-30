import { describe, it, expect } from "vitest";
import { decideCategory, evolveCategory, initialCategoryState, type CategoryEvent } from "./domain";
import type { CategoryId } from "../../../ids";
import { givenEvents, decide, expectDomainError } from "../../../support/authoring-support/test-helpers";
import { localizedTextMapFromEnglish } from "../../../support/runtime-support/common";

const catId = "ctg_test" as CategoryId;
const parentId = "ctg_parent" as CategoryId;
const l10n = localizedTextMapFromEnglish;

function createdState() {
  return givenEvents(initialCategoryState, evolveCategory, [
    {
      type: "catalog.category.created",
      data: {
        categoryId: catId,
        key: "singles",
        name: l10n("Singles"),
        description: l10n(""),
        parentCategoryId: null,
        displayOrder: 0,
      },
    },
  ] as CategoryEvent[]);
}

function activeState() {
  return givenEvents(initialCategoryState, evolveCategory, [
    {
      type: "catalog.category.created",
      data: {
        categoryId: catId,
        key: "singles",
        name: l10n("Singles"),
        description: l10n(""),
        parentCategoryId: null,
        displayOrder: 0,
      },
    },
    { type: "catalog.category.published", data: {} },
  ] as CategoryEvent[]);
}

describe("Category aggregate", () => {
  describe("decideCategory", () => {
    it("creates a category", () => {
      const events = decide(decideCategory, initialCategoryState, {
        type: "CreateCategory" as const,
        categoryId: catId,
        key: "singles",
        name: l10n("Singles"),
      });

      expect(events[0].type).toBe("catalog.category.created");
      expect(events[0].data).toMatchObject({ categoryId: catId, key: "singles" });
    });

    it("creates a category with parent", () => {
      const events = decide(decideCategory, initialCategoryState, {
        type: "CreateCategory" as const,
        categoryId: catId,
        key: "sub",
        name: l10n("Sub"),
        parentCategoryId: parentId,
        displayOrder: 5,
      });

      expect(events[0].data).toMatchObject({ parentCategoryId: parentId, displayOrder: 5 });
    });

    it("revises a category", () => {
      const events = decide(decideCategory, createdState(), {
        type: "ReviseCategory" as const,
        key: "singles-v2",
        name: l10n("Singles V2"),
      });

      expect(events[0].type).toBe("catalog.category.revised");
    });

    it("publishes a draft category", () => {
      const events = decide(decideCategory, createdState(), { type: "PublishCategory" as const });

      expect(events[0].type).toBe("catalog.category.published");
    });

    it("rejects publishing non-draft", () => {
      expectDomainError(
        () => decide(decideCategory, activeState(), { type: "PublishCategory" as const }),
        "Only draft categories can be published.",
      );
    });

    it("lifecycle: active -> deprecated -> archived", () => {
      const events = decide(decideCategory, activeState(), { type: "DeprecateCategory" as const });

      expect(events[0].type).toBe("catalog.category.deprecated");

      const deprecatedState = givenEvents(activeState(), evolveCategory, [
        { type: "catalog.category.deprecated", data: {} },
      ] as CategoryEvent[]);

      const archiveEvents = decide(decideCategory, deprecatedState, { type: "ArchiveCategory" as const });

      expect(archiveEvents[0].type).toBe("catalog.category.archived");
    });

    it("archives a draft", () => {
      const events = decide(decideCategory, createdState(), { type: "ArchiveCategory" as const });

      expect(events).toEqual([{ type: "catalog.category.archived", data: {} }]);
    });

    it("rejects archiving an active or an archived category", () => {
      const archived = givenEvents(createdState(), evolveCategory, [
        { type: "catalog.category.archived", data: {} },
      ] as CategoryEvent[]);

      for (const state of [activeState(), archived]) {
        expectDomainError(
          () => decide(decideCategory, state, { type: "ArchiveCategory" as const }),
          "Only draft or deprecated categories can be archived.",
        );
      }
    });

    it("rejects revising archived categories", () => {
      const archivedState = givenEvents(activeState(), evolveCategory, [
        { type: "catalog.category.deprecated", data: {} },
        { type: "catalog.category.archived", data: {} },
      ] as CategoryEvent[]);

      expectDomainError(
        () => decide(decideCategory, archivedState, { type: "ReviseCategory" as const, key: "x", name: l10n("X") }),
        "Archived categories cannot be revised.",
      );
    });

    const displayOrderMessage = "displayOrder must be a whole number between -2147483648 and 2147483647.";
    const invalidDisplayOrders: readonly unknown[] = [
      "7",
      " +007 ",
      "",
      1.5,
      3.000001,
      2147483648,
      -2147483649,
      NaN,
      Infinity,
      true,
      {},
    ];

    it("accepts int32 display order edges and keeps absent or null at their defaults", () => {
      for (const displayOrder of [-2147483648, 2147483647, 0, -0]) {
        const [created] = decide(decideCategory, initialCategoryState, {
          type: "CreateCategory" as const,
          categoryId: catId,
          key: "singles",
          name: l10n("Singles"),
          displayOrder,
        });
        expect(created.data).toMatchObject({ displayOrder });
      }
      const revisedFrom = givenEvents(createdState(), evolveCategory, [
        {
          type: "catalog.category.revised",
          data: {
            key: "singles",
            name: l10n("Singles"),
            description: l10n(""),
            parentCategoryId: null,
            displayOrder: 4,
          },
        },
      ] as CategoryEvent[]);
      for (const displayOrder of [undefined, null]) {
        const [created] = decide(decideCategory, initialCategoryState, {
          type: "CreateCategory" as const,
          categoryId: catId,
          key: "singles",
          name: l10n("Singles"),
          displayOrder: displayOrder as unknown as number,
        });
        expect(created.data).toMatchObject({ displayOrder: 0 });
        const [revised] = decide(decideCategory, revisedFrom, {
          type: "ReviseCategory" as const,
          key: "singles",
          name: l10n("Singles"),
          displayOrder: displayOrder as unknown as number,
        });
        expect(revised.data).toMatchObject({ displayOrder: 4 });
      }
    });

    it("refuses a display order that is not an int32 on create and revise", () => {
      for (const displayOrder of invalidDisplayOrders) {
        expectDomainError(
          () =>
            decide(decideCategory, initialCategoryState, {
              type: "CreateCategory" as const,
              categoryId: catId,
              key: "singles",
              name: l10n("Singles"),
              displayOrder: displayOrder as number,
            }),
          displayOrderMessage,
        );
        expectDomainError(
          () =>
            decide(decideCategory, createdState(), {
              type: "ReviseCategory" as const,
              key: "singles",
              name: l10n("Singles"),
              displayOrder: displayOrder as number,
            }),
          displayOrderMessage,
        );
      }
    });
  });

  describe("evolveCategory", () => {
    it("evolves created event", () => {
      const state = evolveCategory(initialCategoryState, {
        type: "catalog.category.created",
        data: {
          categoryId: catId,
          key: "singles",
          name: l10n("Singles"),
          description: l10n(""),
          parentCategoryId: parentId,
          displayOrder: 3,
        },
      });

      expect(state.id).toBe(catId);
      expect(state.parentCategoryId).toBe(parentId);
      expect(state.displayOrder).toBe(3);
    });

    it("evolves revised event", () => {
      const state = evolveCategory(createdState(), {
        type: "catalog.category.revised",
        data: { key: "v2", name: l10n("V2"), description: l10n(""), parentCategoryId: null, displayOrder: 10 },
      });

      expect(state.key).toBe("v2");
      expect(state.displayOrder).toBe(10);
    });
  });
});
