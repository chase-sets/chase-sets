import { describeParity } from "./native-parity/spec";

const access = () => import("./native-parity/agent-authorizations");

describeParity(
  "the native host tells and sets what linked agents may do as the TypeScript API does",
  async () => (await import("./native-parity/agent-authorizations-subject")).agentAuthorizations,
  {
    "every caller": async () => (await access()).everybody,
    "whose grant it is": async () => (await access()).owners,
    "what an agent did": async () => (await access()).activity,
    "a mandate that is set": async () => (await access()).mandates,
    "a webhook that is set": async () => (await access()).webhooks,
    "what was sent there": async () => (await access()).deliveries,
    "a grant that ends meanwhile": async () => (await access()).races,
    "a write that fails": async () => (await access()).failures,
    "what a token is good for": async () => (await access()).introspection,
    "how far the end of a grant is": async () => (await access()).revocations,
    "what is left to the TypeScript API": async () => (await access()).relayed,
    logs: async () => (await access()).logs,
  },
);
