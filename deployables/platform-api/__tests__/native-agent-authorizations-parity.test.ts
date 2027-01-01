import { describeParity } from "./native-parity/spec";

const access = () => import("./native-parity/agent-authorizations");
const oauth = () => import("./native-parity/agent-oauth");
const endings = () => import("./native-parity/agent-endings");
const codes = () => import("./native-parity/agent-codes");

describeParity(
  "the native host lets agents in and tells and sets what they may do as the TypeScript API does",
  async () => (await import("./native-parity/agent-authorizations-subject")).agentAuthorizations,
  {
    "a client that registers": async () => (await oauth()).registrations,
    "a client that asks": async () => (await oauth()).wishes,
    "what a person is shown": async () => (await oauth()).consents,
    "what a person decides": async () => (await oauth()).decisions,
    "tokens that are renewed": async () => (await oauth()).renewals,
    "too many requests": async () => (await oauth()).limits,
    "every caller": async () => (await access()).everybody,
    "whose grant it is": async () => (await access()).owners,
    "what an agent did": async () => (await access()).activity,
    "a mandate that is set": async () => (await access()).mandates,
    "a webhook that is set": async () => (await access()).webhooks,
    "what was sent there": async () => (await access()).deliveries,
    "a grant that ends meanwhile": async () => (await access()).races,
    "a write that fails": async () => (await access()).failures,
    "what a token is good for": async () => (await access()).introspection,
    "an end before ends are recorded": async () => (await endings()).early,
    "how far the end of a grant is": async () => (await access()).revocations,
    "ends nobody may ask for": async () => (await endings()).refusals,
    "a grant that ends": async () => (await endings()).ends,
    "an end something is in the way of": async () => (await endings()).obstacles,
    "many ends at once": async () => (await endings()).crowds,
    "a host that dies while a grant ends": async () => (await endings()).deaths,
    "ends that cannot be read": async () => (await endings()).damages,
    "tokens for a code": async () => (await codes()).codes,
    "a code beside a proof": async () => (await codes()).proofs,
    "a code whose answer is lost": async () => (await codes()).codesLost,
    "a release that cannot be read": async () => (await access()).unreadable,
    "what is left to the TypeScript API": async () => (await access()).relayed,
    logs: async () => (await access()).logs,
  },
  {
    CHASE_SETS_MARKETPLACE_ORIGIN: "https://shop.example.test",
    CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_REGISTER_IP_MAX: "3",
    CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_AUTHORIZE_IP_MAX: "3",
    CHASE_SETS_RATE_LIMIT_AUTH_UCP_OAUTH_TOKEN_IP_MAX: "3",
  },
);
