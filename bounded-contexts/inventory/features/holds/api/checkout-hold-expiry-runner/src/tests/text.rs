//! The TypeScript this crate follows. Where one of these texts changes, so may what belongs here.
const HOLDS: &str = include_str!("../../../runtime.ts");
const QUERIES: &str = include_str!("../../../../read-model/queries.ts");
const DOMAIN: &str = include_str!("../../../../domain/domain.ts");
const JOBS: &str = include_str!("../../../../../../support/runtime-support/worker-jobs.ts");
const ATTEMPT: &str = include_str!("../../../../../../support/runtime-support/mutation-attempt.ts");

#[test]
fn the_rules_are_the_incumbent_text() {
    // Each is from its first mark up to its second.
    let pins = [
        (
            HOLDS,
            "const CHECKOUT_HOLD_SWEEP_BUDGET_MS = ",
            "\n",
            0x423a_c68e_e41d_142b,
        ),
        (
            HOLDS,
            "const lapsedCheckoutHoldOwner = async",
            "\n  };\n",
            0xae45_cb8b_f69d_3f98,
        ),
        (
            HOLDS,
            "const endLapsedCheckoutHold = async",
            "\n  };\n",
            0x0495_4e04_d628_e1bc,
        ),
        (
            HOLDS,
            "const expireCheckoutHold = ",
            "\n    });\n",
            0xe6b6_7735_3538_2ca9,
        ),
        (
            HOLDS,
            "    sweepDueCheckoutHolds: async (params, context)",
            "\n    },\n",
            0x0da9_b8ef_f0e4_0ef2,
        ),
        (
            HOLDS,
            "function sweepProblemOf(",
            "\n}\n",
            0xa21b_3715_5bb6_fe25,
        ),
        (
            QUERIES,
            "export async function listDueInventoryCheckoutHolds(",
            "\n}\n",
            0x5737_3321_7250_519e,
        ),
        (
            DOMAIN,
            "    case \"ExpireInventoryHold\":",
            "\n      ];\n",
            0xfed7_17c3_3598_f882,
        ),
        (
            DOMAIN,
            "export const evolveInventoryHold",
            "\n};\n",
            0xb699_2238_6c99_7f0b,
        ),
        (
            JOBS,
            "const SYSTEM_CONTEXT = ",
            "\n};\n",
            0xa2a2_28da_8eb2_225b,
        ),
        (
            JOBS,
            "export function createInventoryCheckoutHoldExpiryRunners(",
            "\n}\n",
            0xabe2_36d8_5e18_7f36,
        ),
        (
            ATTEMPT,
            "export function withInventoryMutationTargetAccount(",
            "\n}\n",
            0x165e_83c2_b514_023a,
        ),
    ];
    let moved = pins.iter().filter_map(|&(text, from, to, pin)| {
        let text = text.replace('\r', "");
        let start = text.find(from).expect(from);
        let end = start + text[start..].find(to).expect(from);
        let hash = text[start..end]
            .bytes()
            .fold(0xcbf2_9ce4_8422_2325_u64, |hash, byte| {
                (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
            });
        (hash != pin).then(|| format!("{from}|{hash:#018x}"))
    });
    assert_eq!(moved.collect::<Vec<_>>(), Vec::<String>::new());
}
