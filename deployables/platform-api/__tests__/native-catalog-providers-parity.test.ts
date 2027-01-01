import { describeParity } from "./native-parity/spec";

const readiness = () => import("./native-parity/catalog-readiness");
const overview = () => import("./native-parity/catalog-overview");
const attention = () => import("./native-parity/catalog-attention-queue");
const workbench = () => import("./native-parity/catalog-workbench");
const daily = () => import("./native-parity/catalog-daily");
const lists = () => import("./native-parity/catalog-daily-lists");
const imports = () => import("./native-parity/catalog-daily-imports");
const batches = () => import("./native-parity/catalog-batch-previews");
const confirms = () => import("./native-parity/catalog-batch-confirms");
const counts = () => import("./native-parity/catalog-counts");
const bought = () => import("./native-parity/catalog-counts-acquired");
const creation = () => import("./native-parity/catalog-creation");
const refresh = () => import("./native-parity/catalog-refresh");

describeParity(
  "the native host tells how the Catalog's providers stand",
  async () => (await import("./native-parity/catalog-providers-subject")).catalogProviders,
  {
    "one check for everybody": async () => (await readiness()).checkedOnce,
    "whatever Scrydex answers": async () => (await readiness()).answered,
    "what the settings and the versions say": async () => (await readiness()).stopped,
    "a check that cannot be kept": async () => (await readiness()).unkept,
    "where only the TypeScript API asks": async () => (await readiness()).leftAlone,
    "both pages of one check": async () => (await overview()).asked,
    "jobs on the page of all providers": async () => (await overview()).worked,
    "profiles and credits on the page of all providers": async () => (await overview()).kept,
    "what the page of all providers leaves to the TypeScript API": async () => (await overview()).odd,
    "what waits for an operator": async () => (await attention()).listed,
    "what waits, where it is not all there is": async () => (await attention()).oddly,
    "what waits, after a change": async () => (await attention()).readAfter,
    "two pages of the workbench": async () => (await workbench()).settingsPage,
    "two pages of one version": async () => (await workbench()).settingsOfAVersion,
    "a provider's page of the workbench": async () => (await workbench()).providersPage,
    "two pages without all of their parts": async () => (await workbench()).settingsWithout,
    "the daily page of the workbench": async () => (await daily()).dailyPage,
    "a promotion on the daily page": async () => (await daily()).dailyPromotion,
    "a sync on the daily page": async () => (await daily()).dailySync,
    "the daily page without all of its parts": async () => (await daily()).dailyWithout,
    "what is on the lists of the daily page": async () => (await lists()).dailyLists,
    "lists that only a provider can tell": async () => (await lists()).dailyListsLeft,
    "what an import of each provider would ask for": async () => (await imports()).dailyImports,
    "what an import that is paid for would ask for": async () => (await imports()).dailyPaidImports,
    "a batch of syncs before it is confirmed": async () => (await batches()).batchPreviews,
    "a batch of syncs, and what keeps it back": async () => (await batches()).batchGates,
    "a batch of syncs that is confirmed": async () => (await confirms()).batchConfirms,
    "a batch whose requests are paid for": async () => (await confirms()).paidConfirms,
    "a quote of counts": async () => (await counts()).quotedCounts,
    "a quote of counts, and what becomes of it": async () => (await counts()).retainedCounts,
    "a quote of counts that is paid for": async () => (await bought()).acquiredCounts,
    "counts that are paid for, and what Scrydex answers": async () => (await bought()).answeredCounts,
    "sets of many proposals": async () => (await creation()).creationRefused,
    "sets of many proposals, and what TCGdex says of them": async () => (await creation()).creationAsked,
    "sets of many proposals that TCGdex is late for": async () => (await creation()).creationLate,
    "what providers call the sets of many proposals": async () => (await creation()).creationSettled,
    "sets of many proposals while others make some": async () => (await creation()).creationHeld,
    "what each provider lists, asked for now": async () => (await refresh()).refreshed,
    "a provider that lists nothing, or not now": async () => (await refresh()).unrefreshed,
    "a provider that many ask for at once": async () => (await refresh()).refreshedAtOnce,
  },
);
