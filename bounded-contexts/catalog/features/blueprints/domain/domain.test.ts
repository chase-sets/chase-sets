import { describe, it, expect } from "vitest";
import {
  decideBlueprint,
  evolveBlueprint,
  extendsBlueprint,
  sameImportLine,
  initialBlueprintState,
  type BlueprintEvent,
} from "./domain";
import type { BlueprintId, ComponentId, DimensionId, FieldId, OptionId } from "../../../ids";
import { givenEvents, decide, expectDomainError } from "../../../support/authoring-support/test-helpers";
import { localizedTextMapFromEnglish } from "../../../support/runtime-support/common";

const bpId = "bpr_test" as BlueprintId;
const compA = "cmp_a" as ComponentId;
const dimA = "dim_a" as DimensionId;
const dimB = "dim_b" as DimensionId;
const fieldA = "fld_a" as FieldId;
const fieldB = "fld_b" as FieldId;
const l10n = localizedTextMapFromEnglish;

function createdState() {
  return givenEvents(initialBlueprintState, evolveBlueprint, [
    {
      type: "catalog.blueprint.created",
      data: { blueprintId: bpId, key: "card", name: l10n("Card"), description: l10n("") },
    },
  ] as BlueprintEvent[]);
}

function withDimensions() {
  return givenEvents(initialBlueprintState, evolveBlueprint, [
    {
      type: "catalog.blueprint.created",
      data: { blueprintId: bpId, key: "card", name: l10n("Card"), description: l10n("") },
    },
    {
      type: "catalog.blueprint.dimensions-set",
      data: {
        dimensionRules: [
          { dimensionId: dimA, required: true, allowedOptionIds: ["chc_a"], appliesWhen: [] },
          { dimensionId: dimB, required: true, allowedOptionIds: ["chc_b"], appliesWhen: [] },
        ],
      },
    },
    { type: "catalog.blueprint.product-resolution-rules-set", data: { canonicalDimensionOrder: [dimA, dimB] } },
  ] as BlueprintEvent[]);
}

function activeState() {
  return givenEvents(initialBlueprintState, evolveBlueprint, [
    {
      type: "catalog.blueprint.created",
      data: { blueprintId: bpId, key: "card", name: l10n("Card"), description: l10n("") },
    },
    {
      type: "catalog.blueprint.dimensions-set",
      data: { dimensionRules: [{ dimensionId: dimA, required: true, allowedOptionIds: [], appliesWhen: [] }] },
    },
    { type: "catalog.blueprint.product-resolution-rules-set", data: { canonicalDimensionOrder: [dimA] } },
    { type: "catalog.blueprint.published", data: {} },
  ] as BlueprintEvent[]);
}

describe("Blueprint aggregate", () => {
  it("keeps the whole published product structure when another blueprint adds an option", () => {
    const before = { ...withDimensions(), status: "active" as const };
    const after = {
      ...before,
      id: "bpr_plus" as BlueprintId,
      dimensionRules: before.dimensionRules.map((rule, i) =>
        i === 0 ? { ...rule, allowedOptionIds: [...rule.allowedOptionIds, "chc_new" as OptionId] } : rule,
      ),
    };
    expect(extendsBlueprint(before, after)).toBe(true);
    const withField = { ...before, fieldRules: [{ fieldId: fieldA, required: true }] };
    expect(sameImportLine(withField, { ...after, fieldRules: [{ fieldId: fieldA, required: false }] })).toBe(true);
    expect(sameImportLine({ ...before, status: "deprecated" }, after)).toBe(true);
    expect(
      sameImportLine(
        {
          ...before,
          dimensionRules: before.dimensionRules.map((rule) => ({
            ...rule,
            allowedOptionIds: [...rule.allowedOptionIds, "another_company" as OptionId],
          })),
        },
        after,
      ),
    ).toBe(true);
    expect(sameImportLine(withField, after)).toBe(false);
    expect(sameImportLine(before, { ...before, componentIds: [...before.componentIds, compA] })).toBe(false);
    expect(sameImportLine(before, { ...after, canonicalDimensionOrder: [dimB, dimA] })).toBe(false);
    expect(extendsBlueprint(after, before)).toBe(false);
    expect(extendsBlueprint(before, { ...before, id: after.id })).toBe(false);
    for (const status of ["draft", "deprecated", "archived"] as const) {
      expect(extendsBlueprint(before, { ...after, status })).toBe(false);
      expect(extendsBlueprint({ ...before, status }, after)).toBe(false);
    }
    for (const change of [
      { componentIds: [compA] },
      { fieldRules: [{ fieldId: fieldA, required: false }] },
      { canonicalDimensionOrder: [dimB, dimA] },
      { dimensionRules: after.dimensionRules.slice(0, 1) },
      ...[
        { required: false },
        { dimensionId: dimA },
        { allowedOptionIds: [] },
        { appliesWhen: [{ dimensionId: dimA, optionIds: ["chc_a" as OptionId] }] },
      ].map((change) => ({
        dimensionRules: [after.dimensionRules[0], { ...after.dimensionRules[1], ...change }],
      })),
    ])
      expect(extendsBlueprint(before, { ...after, ...change })).toBe(false);
  });
  describe("decideBlueprint", () => {
    it("creates a blueprint", () => {
      const events = decide(decideBlueprint, initialBlueprintState, {
        type: "CreateBlueprint" as const,
        blueprintId: bpId,
        key: "card",
        name: l10n("Card"),
      });

      expect(events[0].type).toBe("catalog.blueprint.created");
    });

    it("attaches a component", () => {
      const events = decide(decideBlueprint, createdState(), {
        type: "AttachComponentToBlueprint" as const,
        componentId: compA,
      });

      expect(events[0].type).toBe("catalog.blueprint.component-attached");
    });

    it("sets field rules", () => {
      const events = decide(decideBlueprint, createdState(), {
        type: "SetBlueprintFields" as const,
        fieldRules: [{ fieldId: fieldA, required: true }],
      });

      expect(events[0].type).toBe("catalog.blueprint.fields-set");
    });

    it("sets dimension rules", () => {
      const events = decide(decideBlueprint, createdState(), {
        type: "SetBlueprintDimensions" as const,
        dimensionRules: [{ dimensionId: dimA, required: true, allowedOptionIds: [] as OptionId[], appliesWhen: [] }],
      });

      expect(events[0].type).toBe("catalog.blueprint.dimensions-set");
    });

    it("normalizes conditional applicability on dimension rules", () => {
      const events = decide(decideBlueprint, createdState(), {
        type: "SetBlueprintDimensions" as const,
        dimensionRules: [
          {
            dimensionId: dimA,
            required: true,
            allowedOptionIds: [] as OptionId[],
            appliesWhen: [
              { dimensionId: dimB, optionIds: ["chc_b" as OptionId, "chc_a" as OptionId, "chc_b" as OptionId] },
            ],
          },
        ],
      });

      expect(events[0]).toMatchObject({
        type: "catalog.blueprint.dimensions-set",
        data: {
          dimensionRules: [
            {
              dimensionId: dimA,
              appliesWhen: [{ dimensionId: dimB, optionIds: ["chc_a", "chc_b"] }],
            },
          ],
        },
      });
    });

    it("rejects self-referential applicability on dimension rules", () => {
      expectDomainError(
        () =>
          decide(decideBlueprint, createdState(), {
            type: "SetBlueprintDimensions" as const,
            dimensionRules: [
              {
                dimensionId: dimA,
                required: true,
                allowedOptionIds: [] as OptionId[],
                appliesWhen: [{ dimensionId: dimA, optionIds: ["chc_a" as OptionId] }],
              },
            ],
          }),
        "Dimension rules cannot depend on their own dimension.",
      );
    });

    it("sets product resolution rules", () => {
      const state = givenEvents(createdState(), evolveBlueprint, [
        {
          type: "catalog.blueprint.dimensions-set",
          data: { dimensionRules: [{ dimensionId: dimA, required: true, allowedOptionIds: [], appliesWhen: [] }] },
        },
      ] as BlueprintEvent[]);

      const events = decide(decideBlueprint, state, {
        type: "SetBlueprintProductResolutionRules" as const,
        canonicalDimensionOrder: [dimA],
      });

      expect(events[0].type).toBe("catalog.blueprint.product-resolution-rules-set");
    });

    it("rejects product resolution rules that do not match dimensions", () => {
      expectDomainError(
        () =>
          decide(decideBlueprint, createdState(), {
            type: "SetBlueprintProductResolutionRules" as const,
            canonicalDimensionOrder: [dimA],
          }),
        "Blueprint product resolution rules must include exactly the current dimensions.",
      );
    });

    it("publishes a blueprint with matching product resolution rules", () => {
      const state = withDimensions();
      const events = decide(decideBlueprint, state, { type: "PublishBlueprint" as const });

      expect(events[0].type).toBe("catalog.blueprint.published");
    });

    it("rejects publishing without canonical order for every dimension", () => {
      const state = givenEvents(createdState(), evolveBlueprint, [
        {
          type: "catalog.blueprint.dimensions-set",
          data: { dimensionRules: [{ dimensionId: dimA, required: true, allowedOptionIds: [], appliesWhen: [] }] },
        },
      ] as BlueprintEvent[]);

      expectDomainError(
        () => decide(decideBlueprint, state, { type: "PublishBlueprint" as const }),
        "Published blueprints require a canonical order for every dimension.",
      );
    });

    it("rejects publishing while a dimension allows no option", () => {
      const state = givenEvents(withDimensions(), evolveBlueprint, [
        {
          type: "catalog.blueprint.dimensions-set",
          data: {
            dimensionRules: [
              { dimensionId: dimA, required: true, allowedOptionIds: ["chc_a"], appliesWhen: [] },
              { dimensionId: dimB, required: false, allowedOptionIds: [], appliesWhen: [] },
            ],
          },
        },
      ] as BlueprintEvent[]);

      expectDomainError(
        () => decide(decideBlueprint, state, { type: "PublishBlueprint" as const }),
        "Published blueprints require at least one allowed option for every dimension.",
      );
    });

    it("publishes a blueprint without dimensions", () => {
      const events = decide(decideBlueprint, createdState(), { type: "PublishBlueprint" as const });

      expect(events[0].type).toBe("catalog.blueprint.published");
    });

    it("rejects structural changes to active blueprints", () => {
      expectDomainError(
        () => decide(decideBlueprint, activeState(), { type: "SetBlueprintFields" as const, fieldRules: [] }),
        "Only draft blueprints can change identity-bearing structure.",
      );
    });

    describe("field rules of a published blueprint", () => {
      const rules = (a: boolean, b: boolean) => [
        { fieldId: fieldA, required: a },
        { fieldId: fieldB, required: b },
      ];
      const published = (...after: BlueprintEvent[]) =>
        givenEvents(createdState(), evolveBlueprint, [
          { type: "catalog.blueprint.fields-set", data: { fieldRules: rules(true, false) } },
          { type: "catalog.blueprint.published", data: {} },
          ...after,
        ] as BlueprintEvent[]);

      it("lets a required field become optional", () => {
        const events = decide(decideBlueprint, published(), {
          type: "SetBlueprintFields" as const,
          fieldRules: rules(false, false),
        });

        expect(events).toEqual([{ type: "catalog.blueprint.fields-set", data: { fieldRules: rules(false, false) } }]);
        expect(evolveBlueprint(published(), events[0])).toMatchObject({
          status: "active",
          fieldRules: rules(false, false),
        });
      });

      it.each([
        ["repeats the same rules", rules(true, false)],
        ["makes an optional field required", rules(true, true)],
        ["relaxes one field and tightens another", rules(false, true)],
        ["drops a field", [{ fieldId: fieldA, required: false }]],
        ["adds a field", [...rules(false, false), { fieldId: "fld_c" as FieldId, required: false }]],
        [
          "swaps a field",
          [
            { fieldId: fieldA, required: false },
            { fieldId: "fld_c" as FieldId, required: false },
          ],
        ],
        [
          "names a field twice",
          [
            { fieldId: fieldA, required: false },
            { fieldId: fieldA, required: false },
          ],
        ],
      ])("refuses a change that %s", (_case, fieldRules) => {
        expectDomainError(
          () => decide(decideBlueprint, published(), { type: "SetBlueprintFields" as const, fieldRules }),
          "Only draft blueprints can change identity-bearing structure.",
        );
      });

      it("refuses any change once deprecated", () => {
        expectDomainError(
          () =>
            decide(decideBlueprint, published({ type: "catalog.blueprint.deprecated", data: {} }), {
              type: "SetBlueprintFields" as const,
              fieldRules: rules(false, false),
            }),
          "Only draft blueprints can change identity-bearing structure.",
        );
      });
    });

    describe("dimension rules of a published blueprint", () => {
      const [raw, near, graded, ten] = ["chc_raw", "chc_near", "chc_graded", "chc_ten"] as OptionId[];
      const finish = "dim_c" as DimensionId;
      const appliesWhen = [{ dimensionId: dimA, optionIds: [raw] }];
      const form = { dimensionId: dimA, required: true, allowedOptionIds: [raw], appliesWhen: [] };
      const condition = { dimensionId: dimB, required: true, allowedOptionIds: [near], appliesWhen };
      const anyFinish = { dimensionId: finish, required: false, allowedOptionIds: [] as OptionId[], appliesWhen: [] };
      const published = (...after: BlueprintEvent[]) =>
        givenEvents(createdState(), evolveBlueprint, [
          { type: "catalog.blueprint.dimensions-set", data: { dimensionRules: [form, condition, anyFinish] } },
          {
            type: "catalog.blueprint.product-resolution-rules-set",
            data: { canonicalDimensionOrder: [finish, dimA, dimB] },
          },
          { type: "catalog.blueprint.published", data: {} },
          ...after,
        ] as BlueprintEvent[]);
      const more = [anyFinish, { ...condition, allowedOptionIds: [ten, near] }, form];

      it("takes one more allowed option and keeps the order products are identified by", () => {
        const events = decide(decideBlueprint, published(), {
          type: "SetBlueprintDimensions" as const,
          dimensionRules: more,
        });

        const dimensionRules = [form, { ...condition, allowedOptionIds: [near, ten] }, anyFinish];
        expect(events).toEqual([{ type: "catalog.blueprint.dimensions-set", data: { dimensionRules } }]);
        expect(evolveBlueprint(published(), events[0])).toMatchObject({
          status: "active",
          dimensionRules,
          canonicalDimensionOrder: [finish, dimA, dimB],
        });
      });

      it("takes one more option on a rule that never said whether it is required", () => {
        const older = givenEvents(createdState(), evolveBlueprint, [
          {
            type: "catalog.blueprint.dimensions-set",
            data: { dimensionRules: [{ dimensionId: dimA, allowedOptionIds: [raw], appliesWhen: null }] },
          },
          { type: "catalog.blueprint.published", data: {} },
        ] as unknown as BlueprintEvent[]);
        const set =
          (required?: boolean, allowedOptionIds = [raw, graded]) =>
          () =>
            decide(decideBlueprint, older, {
              type: "SetBlueprintDimensions" as const,
              dimensionRules: [{ dimensionId: dimA, required: required!, allowedOptionIds }],
            });

        expect(set(false)()).toHaveLength(1);
        for (const other of [set(true), set(undefined), set(false, [raw])]) {
          expectDomainError(other, "An active blueprint can only allow more options of its dimensions.");
        }
      });

      it.each([
        ["repeats the same rules", [form, condition, anyFinish]],
        ["swaps an option", [form, { ...condition, allowedOptionIds: [ten] }, anyFinish]],
        [
          "adds one option and drops another",
          [{ ...form, allowedOptionIds: [raw, graded] }, { ...condition, allowedOptionIds: [ten] }, anyFinish],
        ],
        ["empties a list", [form, { ...condition, allowedOptionIds: [] }, anyFinish]],
        ["names options where all were allowed", [form, condition, { ...anyFinish, allowedOptionIds: [ten] }]],
        ["drops a dimension", [form, { ...condition, allowedOptionIds: [near, ten] }]],
        ["adds a dimension", [...more, { ...form, dimensionId: "dim_d" as DimensionId }]],
        ["swaps a dimension", [{ ...form, dimensionId: "dim_d" as DimensionId }, more[1], anyFinish]],
        ["makes a dimension optional", [form, { ...more[1], required: false }, anyFinish]],
        ["makes a dimension required", [form, more[1], { ...anyFinish, required: true }]],
        ["changes when a dimension applies", [form, { ...more[1], appliesWhen: [] }, anyFinish]],
      ])("refuses a change that %s", (_case, dimensionRules) => {
        expectDomainError(
          () => decide(decideBlueprint, published(), { type: "SetBlueprintDimensions" as const, dimensionRules }),
          "An active blueprint can only allow more options of its dimensions.",
        );
      });

      it.each([
        ["deprecated", [{ type: "catalog.blueprint.deprecated", data: {} }]],
        [
          "archived",
          [
            { type: "catalog.blueprint.deprecated", data: {} },
            { type: "catalog.blueprint.archived", data: {} },
          ],
        ],
      ])("refuses any change once %s", (_status, after) => {
        expectDomainError(
          () =>
            decide(decideBlueprint, published(...(after as BlueprintEvent[])), {
              type: "SetBlueprintDimensions" as const,
              dimensionRules: more,
            }),
          "Only draft blueprints can change identity-bearing structure.",
        );
      });
    });

    it("lifecycle: active -> deprecated -> archived", () => {
      const events = decide(decideBlueprint, activeState(), { type: "DeprecateBlueprint" as const });

      expect(events[0].type).toBe("catalog.blueprint.deprecated");

      const deprecatedState = givenEvents(activeState(), evolveBlueprint, [
        { type: "catalog.blueprint.deprecated", data: {} },
      ] as BlueprintEvent[]);

      const archiveEvents = decide(decideBlueprint, deprecatedState, { type: "ArchiveBlueprint" as const });

      expect(archiveEvents[0].type).toBe("catalog.blueprint.archived");
    });

    it("archives a draft", () => {
      const events = decide(decideBlueprint, createdState(), { type: "ArchiveBlueprint" as const });

      expect(events).toEqual([{ type: "catalog.blueprint.archived", data: {} }]);
    });

    it("rejects archiving an active or an archived blueprint", () => {
      const archived = givenEvents(createdState(), evolveBlueprint, [
        { type: "catalog.blueprint.archived", data: {} },
      ] as BlueprintEvent[]);

      for (const state of [activeState(), archived]) {
        expectDomainError(
          () => decide(decideBlueprint, state, { type: "ArchiveBlueprint" as const }),
          "Only draft or deprecated blueprints can be archived.",
        );
      }
    });
  });

  describe("evolveBlueprint", () => {
    it("evolves created event", () => {
      const state = evolveBlueprint(initialBlueprintState, {
        type: "catalog.blueprint.created",
        data: { blueprintId: bpId, key: "card", name: l10n("Card"), description: l10n("") },
      });

      expect(state.id).toBe(bpId);
      expect(state.status).toBe("draft");
    });

    it("evolves dimensions-set and prunes orphaned canonical order", () => {
      const state = givenEvents(initialBlueprintState, evolveBlueprint, [
        {
          type: "catalog.blueprint.created",
          data: { blueprintId: bpId, key: "card", name: l10n("Card"), description: l10n("") },
        },
        {
          type: "catalog.blueprint.dimensions-set",
          data: {
            dimensionRules: [
              { dimensionId: dimA, required: true, allowedOptionIds: [] },
              { dimensionId: dimB, required: true, allowedOptionIds: [] },
            ],
          },
        },
        { type: "catalog.blueprint.product-resolution-rules-set", data: { canonicalDimensionOrder: [dimA, dimB] } },
        {
          type: "catalog.blueprint.dimensions-set",
          data: { dimensionRules: [{ dimensionId: dimA, required: true, allowedOptionIds: [], appliesWhen: [] }] },
        },
      ] as BlueprintEvent[]);

      expect(state.canonicalDimensionOrder).toEqual([dimA]);
    });
  });
});
