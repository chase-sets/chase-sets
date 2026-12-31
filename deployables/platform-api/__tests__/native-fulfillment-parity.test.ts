import { describeParity } from "./native-parity/spec";

const reads = () => import("./native-parity/fulfillment-reads");
const changes = () => import("./native-parity/fulfillment-changes");
const returns = () => import("./native-parity/fulfillment-returns");
const intake = () => import("./native-parity/fulfillment-intake");
const takings = () => import("./native-parity/fulfillment-takings");
const packing = () => import("./native-parity/fulfillment-packing");
const choices = () => import("./native-parity/fulfillment-choices");
const picks = () => import("./native-parity/fulfillment-picks");
const parcels = () => import("./native-parity/fulfillment-packages");
const settings = () => import("./native-parity/fulfillment-settings");

describeParity(
  "the native host answers for Fulfillment",
  async () => (await import("./native-parity/fulfillment-subject")).fulfillment,
  {
    "what was bought and sold": async () => (await reads()).lists,
    "one shipment": async () => (await reads()).details,
    "what a buyer is not told": async () => (await reads()).buyers,
    "what needs the seller": async () => (await reads()).needingTheSeller,
    "packing slips": async () => (await reads()).slips,
    "what became of a change": async () => (await settings()).recoveries,
    "how channels ship": async () => (await settings()).preferences,
    "where a seller ships from": async () => (await settings()).setups,
    "what waits at a facility": async () => (await returns()).queues,
    "what a parcel is": async () => (await returns()).resolved,
    "every caller on every route": async () => (await reads()).callers,
    "every caller at a facility": async () => (await returns()).staff,
    "what only the native host refuses": async () => (await reads()).refused,
    "rows nobody can read": async () => (await changes()).unread,
    "reads after a write": async () => (await changes()).readAfterWrite,
    "reads that wait for handled events alone": async () => (await changes()).handledEvents,
    "reads after what the TypeScript API writes": async () => (await settings()).afterChanges,
    "what was wrong about a return": async () => (await intake()).corrections,
    "which return a parcel belongs to": async () => (await intake()).reconciliations,
    "returns a facility takes in": async () => (await takings()).takings,
    "parcels a facility cannot name": async () => (await takings()).strays,
    "pictures of what a facility took in": async () => (await takings()).pictures,
    "every caller on every change at a facility": async () => (await intake()).facilityStaff,
    "changes at a facility that somebody holds up": async () => (await intake()).facilityHeldUp,
    "hosts that die over a change at a facility": async () => (await intake()).facilityCut,
    "how channels are to ship": async () => (await choices()).choices,
    "where one is to ship from": async () => (await choices()).places,
    "what an operator lets a seller do": async () => (await choices()).supporting,
    "who is an operator": async () => (await choices()).operators,
    "what a seller still has to ship": async () => (await choices()).unshipped,
    "choices that somebody holds up": async () => (await choices()).choicesHeldUp,
    "hosts that die over a choice": async () => (await choices()).choicesCut,
    "what a seller is to pick": async () => (await picks()).pages,
    "what a list would be": async () => (await picks()).previews,
    "lists that are saved": async () => (await picks()).saved,
    "lists that somebody holds up": async () => (await picks()).picksHeldUp,
    "hosts that die over a list": async () => (await picks()).picksCut,
    "what a seller packs": async () => (await parcels()).packed,
    "what a seller sends off": async () => (await parcels()).shipped,
    "channels that are told again": async () => (await parcels()).askedAgain,
    "packages that somebody holds up": async () => (await parcels()).parcelsHeldUp,
    "hosts that die over a package": async () => (await parcels()).parcelsCut,
    "every change of a shipment in every state": async () => (await packing()).everyState,
    "shipments from the first line to the end": async () => (await packing()).courses,
    "what a change may say": async () => (await packing()).bodies,
    "every caller on every change": async () => (await packing()).callers,
    "shipments and keys nobody may use": async () => (await packing()).histories,
    "shipments whose payment is disputed": async () => (await packing()).disputed,
    "changes that somebody holds up": async () => (await packing()).heldUp,
    "hosts that die and callers who leave": async () => (await packing()).failures,
    "relayed requests": async () => (await changes()).relayed,
    "everything stored": async () => (await changes()).stored,
    "many at once": async () => (await packing()).races,
    "many choices at once": async () => (await choices()).choicesAtOnce,
    "many packages at once": async () => (await parcels()).parcelsAtOnce,
    "many lists at once": async () => (await picks()).picksAtOnce,
    "many at once at a facility": async () => (await intake()).facilityAtOnce,
  },
);
