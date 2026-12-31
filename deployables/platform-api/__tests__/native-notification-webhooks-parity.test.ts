import { describeParity } from "./native-parity/spec";

const webhooks = () => import("./native-parity/notification-webhooks");

describeParity(
  "the native host takes what providers tell of our emails and messages",
  async () => (await import("./native-parity/notification-webhooks-subject")).notificationWebhooks,
  {
    "events of an email": async () => (await webhooks()).emails,
    "what is not from Amazon SNS": async () => (await webhooks()).strangers,
    "a subscription": async () => (await webhooks()).subscriptions,
    "the one topic that is heard": async () => (await webhooks()).topics,
    "failures that are ours": async () => (await webhooks()).ours,
    "events of a message": async () => (await webhooks()).messages,
    "the address Twilio signs": async () => (await webhooks()).addresses,
    "one event more than once": async () => (await webhooks()).repeated,
    "a host that dies": async () => (await webhooks()).struck,
    "where Twilio sends nothing": async () => (await webhooks()).silent,
    "what is left to the TypeScript API": async () => (await webhooks()).relayed,
    "everything stored": async () => (await webhooks()).stored,
    logs: async () => (await webhooks()).logs,
  },
);
