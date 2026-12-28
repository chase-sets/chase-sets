import { createEventStoreError } from "@chase-sets/event-core/event-store";
import { coerceLocalizedTextMap } from "@chase-sets/localization/core";
import type { AggregateDecider, AggregateEvolver, DomainEvent } from "../../../../../contracts/event-core";
import {
  EMPTY_EVENT_DATA,
  assert,
  assertNever,
  ensureUniqueBy,
  hasSameMembers,
  localizedTextMapFromEnglish,
  normalizeLocalizedTextMap,
  toSortedUniqueList,
  type CatalogLifecycleStatus,
  type OptionStatus,
  type EmptyEventData,
  type LocalizedTextMap,
} from "../../../support/runtime-support/common";
import type { OptionId, DimensionId } from "../../../ids";

/** One condition of an Option's applicability: another Dimension must have one of these Options selected. */
export type OptionApplicabilityClause = Readonly<{
  dimensionId: DimensionId;
  optionIds: OptionId[];
}>;

export type DimensionOption = Readonly<{
  id: OptionId;
  code: string;
  label: LocalizedTextMap;
  displayOrder: number;
  numericValue: number | null;
  status: OptionStatus;
  /** The Option can be selected only when every clause holds. Empty means it always applies. */
  appliesWhen: OptionApplicabilityClause[];
}>;

export type DimensionValueKind = "unordered" | "ordered" | "numeric";

/**
 * How a want for one Option is satisfied. `exact` accepts only that Option. `or-better` also
 * accepts every Option ordered before it: an or-better Dimension lists its Options best first.
 */
export type DimensionOptionMatching = "exact" | "or-better";

export type DimensionState = Readonly<{
  id: DimensionId | null;
  key: string | null;
  name: LocalizedTextMap | null;
  description: LocalizedTextMap;
  valueKind: DimensionValueKind;
  optionMatching: DimensionOptionMatching;
  status: CatalogLifecycleStatus;
  options: DimensionOption[];
}>;

export const initialDimensionState: DimensionState = {
  id: null,
  key: null,
  name: null,
  description: localizedTextMapFromEnglish(""),
  valueKind: "unordered",
  optionMatching: "exact",
  status: "draft",
  options: [],
};

export type CreateDimensionCommand = Readonly<{
  type: "CreateDimension";
  dimensionId: DimensionId;
  key: string;
  name: LocalizedTextMap;
  description?: LocalizedTextMap;
  valueKind?: DimensionValueKind;
  optionMatching?: DimensionOptionMatching;
}>;

export type ReviseDimensionCommand = Readonly<{
  type: "ReviseDimension";
  key: string;
  name: LocalizedTextMap;
  description?: LocalizedTextMap;
  valueKind?: DimensionValueKind;
  optionMatching?: DimensionOptionMatching;
}>;

export type AddOptionCommand = Readonly<{
  type: "AddOption";
  optionId: OptionId;
  code: string;
  label: LocalizedTextMap;
  numericValue?: number | null;
  appliesWhen?: readonly OptionApplicabilityClause[];
}>;

/** What a caller read of an Option before revising it. */
export type ExpectedOption = Readonly<{
  code: string;
  label: LocalizedTextMap;
  numericValue: number | null;
  appliesWhen: readonly OptionApplicabilityClause[];
}>;

export type ReviseOptionCommand = Readonly<{
  type: "ReviseOption";
  optionId: OptionId;
  code: string;
  label: LocalizedTextMap;
  numericValue?: number | null;
  appliesWhen?: readonly OptionApplicabilityClause[];
  /** Refuses the revision when the Option says something else by now. */
  expected?: ExpectedOption;
}>;

export type ReorderOptionsCommand = Readonly<{
  type: "ReorderOptions";
  optionIds: readonly OptionId[];
}>;

export type DeprecateOptionCommand = Readonly<{
  type: "DeprecateOption";
  optionId: OptionId;
}>;

export type ReactivateOptionCommand = Readonly<{
  type: "ReactivateOption";
  optionId: OptionId;
}>;

export type ActivateDimensionCommand = Readonly<{
  type: "ActivateDimension";
}>;

export type DeprecateDimensionCommand = Readonly<{
  type: "DeprecateDimension";
}>;

export type ArchiveDimensionCommand = Readonly<{
  type: "ArchiveDimension";
}>;

export type DimensionCommand =
  | CreateDimensionCommand
  | ReviseDimensionCommand
  | AddOptionCommand
  | ReviseOptionCommand
  | ReorderOptionsCommand
  | DeprecateOptionCommand
  | ReactivateOptionCommand
  | ActivateDimensionCommand
  | DeprecateDimensionCommand
  | ArchiveDimensionCommand;

type OptionSnapshot = Readonly<{
  optionId: OptionId;
  code: string;
  label: LocalizedTextMap;
  displayOrder: number;
  numericValue: number | null;
  status: OptionStatus;
  appliesWhen?: OptionApplicabilityClause[];
}>;

export type DimensionCreatedEvent = DomainEvent<
  "catalog.dimension.created",
  Readonly<{
    dimensionId: DimensionId;
    key: string;
    name: LocalizedTextMap;
    description: LocalizedTextMap;
    valueKind?: DimensionValueKind;
    optionMatching?: DimensionOptionMatching;
  }>
>;

export type DimensionRevisedEvent = DomainEvent<
  "catalog.dimension.revised",
  Readonly<{
    key: string;
    name: LocalizedTextMap;
    description: LocalizedTextMap;
    valueKind?: DimensionValueKind;
    optionMatching?: DimensionOptionMatching;
  }>
>;

export type OptionAddedEvent = DomainEvent<"catalog.dimension.option-added", OptionSnapshot>;

export type OptionRevisedEvent = DomainEvent<"catalog.dimension.option-revised", OptionSnapshot>;

export type OptionsReorderedEvent = DomainEvent<
  "catalog.dimension.options-reordered",
  Readonly<{
    optionIds: OptionId[];
  }>
>;

export type OptionDeprecatedEvent = DomainEvent<
  "catalog.dimension.option-deprecated",
  Readonly<{
    optionId: OptionId;
  }>
>;

export type OptionReactivatedEvent = DomainEvent<
  "catalog.dimension.option-reactivated",
  Readonly<{
    optionId: OptionId;
  }>
>;

export type DimensionActivatedEvent = DomainEvent<"catalog.dimension.activated", EmptyEventData>;

export type DimensionDeprecatedEvent = DomainEvent<"catalog.dimension.deprecated", EmptyEventData>;

export type DimensionArchivedEvent = DomainEvent<"catalog.dimension.archived", EmptyEventData>;

export type DimensionEvent =
  | DimensionCreatedEvent
  | DimensionRevisedEvent
  | OptionAddedEvent
  | OptionRevisedEvent
  | OptionsReorderedEvent
  | OptionDeprecatedEvent
  | OptionReactivatedEvent
  | DimensionActivatedEvent
  | DimensionDeprecatedEvent
  | DimensionArchivedEvent;

export const decideDimension: AggregateDecider<DimensionState, DimensionCommand, DimensionEvent> = (state, command) => {
  switch (command.type) {
    case "CreateDimension": {
      assert(state.id === null, "Dimension has already been created.");

      const valueKind = command.valueKind ?? "unordered";
      const optionMatching = command.optionMatching ?? "exact";

      assertValueKind(valueKind);
      assertOptionMatching(valueKind, optionMatching);

      return [
        {
          type: "catalog.dimension.created",
          data: {
            dimensionId: command.dimensionId,
            key: command.key.trim(),
            name: normalizeLocalizedTextMap(command.name, { requiredEnglish: true }),
            description: command.description
              ? normalizeLocalizedTextMap(command.description)
              : localizedTextMapFromEnglish(""),
            valueKind,
            optionMatching,
          },
        },
      ];
    }
    case "ReviseDimension": {
      requireCreatedDimension(state);
      assert(state.status !== "archived", "Archived dimensions cannot be revised.");

      const valueKind = command.valueKind ?? state.valueKind;
      const optionMatching = command.optionMatching ?? state.optionMatching;

      assertValueKind(valueKind);
      assertNumericDimensionHasValues(valueKind, state.options);
      assertOptionMatching(valueKind, optionMatching);

      return [
        {
          type: "catalog.dimension.revised",
          data: {
            key: command.key.trim(),
            name: normalizeLocalizedTextMap(command.name, { requiredEnglish: true }),
            description: command.description ? normalizeLocalizedTextMap(command.description) : state.description,
            valueKind,
            optionMatching,
          },
        },
      ];
    }
    case "AddOption":
      requireCreatedDimension(state);
      assert(state.status !== "archived", "Archived dimensions cannot add options.");
      assert(
        !state.options.some((option) => option.id === command.optionId),
        "Option already exists on this dimension.",
      );
      assert(
        !state.options.some((option) => option.code === command.code.trim()),
        "Option codes must be unique within a dimension.",
      );
      assertNumericValueIsPresentForNumericDimension(state.valueKind, command.numericValue ?? null);

      return [
        {
          type: "catalog.dimension.option-added",
          data: {
            optionId: command.optionId,
            code: command.code.trim(),
            label: normalizeLocalizedTextMap(command.label, { requiredEnglish: true }),
            displayOrder: state.options.length,
            numericValue: command.numericValue ?? null,
            status: "active",
            appliesWhen: normalizeOptionApplicability(state.id, command.appliesWhen ?? []),
          },
        },
      ];
    case "ReviseOption": {
      requireCreatedDimension(state);
      assertOptionIsAsExpected(state, command);
      assert(state.status !== "archived", "Archived dimensions cannot revise options.");

      const option = findOption(state, command.optionId);
      const numericValue = command.numericValue ?? null;

      assert(
        !state.options.some(
          (existingOption) => existingOption.id !== command.optionId && existingOption.code === command.code.trim(),
        ),
        "Option codes must remain unique within a dimension.",
      );
      assertNumericValueIsPresentForNumericDimension(state.valueKind, numericValue);

      return [
        {
          type: "catalog.dimension.option-revised",
          data: {
            optionId: option.id,
            code: command.code.trim(),
            label: normalizeLocalizedTextMap(command.label, { requiredEnglish: true }),
            displayOrder: option.displayOrder,
            numericValue,
            status: option.status,
            appliesWhen: normalizeOptionApplicability(state.id, command.appliesWhen ?? option.appliesWhen),
          },
        },
      ];
    }
    case "ReorderOptions":
      requireCreatedDimension(state);
      assert(state.status !== "archived", "Archived dimensions cannot reorder options.");
      assert(
        hasSameMembers(
          state.options.map((option) => option.id),
          command.optionIds,
        ),
        "Reordered options must include exactly the current set of options.",
      );

      return [
        {
          type: "catalog.dimension.options-reordered",
          data: {
            optionIds: [...command.optionIds],
          },
        },
      ];
    case "DeprecateOption":
      requireCreatedDimension(state);

      findOption(state, command.optionId);

      return [
        {
          type: "catalog.dimension.option-deprecated",
          data: {
            optionId: command.optionId,
          },
        },
      ];
    case "ReactivateOption":
      requireCreatedDimension(state);

      assertNumericValueIsPresentForNumericDimension(state.valueKind, findOption(state, command.optionId).numericValue);

      return [
        {
          type: "catalog.dimension.option-reactivated",
          data: {
            optionId: command.optionId,
          },
        },
      ];
    case "ActivateDimension":
      requireCreatedDimension(state);
      assert(state.status === "draft", "Only draft dimensions can be activated.");

      return [
        {
          type: "catalog.dimension.activated",
          data: EMPTY_EVENT_DATA,
        },
      ];
    case "DeprecateDimension":
      requireCreatedDimension(state);
      assert(state.status === "active", "Only active dimensions can be deprecated.");

      return [
        {
          type: "catalog.dimension.deprecated",
          data: EMPTY_EVENT_DATA,
        },
      ];
    case "ArchiveDimension":
      requireCreatedDimension(state);
      assert(state.status === "deprecated", "Only deprecated dimensions can be archived.");

      return [
        {
          type: "catalog.dimension.archived",
          data: EMPTY_EVENT_DATA,
        },
      ];
    default:
      return assertNever(command);
  }
};

export const evolveDimension: AggregateEvolver<DimensionState, DimensionEvent> = (state, event) => {
  switch (event.type) {
    case "catalog.dimension.created":
      return {
        ...state,
        id: event.data.dimensionId,
        key: event.data.key,
        name: event.data.name,
        description: event.data.description,
        valueKind: event.data.valueKind ?? "unordered",
        optionMatching: event.data.optionMatching ?? "exact",
        status: "draft",
      };
    case "catalog.dimension.revised": {
      const valueKind = event.data.valueKind ?? "unordered";

      return {
        ...state,
        key: event.data.key,
        name: event.data.name,
        description: event.data.description,
        valueKind,
        // A revision recorded without a choice keeps the current one, unless it left the Dimension unordered.
        optionMatching: event.data.optionMatching ?? (valueKind === "unordered" ? "exact" : state.optionMatching),
      };
    }
    case "catalog.dimension.option-added":
      return {
        ...state,
        options: sortOptions([...state.options, fromOptionSnapshot(event.data)]),
      };
    case "catalog.dimension.option-revised":
      return {
        ...state,
        options: sortOptions(
          state.options.map((option) =>
            option.id === event.data.optionId ? fromOptionSnapshot(event.data, option.appliesWhen) : option,
          ),
        ),
      };
    case "catalog.dimension.options-reordered":
      return {
        ...state,
        options: event.data.optionIds.map((optionId, index) => {
          const option = findOption(state, optionId);

          return {
            ...option,
            displayOrder: index,
          };
        }),
      };
    case "catalog.dimension.option-deprecated":
      return {
        ...state,
        options: state.options.map((option) =>
          option.id === event.data.optionId
            ? {
                ...option,
                status: "deprecated",
              }
            : option,
        ),
      };
    case "catalog.dimension.option-reactivated":
      return {
        ...state,
        options: state.options.map((option) =>
          option.id === event.data.optionId
            ? {
                ...option,
                status: "active",
              }
            : option,
        ),
      };
    case "catalog.dimension.activated":
      return {
        ...state,
        status: "active",
      };
    case "catalog.dimension.deprecated":
      return {
        ...state,
        status: "deprecated",
      };
    case "catalog.dimension.archived":
      return {
        ...state,
        status: "archived",
      };
    default:
      return assertNever(event);
  }
};

function requireCreatedDimension(state: DimensionState): void {
  assert(state.id !== null, "Dimension must be created first.");
}

// A snapshot recorded without applicability keeps what the Option already had.
function fromOptionSnapshot(
  snapshot: OptionSnapshot,
  currentAppliesWhen: OptionApplicabilityClause[] = [],
): DimensionOption {
  return {
    id: snapshot.optionId,
    code: snapshot.code,
    label: snapshot.label,
    displayOrder: snapshot.displayOrder,
    numericValue: snapshot.numericValue,
    status: snapshot.status,
    appliesWhen: snapshot.appliesWhen ?? currentAppliesWhen,
  };
}

function normalizeOptionApplicability(
  dimensionId: DimensionId | null,
  clauses: readonly OptionApplicabilityClause[],
): OptionApplicabilityClause[] {
  const normalized = clauses.map((clause) => {
    assert(clause.dimensionId !== dimensionId, "Option applicability cannot depend on the option's own dimension.");
    assert(clause.optionIds.length > 0, "Option applicability clauses must name at least one option.");

    return { dimensionId: clause.dimensionId, optionIds: toSortedUniqueList(clause.optionIds) };
  });

  ensureUniqueBy(
    normalized,
    (clause) => clause.dimensionId,
    "Option applicability must be unique per referenced dimension.",
  );

  return normalized.sort((left, right) => left.dimensionId.localeCompare(right.dimensionId));
}

function findOption(state: DimensionState, optionId: OptionId): DimensionOption {
  const option = state.options.find((existingOption) => existingOption.id === optionId);

  assert(option !== undefined, "Option does not exist on this dimension.");

  return option;
}

function assertOptionIsAsExpected(state: DimensionState, { optionId, expected }: ReviseOptionCommand): void {
  const option = state.options.find((existingOption) => existingOption.id === optionId);

  if (expected && option && !isAsExpected(option, expected)) {
    throw createEventStoreError("concurrency_conflict", "This option changed since it was read.");
  }
}

function isAsExpected(option: DimensionOption, expected: ExpectedOption): boolean {
  // An older event may lack the number, or the label, which the read model then has from elsewhere.
  return (
    option.code.trim() === expected.code.trim() &&
    (option.numericValue ?? null) === expected.numericValue &&
    (option.label === undefined || labelKey(option.label) === labelKey(expected.label)) &&
    applicabilityKey(option.appliesWhen) === applicabilityKey(expected.appliesWhen)
  );
}

function labelKey(label: LocalizedTextMap): string {
  return JSON.stringify(Object.entries(coerceLocalizedTextMap(label).values).sort(byFirst));
}

function applicabilityKey(clauses: readonly OptionApplicabilityClause[]): string {
  return JSON.stringify(
    clauses.map((clause) => [clause.dimensionId, toSortedUniqueList(clause.optionIds)] as const).sort(byFirst),
  );
}

function byFirst([left]: readonly [string, unknown], [right]: readonly [string, unknown]): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function sortOptions(options: readonly DimensionOption[]): DimensionOption[] {
  return [...options].sort((left, right) => left.displayOrder - right.displayOrder);
}

function assertValueKind(valueKind: string): asserts valueKind is DimensionValueKind {
  assert(
    valueKind === "unordered" || valueKind === "ordered" || valueKind === "numeric",
    "Dimension value kind must be unordered, ordered, or numeric.",
  );
}

function assertOptionMatching(
  valueKind: DimensionValueKind,
  optionMatching: string,
): asserts optionMatching is DimensionOptionMatching {
  assert(
    optionMatching === "exact" || optionMatching === "or-better",
    "Dimension option matching must be exact or or-better.",
  );
  assert(
    optionMatching === "exact" || valueKind !== "unordered",
    "Or-better option matching requires an ordered or numeric dimension.",
  );
}

function assertNumericValueIsPresentForNumericDimension(
  valueKind: DimensionValueKind,
  numericValue: number | null,
): void {
  if (valueKind !== "numeric") {
    return;
  }

  assert(numericValue !== null, "Numeric dimensions require numeric values for options.");
}

function assertNumericDimensionHasValues(valueKind: DimensionValueKind, options: readonly DimensionOption[]): void {
  if (valueKind !== "numeric") {
    return;
  }

  assert(
    options.every((option) => option.status !== "active" || option.numericValue !== null),
    "Numeric dimensions require numeric values for active options.",
  );
}
