import { describeParity } from "./native-parity/spec";
import { woken } from "./native-parity/woken";

const reads = () => import("./native-parity/catalog-reads");
const changes = () => import("./native-parity/catalog-changes");
const authored = () => import("./native-parity/catalog-authored");
const setKeys = () => import("./native-parity/catalog-set-keys");
const structure = () => import("./native-parity/catalog-structure");
const contents = () => import("./native-parity/catalog-contents");
const items = () => import("./native-parity/catalog-items");
const publishing = () => import("./native-parity/catalog-publishing");
const queues = () => import("./native-parity/catalog-queues");
const decisions = () => import("./native-parity/catalog-decisions");
const acceptance = () => import("./native-parity/catalog-acceptance");
const confirm = () => import("./native-parity/catalog-confirm");
const observations = () => import("./native-parity/catalog-observations");
const reviewing = () => import("./native-parity/catalog-reviewing");
const profiles = () => import("./native-parity/catalog-profiles");
const measures = () => import("./native-parity/catalog-measures");
const impact = () => import("./native-parity/catalog-impact");
const imports = () => import("./native-parity/catalog-imports");
const attention = () => import("./native-parity/catalog-attention");
const batches = () => import("./native-parity/catalog-batches");
const heldSets = () => import("./native-parity/catalog-held-sets");
const coverage = () => import("./native-parity/catalog-coverage");

const heard = woken("catalog", (client) =>
  client.query("LISTEN durable_job_events; LISTEN catalog_source_observation_durable_job_events"),
);

describeParity(
  "the native host answers for the Catalog",
  async () => (await import("./native-parity/catalog-subject")).catalog,
  {
    "every caller on every route": async () => (await reads()).callers,
    lists: async () => (await reads()).lists,
    "one record": async () => (await reads()).details,
    "what a change of many would do": async () => (await reads()).previews,
    "what a change of many items would do": async () => (await items()).previews,
    "an item and its texts": async () => (await items()).texts,
    "what an item has": async () => (await items()).parts,
    "what an item is in, once somebody decided on it": async () => (await items()).decided,
    "what an item is known by": async () => (await items()).references,
    "an item that is published": async () => (await publishing()).publishing,
    "the end of an item": async () => (await items()).ends,
    "an item changed twice at once": async () => (await items()).overtaken,
    dimensions: async () => (await changes()).dimensions,
    "options of a dimension": async () => (await changes()).options,
    fields: async () => (await changes()).fields,
    components: async () => (await structure()).components,
    blueprints: async () => (await structure()).blueprints,
    categories: async () => (await structure()).categories,
    "what a sealed product is said to hold": async () => (await contents()).reads,
    "what a sealed product holds": async () => (await contents()).changes,
    "what a sealed product cannot hold": async () => (await contents()).refusals,
    "two sayings at once of what a sealed product holds": async () => (await contents()).atOnce,
    "a late saying of what a sealed product holds": async () => (await contents()).late,
    "what a sealed product held under other rules": async () => (await contents()).outlived,
    "display templates": async () => (await authored()).templates,
    "reference types": async () => (await authored()).referenceTypes,
    "reference records": async () => (await authored()).referenceRecords,
    "keys of sets and expansions": async () => (await setKeys()).keys,
    "the lease for the key of a set": async () => (await setKeys()).leased,
    "a key of a set that is being written": async () => (await setKeys()).awaited,
    "other names to review": async () => (await queues()).names,
    "sets and how far each is": async () => (await queues()).sets,
    "what providers offer": async () => (await queues()).offered,
    "when providers are read": async () => (await queues()).schedule,
    "decisions about other names": async () => (await decisions()).names,
    "decisions about what providers call a set": async () => (await decisions()).mappings,
    "a mapping that is corrected": async () => (await decisions()).corrections,
    "two decisions at once": async () => (await decisions()).overtaken,
    "a proposed set that the Catalog has": async () => (await acceptance()).bound,
    "a proposed set that becomes a new one": async () => (await acceptance()).created,
    "what providers call an accepted set": async () => (await acceptance()).repointed,
    "an acceptance that is overtaken": async () => (await acceptance()).overtaken,
    "changes of many that are under way": async () => (await queues()).jobs,
    "a change of many as it goes on": async () => (await queues()).streams,
    "changes of many that are confirmed": async () => (await confirm()).confirmed(heard),
    "what providers said": async () => (await observations()).seen,
    "what sayings were joined to": async () => (await observations()).joined,
    "decisions about many sayings": async () => (await observations()).decisions,
    "what is read beside a saying": async () => (await observations()).neighbours,
    "what is decided about joined sayings": async () => (await reviewing()).candidate,
    "two decisions at once about joined sayings": async () => (await reviewing()).overtaken,
    "a saying that is rejected": async () => (await reviewing()).rejected,
    "decisions about many that are left to the workers": async () => (await reviewing()).many,
    "how each provider is read": async () => (await profiles()).versions,
    "a way of reading that is in use": async () => (await profiles()).used,
    "a way of reading that lacks something": async () => (await profiles()).odd("tcgdex", [undefined, null, ""], 4),
    "a way of reading with something else in it": async () => (await profiles()).odd("tcgdex", [7, [], {}], 6),
    "a way of reading pictures that lacks something": async () =>
      (await profiles()).odd("scryfall", [undefined, "x"], 1),
    "a way of reading products that lacks something": async () =>
      (await profiles()).odd("tcgplayer", [undefined, [{}]], 5),
    "a way of reading that an operator writes": async () => (await profiles()).edited,
    "a way of reading that several write": async () => (await profiles()).editedAtOnce,
    "a way of reading that is odd where an operator writes": async () => (await profiles()).editedOdd,
    "what reading records another way would touch": async () => (await impact()).foreseen,
    "how far the parts of a set are": async () => (await impact()).reached,
    "a way of reading for a unit nobody can read": async () => (await profiles()).unread,
    "ways of reading changed at once": async () => (await profiles()).atTheSameTime,
    "what each provider has of a set": async () => (await coverage()).covered,
    "what imports have come to": async () => (await imports()).told,
    "an import as it goes on": async () => (await imports()).streams,
    "what is done about imports": async () => (await imports()).changes(heard),
    "sets that are imported together": async () => (await batches()).together,
    "which sets somebody holds": async () => (await heldSets()).held,
    "what an operator puts aside": async () => (await attention()).parked,
    "the sizes of products": async () => (await measures()).sizes,
    "localized text": async () => (await changes()).texts,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "a size that is given again": async () => (await measures()).again,
    "two changes at once": async () => (await changes()).overtaken,
    "a set that is being imported": async () => (await import("./native-parity/catalog-set-imports")).ofASet,
    "many changes at once": async () => (await changes()).races,
    "one key of a set many times at once": async () => (await setKeys()).raced,
  },
);
