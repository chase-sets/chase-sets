//! The rules and limits this job has its own copy of. Its statements are compared in
//! `chase-sets-channels-ebay`, and the pause in `chase-sets-marketplace-inbound-clamp-releaser`.
const RUNTIME_TS: &str = include_str!("../../runtime.ts");
const LOOK_TS: &str = include_str!("../../daily-look.ts");

fn flat(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// A pass and what it does with one card, as the incumbent has them. One that changes has to be
/// read again, and its change made here.
#[test]
fn a_pass_is_the_incumbents() {
    let runtime = flat(RUNTIME_TS);
    for text in [
        "async function processCardOrigins(): Promise<number> { if (Date.now() >= sweepFrom) { await \
         forgetCardOrigins(deps.db); await rememberAddedCards(deps.db); await \
         startAddedCardSales(deps.db); sweepFrom = Date.now() + sweepMs; } const done = await \
         applyHolds(); // Reading eBay comes last, and for one seller at a time, so it never holds up \
         a pause that is due. if (Date.now() >= lookFrom && !(await lookAtCards())) lookFrom = \
         Date.now() + sweepMs; return done; }",
        "if (deps.marketplaceClamp.kind !== \"available\") return 0; let done = 0; for (; done < \
         holdsPerPass; done++) { const hold = await claimOriginHold(deps.db); if (!hold) break; try { \
         if (await apply(deps.marketplaceClamp.port, hold)) await finishOriginHold(deps.db, hold); } \
         catch (error) {",
        "if (!hold.listingIds.length) return false; const input = (holdId: string) => ({ \
         accountId: hold.accountId, connectionId: hold.bindingId, runId: \"ebay-card-\" + holdId, \
         listingIds: hold.listingIds, }); const context = deps.context(hold.accountId); \
         if (!hold.settled) return (await clamp.engage(input(hold.holdIds.at(-1)!), context)).kind === \"engaged\"; \
         let held = 0; for (const holdId of hold.holdIds) held += (await clamp.recover(input(holdId), context)).heldListingCount; \
         return held === 0; }",
    ] {
        assert!(runtime.contains(text), "{text}");
    }
    let look = flat(LOOK_TS);
    let text = "export function createDailyCardLook(deps: { db: PgTransactionalPool; ebayConnection: \
                Pick<EbayConnectionServices, \"environment\" | \"withSellerSetupCredential\">; post?: EbayPost; \
                censusLimits?: CensusLimits; }) { const limits = deps.censusLimits ?? censusLimits; const \
                allowance = { ...limits, sellerChecksPerDay: looksPerDay, appCallsPerDay: \
                Math.floor(limits.appCallsPerDay / 2), }; /** Looks for the seller who waits longest. False \
                when nobody waits. */ return async function lookAtCards(): Promise<boolean> { const { \
                environment } = deps.ebayConnection; const look = environment ? await \
                claimDailyLook(deps.db, environment) : null; if (!look) return false; let reservation: \
                string | null = null; try { const before = await \
                deps.ebayConnection.withSellerSetupCredential(look, async (db, envelope, material) => { \
                const { scope, census } = await readEbayMatchState(look, db, envelope.rowId); if (!census) \
                throw new EbaySetupError(\"read-only\"); const reserved = await reserveListingCensus(db, \
                \"cards:\" + scope.bindingId, \"review\", allowance); if (\"deferred\" in reserved) throw new \
                EbaySetupError(\"census-deferred\"); return { reservationId: reserved.reservationId, grant: { \
                environment: envelope.environment, accessToken: material.accessToken }, }; }); reservation = \
                before.reservationId; const listings = await discoverLegacyListings( deps.post ?? \
                postEbayJson, before.grant, AbortSignal.timeout(readMs), { save: async () => {}, spend: () \
                => spendListingCensusCall(deps.db, before.reservationId) }, ); await \
                deps.ebayConnection.withSellerSetupCredential(look, async (db, envelope) => { const { scope, \
                head, streamId } = await readEbayMatchState(look, db, envelope.rowId); // A listing that \
                eBay was asked to move may not be found anywhere for a moment. The scan goes on naming it // \
                until the seller checks again, also when it has ended since, so only a scan from the last \
                day is heeded. const moved = head?.payload.adopted ?? []; const open = head && moved.length \
                && (await scannedToday(db, streamId, head.stream_version)) ? moved : []; const reading = \
                readOriginListings([], { status: \"complete\", listings }, open); await \
                recordOriginReading(db, scope.bindingId, reading, look.startedAt); }); } catch (error) { \
                console.warn(\"[channels] the daily look at cards from eBay did not finish\", { connectionId: \
                look.connectionId, reason: failed(error).reason, }); } finally { if (reservation) await \
                settleListingCensus(deps.db, reservation); } return true; }; }";
    assert!(look.contains(text), "{text}");
}

#[cfg(feature = "native-postgres")]
#[test]
fn the_job_and_its_limits_are_the_incumbents() {
    use crate::postgres::{CardOrigins, HOLDS, STARTING, SWEEP, WORKING, look};
    use chase_sets_channels_ebay_listing_label_runner::postgres::reading::READ;

    let jobs = flat(include_str!(
        "../../../../../support/runtime-support/worker-jobs.ts"
    ));
    assert!(jobs.contains(
        "createScheduledJobRunner(\"channels.ebay-card-origins\", 30_000, controlPlane, () => ebayCardOrigins.processCardOrigins(),"
    ));
    let runtime = flat(RUNTIME_TS);
    assert!(runtime.contains("const sweepMs = 10 * 60_000;") && SWEEP.as_secs() == 600);
    assert!(runtime.contains("const holdsPerPass = 50;") && HOLDS == 50);
    let daily = flat(LOOK_TS);
    assert!(daily.contains("const looksPerDay = 2;") && look::LOOKS == 2);
    assert!(daily.contains("const readMs = 60_000;") && READ.as_secs() == 60);
    assert_eq!(look::OF_ALL, 1000);

    let schedule = CardOrigins::SCHEDULE;
    assert_eq!(schedule.name, "channels.ebay-card-origins");
    assert!(schedule.valid());
    // What is begun last has a listing's transaction, the one after it and the finish.
    let statement = std::time::Duration::from_secs(schedule.statement_seconds.get().into());
    assert!(STARTING < WORKING && WORKING + 5 * statement <= schedule.pass_timeout);
    // What eBay said is kept after the reading.
    assert!(WORKING + look::LEAST < READ && READ + 2 * statement <= schedule.pass_timeout);
}
