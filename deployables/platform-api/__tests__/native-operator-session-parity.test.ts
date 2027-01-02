import { describeParity } from "./native-parity/spec";

const session = () => import("./native-parity/operator-session");
const requests = () => import("./native-parity/operator-requests");
const setNames = () => import("./native-parity/operator-set-names");
const setProducts = () => import("./native-parity/operator-set-products");

describeParity(
  "the native host keeps the grant of the operators' extension as the TypeScript API does",
  async () => (await import("./native-parity/operator-session-subject")).operatorSession,
  {
    "every caller": async () => (await session()).everybody,
    "who may make a grant": async () => (await session()).makers,
    "where a change comes from, and how long ago its caller signed in": async () => (await session()).pages,
    "a grant from its beginning to its end": async () => (await session()).lives,
    "what is no grant": async () => (await session()).strangers,
    "a change with a body": async () => (await session()).bodies,
    "many at once": async () => (await session()).crowds,
    "a turn that does not come": async () => (await session()).waits,
    "a write that fails": async () => (await session()).failures,
    "how often one may ask": async () => (await session()).limits,
    "who asks what to look at": async () => (await requests()).askers,
    "what the extension is asked for": async () => (await requests()).turns,
    "what is not wanted any more": async () => (await requests()).stale,
    "whose grant it is": async () => (await requests()).owners,
    "a question whose answer is lost": async () => (await requests()).losses,
    "who sends sets, and what is a list of them": async () => (await setNames()).senders,
    "sets nobody asked for": async () => (await setNames()).lists,
    "what answers a request": async () => (await setNames()).answers,
    "sets that cannot be kept": async () => (await setNames()).unkept,
    "what is a part of a set's products": async () => (await setProducts()).parts,
    "products that are not there": async () => (await setProducts()).nothing,
    "which Items take a set's cards": async () => (await setProducts()).links,
    "which Items take cards with a rarity": async () => (await setProducts()).rarities,
    "which Items take the finishes of a card": async () => (await setProducts()).shared,
    "cards that cannot be kept": async () => (await setProducts()).unlinked,
    logs: async () => (await session()).logs,
  },
);
