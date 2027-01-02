import { describeParity } from "./native-parity/spec";

const corrections = () => import("./native-parity/inventory-slab-corrections");
const trouble = () => import("./native-parity/inventory-slab-correction-trouble");

/** The company, grade and certification number of a graded card, corrected, on databases of their own. */
describeParity(
  "the native host corrects the details of graded cards",
  async () => (await import("./native-parity/slab-correction-subject")).slabCorrection,
  {
    "every caller": async () => (await corrections()).callers,
    "corrections that are refused": async () => (await corrections()).refusals,
    "cards as they are": async () => (await corrections()).states,
    "cards with what they cost": async () => (await corrections()).moves,
    "a card that is corrected again": async () => (await corrections()).chains,
    "cards that are for sale": async () => (await corrections()).listings,
    "drafts that are made again": async () => (await corrections()).drafts,
    "a card that was just corrected": async () => (await corrections()).readAfterWrite,
    "cards on other channels": async () => (await trouble()).channels,
    "cards behind others": async () => (await trouble()).heldUp,
    "corrections that broke off": async () => (await trouble()).broken,
    "a host without a bucket": async () => (await trouble()).relayed,
    "everything stored": async () => (await trouble()).stored,
    "many at once": async () => (await trouble()).races,
  },
);
