import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createPassthroughDomainEventCodec } from "@chase-sets/event-core/codec";
import {
  decideRepricingPolicy,
  evolveRepricingPolicy,
  initialRepricingPolicyState,
  RepricingPolicyValidationError,
  repricingPolicyScopeSpecificity,
  type CreateRepricingPolicyCommand,
  type RepricingAnchor,
  type RepricingPolicyEvent,
  type RepricingPolicyState,
  type RepricingRule,
} from "./domain";
import { parseRepricingPolicyState } from "./configuration-state";
import { REPRICING_POLICY_RULE_CAP } from "./policy-bounds";
import { hashRepricingDryRunBody, validateRepricingDryRunBody } from "../../repricing-engine/api/dry-run";
import { dryRunBody } from "../../repricing-engine/tests/dry-run-fixture";

function fold(state: RepricingPolicyState, events: readonly RepricingPolicyEvent[]): RepricingPolicyState {
  return events.reduce(evolveRepricingPolicy, state);
}

const defaultRule: RepricingRule = {
  conditions: [],
  directive: {
    currencyCode: "USD",
    anchorChain: [{ source: "market-estimate" }],
    offset: { mode: "percent", percent: -2 },
    floor: { mode: "absolute", amount: "5.00" },
    ceiling: { mode: "absolute", amount: "500.00" },
    tolerance: { mode: "percent", percent: 3 },
    rounding: { mode: "none" },
    maxMovePercent: 15,
    terminal: { kind: "hold" },
  },
};

const gradedRule: RepricingRule = {
  conditions: [{ type: "item-grading", grading: "graded" }],
  directive: {
    currencyCode: "USD",
    anchorChain: [{ source: "lowest-competing-ask" }, { source: "market-estimate" }],
    offset: { mode: "absolute", amount: "-1.00" },
    floor: { mode: "cost-basis-plus-margin", marginPercent: 20, absoluteFallbackAmount: "10.00" },
    ceiling: null,
    tolerance: { mode: "absolute", amount: "0.50" },
    rounding: { mode: "charm" },
    maxMovePercent: null,
    terminal: { kind: "pause", reason: "no ground anchor available" },
  },
};

const createCommand = {
  type: "CreateRepricingPolicy",
  policyId: "rpp_test" as never,
  accountId: "acc_seller" as never,
  name: "Singles floor+margin",
  scope: { kind: "all-listings" },
  rules: [gradedRule, defaultRule],
  maxChangesPerDay: 50,
  createdAt: "2026-07-11T00:00:00.000Z",
} satisfies CreateRepricingPolicyCommand;

describe("RepricingPolicy lifecycle", () => {
  it("pins existing recorded fixture bytes and dry-run hashes without guardrails", () => {
    const recorded = decideRepricingPolicy(initialRepricingPolicyState, createCommand).reduce(
      evolveRepricingPolicy,
      initialRepricingPolicyState,
    );
    const validated = validateRepricingDryRunBody(dryRunBody, "acc_synthetic");
    for (const rule of [...recorded.rules, ...validated.rules]) expect(rule.directive).not.toHaveProperty("guardrails");
    expect({
      recordedRules: createHash("sha256").update(JSON.stringify(recorded.rules)).digest("hex"),
      dryRunBytes: createHash("sha256").update(JSON.stringify(validated)).digest("hex"),
      dryRunHash: hashRepricingDryRunBody(validated),
    }).toMatchInlineSnapshot(`
      {
        "dryRunBytes": "5d9c3ecb68fbdcd15ceef20e30a1526222fa6779d3df6d6f7823b6b572d6462c",
        "dryRunHash": "9cf72e7a1aa37c3c06a92f8cebecb153ee4ac8b14d45e1e78b5d11723a38683d",
        "recordedRules": "75338762d285fe1c6cf32125a191db843d92458a25e44c5552370b2bbecbc35a",
      }
    `);
  });
  it("domain validation details tag existing assertions without tagging TypeErrors or assertNever", () => {
    expect(() => decideRepricingPolicy(initialRepricingPolicyState, { ...createCommand, rules: [] })).toThrow(
      RepricingPolicyValidationError,
    );
    expect(() => decideRepricingPolicy(initialRepricingPolicyState, { ...createCommand, rules: [] })).toThrow(
      "A repricing policy must define at least one rule.",
    );
    for (const command of [
      { ...createCommand, rules: undefined },
      { ...createCommand, scope: { kind: "synthetic-internal-sentinel" } },
    ]) {
      let caught: unknown;
      try {
        decideRepricingPolicy(initialRepricingPolicyState, command as unknown as CreateRepricingPolicyCommand);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught).not.toBeInstanceOf(RepricingPolicyValidationError);
    }
    const created = fold(
      initialRepricingPolicyState,
      decideRepricingPolicy(initialRepricingPolicyState, createCommand),
    );
    expect(() =>
      decideRepricingPolicy(
        { ...created, status: "deleted" },
        { type: "ResumeRepricingPolicy", resumedAt: "2026-01-01" },
      ),
    ).toThrow(RepricingPolicyValidationError);
  });
  it("creates a policy with normalized fields", () => {
    const events = decideRepricingPolicy(initialRepricingPolicyState, createCommand);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      type: "pricing.repricing-policy.created",
      data: { policyId: "rpp_test", accountId: "acc_seller", name: "Singles floor+margin", maxChangesPerDay: 50 },
    });

    const state = fold(initialRepricingPolicyState, events);
    expect(state.status).toBe("active");
    expect(state.rules).toHaveLength(2);
    expect(state.scope).toEqual({ kind: "all-listings" });
  });

  it("rejects creating a policy twice", () => {
    const created = fold(
      initialRepricingPolicyState,
      decideRepricingPolicy(initialRepricingPolicyState, createCommand),
    );
    expect(() => decideRepricingPolicy(created, createCommand)).toThrow("already been created");
  });

  it("rejects revising a policy that has not been created", () => {
    expect(() =>
      decideRepricingPolicy(initialRepricingPolicyState, {
        type: "ReviseRepricingPolicy",
        name: "x",
        scope: { kind: "all-listings" },
        rules: [defaultRule],
        maxChangesPerDay: 5,
        revisedAt: "2026-07-11T00:00:00.000Z",
      }),
    ).toThrow("has not been created");
  });

  it("revises scope, rules, and budget, recording a new event", () => {
    const created = fold(
      initialRepricingPolicyState,
      decideRepricingPolicy(initialRepricingPolicyState, createCommand),
    );
    const revised = decideRepricingPolicy(created, {
      type: "ReviseRepricingPolicy",
      name: "Singles floor+margin v2",
      scope: { kind: "listing-set", listingIds: ["lst_1", "lst_2"] },
      rules: [defaultRule],
      maxChangesPerDay: 10,
      revisedAt: "2026-07-12T00:00:00.000Z",
    });
    expect(revised).toHaveLength(1);
    expect(revised[0]?.type).toBe("pricing.repricing-policy.revised");

    const state = fold(created, revised);
    expect(state.scope).toEqual({ kind: "listing-set", listingIds: ["lst_1", "lst_2"] });
    expect(state.maxChangesPerDay).toBe(10);
    expect(state.updatedAt).toBe("2026-07-12T00:00:00.000Z");
  });

  it("suppresses a no-op revision (unchanged body)", () => {
    const created = fold(
      initialRepricingPolicyState,
      decideRepricingPolicy(initialRepricingPolicyState, createCommand),
    );
    const revised = decideRepricingPolicy(created, {
      type: "ReviseRepricingPolicy",
      name: createCommand.name,
      scope: createCommand.scope,
      excludedListingIds: [],
      rules: createCommand.rules,
      maxChangesPerDay: createCommand.maxChangesPerDay,
      revisedAt: "2026-07-12T00:00:00.000Z",
    });
    expect(revised).toEqual([]);
  });

  it("pauses an active policy and is idempotent when already paused", () => {
    const created = fold(
      initialRepricingPolicyState,
      decideRepricingPolicy(initialRepricingPolicyState, createCommand),
    );
    const pausedEvents = decideRepricingPolicy(created, {
      type: "PauseRepricingPolicy",
      pausedAt: "2026-07-12T00:00:00.000Z",
    });
    expect(pausedEvents).toHaveLength(1);
    const paused = fold(created, pausedEvents);
    expect(paused.status).toBe("paused");

    expect(
      decideRepricingPolicy(paused, { type: "PauseRepricingPolicy", pausedAt: "2026-07-13T00:00:00.000Z" }),
    ).toEqual([]);
  });

  it("resumes a paused policy and is idempotent when already active", () => {
    const created = fold(
      initialRepricingPolicyState,
      decideRepricingPolicy(initialRepricingPolicyState, createCommand),
    );
    expect(
      decideRepricingPolicy(created, { type: "ResumeRepricingPolicy", resumedAt: "2026-07-12T00:00:00.000Z" }),
    ).toEqual([]);

    const paused = fold(
      created,
      decideRepricingPolicy(created, { type: "PauseRepricingPolicy", pausedAt: "2026-07-12T00:00:00.000Z" }),
    );
    const resumedEvents = decideRepricingPolicy(paused, {
      type: "ResumeRepricingPolicy",
      resumedAt: "2026-07-13T00:00:00.000Z",
    });
    expect(resumedEvents).toHaveLength(1);
    expect(fold(paused, resumedEvents).status).toBe("active");
  });

  it("deletes a policy terminally and rejects further lifecycle commands", () => {
    const created = fold(
      initialRepricingPolicyState,
      decideRepricingPolicy(initialRepricingPolicyState, createCommand),
    );
    const deletedEvents = decideRepricingPolicy(created, {
      type: "DeleteRepricingPolicy",
      deletedAt: "2026-07-12T00:00:00.000Z",
    });
    expect(deletedEvents).toHaveLength(1);
    const deleted = fold(created, deletedEvents);
    expect(deleted.status).toBe("deleted");

    // Idempotent re-delete.
    expect(
      decideRepricingPolicy(deleted, { type: "DeleteRepricingPolicy", deletedAt: "2026-07-13T00:00:00.000Z" }),
    ).toEqual([]);

    expect(() =>
      decideRepricingPolicy(deleted, {
        type: "ReviseRepricingPolicy",
        name: "x",
        scope: { kind: "all-listings" },
        rules: [defaultRule],
        maxChangesPerDay: 5,
        revisedAt: "2026-07-13T00:00:00.000Z",
      }),
    ).toThrow("deleted repricing policy cannot be revised");
    expect(() =>
      decideRepricingPolicy(deleted, { type: "PauseRepricingPolicy", pausedAt: "2026-07-13T00:00:00.000Z" }),
    ).toThrow("deleted repricing policy cannot be paused");
    expect(() =>
      decideRepricingPolicy(deleted, { type: "ResumeRepricingPolicy", resumedAt: "2026-07-13T00:00:00.000Z" }),
    ).toThrow("deleted repricing policy cannot be resumed");
  });
});

describe("RepricingPolicy scope precedence", () => {
  it("ranks listing-set as most specific and all-listings as least specific", () => {
    expect(repricingPolicyScopeSpecificity({ kind: "all-listings" })).toBe(0);
    expect(repricingPolicyScopeSpecificity({ kind: "catalog-filter", categoryIds: ["cat_a"] })).toBe(1);
    expect(repricingPolicyScopeSpecificity({ kind: "listing-set", listingIds: ["lst_1"] })).toBe(2);
  });
});

describe("RepricingPolicy any-mode band", () => {
  const bandMessage = "Any-mode anchor requires a market-estimate band with minPercentOfGround between 50 and 100.";
  const misplacedMessage = "Anchor bands are only allowed on lowest-competing-ask with strata any.";
  const band = { ground: "market-estimate", minPercentOfGround: 90 } as const;
  function commandWith(anchor: RepricingAnchor): CreateRepricingPolicyCommand {
    return {
      ...createCommand,
      rules: [{ ...defaultRule, directive: { ...defaultRule.directive, anchorChain: [anchor] } }],
    };
  }

  it.each([50, 90, 90.001, 100])("round-trips create and revise at %s percent", (minPercentOfGround) => {
    const command = commandWith({
      source: "lowest-competing-ask",
      strata: "any",
      band: { ...band, minPercentOfGround },
    });
    const codec = createPassthroughDomainEventCodec<RepricingPolicyEvent>();
    const events = decideRepricingPolicy(initialRepricingPolicyState, command);
    const created = fold(
      initialRepricingPolicyState,
      events.map((event) => codec.decode(codec.encode(event))),
    );
    expect(created.rules).toEqual(command.rules);
    const revised = decideRepricingPolicy(created, {
      ...command,
      type: "ReviseRepricingPolicy",
      name: "Revised any-mode policy",
      revisedAt: "2026-07-12T00:00:00.000Z",
    });
    expect(revised).toHaveLength(1);
    expect(
      fold(
        created,
        revised.map((event) => codec.decode(codec.encode(event))),
      ).rules,
    ).toEqual(command.rules);
  });

  it.each([49.99, 100.01, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])(
    "rejects out-of-bounds or non-finite percent %s in create and revise",
    (minPercentOfGround) => {
      const command = commandWith({
        source: "lowest-competing-ask",
        strata: "any",
        band: { ...band, minPercentOfGround },
      });
      const created = fold(
        initialRepricingPolicyState,
        decideRepricingPolicy(initialRepricingPolicyState, createCommand),
      );
      expect(() => decideRepricingPolicy(initialRepricingPolicyState, command)).toThrow(bandMessage);
      expect(() =>
        decideRepricingPolicy(created, {
          ...command,
          type: "ReviseRepricingPolicy",
          revisedAt: "2026-07-12T00:00:00.000Z",
        }),
      ).toThrow(bandMessage);
    },
  );

  it.each([
    [{ source: "lowest-competing-ask", strata: "any" }, bandMessage],
    [{ source: "lowest-competing-ask", strata: "any", band: null }, bandMessage],
    [{ source: "lowest-competing-ask", strata: "any", band: {} }, bandMessage],
    [{ source: "lowest-competing-ask", strata: "any", band: { ...band, minPercentOfGround: "90" } }, bandMessage],
    [{ source: "lowest-competing-ask", strata: "any", band: { ...band, ground: "last-sold" } }, bandMessage],
    [{ source: "lowest-competing-ask", strata: "hard", band }, misplacedMessage],
    [{ source: "lowest-competing-ask", band }, misplacedMessage],
    [{ source: "market-estimate", band }, misplacedMessage],
    [{ source: "comp-percentile", percentile: 50, band }, misplacedMessage],
    [{ source: "last-sold", band }, misplacedMessage],
    [
      { source: "comp-percentile", percentile: 50, strata: "any" },
      "Only lowest-competing-ask anchors support strata hard or any.",
    ],
    [
      { source: "lowest-competing-ask", strata: "derived" },
      "Only lowest-competing-ask anchors support strata hard or any.",
    ],
  ])("rejects malformed authored anchor %j with a stable message", (input, message) => {
    const anchor: RepricingAnchor = JSON.parse(JSON.stringify(input));
    const command = commandWith(anchor);
    const created = fold(
      initialRepricingPolicyState,
      decideRepricingPolicy(initialRepricingPolicyState, createCommand),
    );
    expect(() => decideRepricingPolicy(initialRepricingPolicyState, command)).toThrow(message);
    expect(() =>
      decideRepricingPolicy(created, {
        ...command,
        type: "ReviseRepricingPolicy",
        revisedAt: "2026-07-12T00:00:00.000Z",
      }),
    ).toThrow(message);
  });

  it("decodes old events without adding strata or a band and accepts explicit hard", () => {
    const codec = createPassthroughDomainEventCodec<RepricingPolicyEvent>();
    const oldEvents = decideRepricingPolicy(initialRepricingPolicyState, createCommand);
    const decoded = oldEvents.map((event) => codec.decode(codec.encode(event)));
    expect(JSON.stringify(decoded)).toBe(JSON.stringify(oldEvents));
    expect(fold(initialRepricingPolicyState, decoded).rules).toEqual(createCommand.rules);
    const hard = commandWith({ source: "lowest-competing-ask", strata: "hard" });
    expect(fold(initialRepricingPolicyState, decideRepricingPolicy(initialRepricingPolicyState, hard)).rules).toEqual(
      hard.rules,
    );
  });
});

describe("RepricingPolicy validation matrix", () => {
  function createWith(overrides: Partial<CreateRepricingPolicyCommand>): () => unknown {
    return () => decideRepricingPolicy(initialRepricingPolicyState, { ...createCommand, ...overrides });
  }

  it("normalizer output preservation", () => {
    const events = decideRepricingPolicy(initialRepricingPolicyState, {
      ...createCommand,
      rules: [
        {
          ...defaultRule,
          directive: {
            ...defaultRule.directive,
            floor: { mode: "absolute", amount: "  1.5  " },
            ceiling: { mode: "absolute", amount: "0002.5" },
          },
        },
      ],
    });

    expect(events[0]).toMatchObject({
      data: {
        rules: [
          {
            directive: {
              floor: { amount: "1.5" },
              ceiling: { amount: "0002.5" },
            },
          },
        ],
      },
    });
    expect(
      createWith({
        rules: [
          {
            ...defaultRule,
            directive: {
              ...defaultRule.directive,
              ceiling: { mode: "absolute", amount: "9999999999.99" },
            },
          },
        ],
      })(),
    ).toBeTruthy();
  });

  it("normalizer range rejection", () => {
    for (const amount of ["10000000000.00", "-1.00", "1e2", "1.005"]) {
      expect(
        createWith({
          rules: [{ ...defaultRule, directive: { ...defaultRule.directive, floor: { mode: "absolute", amount } } }],
        }),
      ).toThrow("Floor amount must be a valid decimal amount.");
    }
  });

  it("normalizer zero matrix", () => {
    expect(
      createWith({
        rules: [
          {
            ...defaultRule,
            directive: { ...defaultRule.directive, floor: { mode: "absolute", amount: "0.00" } },
          },
        ],
      }),
    ).toThrow("Floor amount must be greater than zero.");
  });

  function absoluteOffsetRule(amount: string): RepricingRule {
    return { ...defaultRule, directive: { ...defaultRule.directive, offset: { mode: "absolute", amount } } };
  }

  it.each(["10000000000.00", "-10000000000.00"])("rejects absolute offset %s beyond the money range", (amount) => {
    const create = createWith({ rules: [absoluteOffsetRule(amount)] });
    expect(create).toThrow(RepricingPolicyValidationError);
    expect(create).toThrow("Offset amount must be a valid signed decimal amount.");
  });

  it("absolute offset output preservation", () => {
    for (const [amount, emitted] of [
      ["9999999999.99", "9999999999.99"],
      ["-9999999999.99", "-9999999999.99"],
      ["-0", "-0"],
      ["0", "0"],
      ["  -1.5  ", "-1.5"],
      ["-0002.5", "-0002.5"],
    ] as const) {
      const events = decideRepricingPolicy(initialRepricingPolicyState, {
        ...createCommand,
        rules: [absoluteOffsetRule(amount)],
      });
      expect(events[0]).toMatchObject({
        data: { rules: [{ directive: { offset: { mode: "absolute", amount: emitted } } }] },
      });
    }
  });

  it("absolute offset syntax rejection", () => {
    for (const amount of ["1e2", "-1.005", "+1", "--1", "- 1", "-"]) {
      const create = createWith({ rules: [absoluteOffsetRule(amount)] });
      expect(create).toThrow(RepricingPolicyValidationError);
      expect(create).toThrow("Offset amount must be a valid signed decimal amount.");
    }
  });

  it("rejects a blank name", () => {
    expect(createWith({ name: "   " })).toThrow("must not be blank");
  });

  it("reads an unknown stored grading without accepting it on a new or revised policy", () => {
    const state = fold(initialRepricingPolicyState, decideRepricingPolicy(initialRepricingPolicyState, createCommand));
    const unknown: RepricingRule = { ...gradedRule, conditions: [{ type: "item-grading", grading: "other" as never }] };
    const rules = [unknown, defaultRule];
    expect(parseRepricingPolicyState({ ...state, rules }).rules).toEqual(rules);
    const dryRun = { ...createCommand, rules };
    expect(validateRepricingDryRunBody(dryRun, "acc_seller", "stored").rules).toEqual(rules);
    expect(() => validateRepricingDryRunBody(dryRun, "acc_seller")).toThrow("Choose a valid item form.");
    expect(createWith({ rules })).toThrow("Choose a valid item form.");
    expect(() =>
      decideRepricingPolicy(state, {
        ...createCommand,
        type: "ReviseRepricingPolicy",
        rules,
        revisedAt: createCommand.createdAt,
      }),
    ).toThrow("Choose a valid item form.");
  });

  it("rejects an empty rule pipeline", () => {
    expect(createWith({ rules: [] })).toThrow("at least one rule");
  });

  it("rejects a rule pipeline exceeding the cap", () => {
    const tooMany: RepricingRule[] = Array.from({ length: REPRICING_POLICY_RULE_CAP }, () => ({
      conditions: [{ type: "quantity-at-least", quantity: 1 }],
      directive: defaultRule.directive,
    }));
    tooMany.push(defaultRule);
    expect(createWith({ rules: tooMany })).toThrow(`cannot define more than ${REPRICING_POLICY_RULE_CAP} rules`);
  });

  it("accepts a rule pipeline exactly at the cap", () => {
    const atCap: RepricingRule[] = Array.from({ length: REPRICING_POLICY_RULE_CAP - 1 }, () => ({
      conditions: [{ type: "quantity-at-least", quantity: 1 }],
      directive: defaultRule.directive,
    }));
    atCap.push(defaultRule);
    expect(createWith({ rules: atCap })()).toBeTruthy();
  });

  it("rejects a non-default final rule (missing trailing catch-all)", () => {
    expect(createWith({ rules: [gradedRule] })).toThrow("must be the unconditional default rule");
  });

  it("rejects a non-final rule with no conditions", () => {
    expect(createWith({ rules: [defaultRule, defaultRule] })).toThrow("may be unconditional");
  });

  it("rejects an empty anchor chain", () => {
    expect(
      createWith({
        rules: [{ ...defaultRule, directive: { ...defaultRule.directive, anchorChain: [] } }],
      }),
    ).toThrow("at least one anchor");
  });

  it("rejects an out-of-range comp-percentile", () => {
    expect(
      createWith({
        rules: [
          {
            ...defaultRule,
            directive: { ...defaultRule.directive, anchorChain: [{ source: "comp-percentile", percentile: 100 }] },
          },
        ],
      }),
    ).toThrow("comp-percentile anchor percentile");
  });

  it("rejects a non-positive absolute floor", () => {
    expect(
      createWith({
        rules: [
          { ...defaultRule, directive: { ...defaultRule.directive, floor: { mode: "absolute", amount: "0.00" } } },
        ],
      }),
    ).toThrow("greater than zero");
  });

  it("rejects a negative cost-basis margin percent", () => {
    expect(
      createWith({
        rules: [
          {
            ...defaultRule,
            directive: {
              ...defaultRule.directive,
              floor: { mode: "cost-basis-plus-margin", marginPercent: -5, absoluteFallbackAmount: "5.00" },
            },
          },
        ],
      }),
    ).toThrow("zero or greater");
  });

  it("rejects a floor that is not less than the ceiling", () => {
    expect(
      createWith({
        rules: [
          {
            ...defaultRule,
            directive: {
              ...defaultRule.directive,
              floor: { mode: "absolute", amount: "50.00" },
              ceiling: { mode: "absolute", amount: "50.00" },
            },
          },
        ],
      }),
    ).toThrow("floor must be less than its ceiling");
  });

  it("rejects a cost-basis floor fallback that is not less than an absolute ceiling", () => {
    expect(
      createWith({
        rules: [
          {
            ...defaultRule,
            directive: {
              ...defaultRule.directive,
              floor: { mode: "cost-basis-plus-margin", marginPercent: 10, absoluteFallbackAmount: "100.00" },
              ceiling: { mode: "absolute", amount: "50.00" },
            },
          },
        ],
      }),
    ).toThrow("absolute fallback must be less than its ceiling");
  });

  it("rejects a negative tolerance percent", () => {
    expect(
      createWith({
        rules: [
          { ...defaultRule, directive: { ...defaultRule.directive, tolerance: { mode: "percent", percent: -1 } } },
        ],
      }),
    ).toThrow("zero or greater");
  });

  function absoluteToleranceRule(amount: string): RepricingRule {
    return { ...defaultRule, directive: { ...defaultRule.directive, tolerance: { mode: "absolute", amount } } };
  }

  it("rejects an over-max absolute tolerance on create and revise with the site error", () => {
    const rules = [absoluteToleranceRule("10000000000.00")];
    const create = createWith({ rules });
    expect(create).toThrow(RepricingPolicyValidationError);
    expect(create).toThrow("Tolerance amount must be a valid non-negative decimal amount.");

    const created = fold(
      initialRepricingPolicyState,
      decideRepricingPolicy(initialRepricingPolicyState, createCommand),
    );
    expect(() =>
      decideRepricingPolicy(created, {
        type: "ReviseRepricingPolicy",
        name: "Revised policy",
        scope: { kind: "all-listings" },
        rules,
        maxChangesPerDay: 50,
        revisedAt: "2026-07-12T00:00:00.000Z",
      }),
    ).toThrow(RepricingPolicyValidationError);
    expect(() =>
      decideRepricingPolicy(created, {
        type: "ReviseRepricingPolicy",
        name: "Revised policy",
        scope: { kind: "all-listings" },
        rules,
        maxChangesPerDay: 50,
        revisedAt: "2026-07-12T00:00:00.000Z",
      }),
    ).toThrow("Tolerance amount must be a valid non-negative decimal amount.");
  });

  it("accepts in-range absolute tolerances and preserves trimmed authored output", () => {
    for (const [amount, emitted] of [
      ["9999999999.99", "9999999999.99"],
      ["0", "0"],
      ["0.00", "0.00"],
      ["  1.5  ", "1.5"],
      ["0002.5", "0002.5"],
    ] as const) {
      const events = decideRepricingPolicy(initialRepricingPolicyState, {
        ...createCommand,
        rules: [absoluteToleranceRule(amount)],
      });
      expect(events[0]).toMatchObject({
        data: { rules: [{ directive: { tolerance: { mode: "absolute", amount: emitted } } }] },
      });
    }
  });

  it("rejects invalid absolute tolerance syntax with the site error", () => {
    for (const amount of ["-1", "-0", "1.005", "1e2", "+1", ""]) {
      const create = createWith({ rules: [absoluteToleranceRule(amount)] });
      expect(create).toThrow(RepricingPolicyValidationError);
      expect(create).toThrow("Tolerance amount must be a valid non-negative decimal amount.");
    }
  });

  it("rejects a max move percent of zero", () => {
    expect(
      createWith({
        rules: [{ ...defaultRule, directive: { ...defaultRule.directive, maxMovePercent: 0 } }],
      }),
    ).toThrow("max move percent must be greater than zero");
  });

  it("rejects a max move percent above the cap", () => {
    expect(
      createWith({
        rules: [{ ...defaultRule, directive: { ...defaultRule.directive, maxMovePercent: 150 } }],
      }),
    ).toThrow("at most 100");
  });

  it("rejects a pause terminal with a blank reason", () => {
    expect(
      createWith({
        rules: [{ ...defaultRule, directive: { ...defaultRule.directive, terminal: { kind: "pause", reason: "  " } } }],
      }),
    ).toThrow("non-empty reason");
  });

  it("rejects a fallback-price terminal below the rule's floor", () => {
    expect(
      createWith({
        rules: [
          {
            ...defaultRule,
            directive: {
              ...defaultRule.directive,
              floor: { mode: "absolute", amount: "10.00" },
              terminal: { kind: "fallback-price", amount: "5.00" },
            },
          },
        ],
      }),
    ).toThrow("must not be below the rule's floor");
  });

  it("rejects an invalid schedule-window time format", () => {
    expect(
      createWith({
        rules: [
          {
            ...defaultRule,
            conditions: [{ type: "schedule-window", daysOfWeek: [1, 2], startTime: "9:00", endTime: "17:00" }],
          },
        ],
      }),
    ).toThrow("start time must be HH:MM");
  });

  it("rejects a catalog-filter scope with no categories", () => {
    expect(createWith({ scope: { kind: "catalog-filter", categoryIds: [] } })).toThrow("at least one entry");
  });

  it("rejects a listing-set scope with no listings", () => {
    expect(createWith({ scope: { kind: "listing-set", listingIds: [] } })).toThrow("at least one entry");
  });

  it("rejects a max-changes-per-day of zero", () => {
    expect(createWith({ maxChangesPerDay: 0 })).toThrow("whole number between");
  });

  it("rejects a max-changes-per-day above the cap", () => {
    expect(createWith({ maxChangesPerDay: 10_000 })).toThrow("whole number between");
  });

  it("deduplicates excluded listing ids", () => {
    const events = decideRepricingPolicy(initialRepricingPolicyState, {
      ...createCommand,
      excludedListingIds: ["lst_9", "lst_9", "lst_1"],
    });
    expect(events[0]?.data).toMatchObject({ excludedListingIds: ["lst_1", "lst_9"] });
  });
});
