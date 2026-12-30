import { describeParity } from "./native-parity/spec";

const documents = () => import("./native-parity/agent-documents");

describeParity(
  "the native host tells agents what the TypeScript API does",
  async () => (await import("./native-parity/agent-documents-subject")).agentDocuments,
  {
    documents: async () => (await documents()).answered,
    "callers behind proxies": async () => (await documents()).behindProxies,
    "what is left to the TypeScript API": async () => (await documents()).relayed,
    "a key that is not public": async () => (await documents()).privateKeys,
  },
);
