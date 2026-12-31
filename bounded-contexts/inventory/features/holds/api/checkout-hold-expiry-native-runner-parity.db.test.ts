import { expect, it } from "vitest";
import { createPostgresEventStore, withPgTransaction } from "@chase-sets/event-core-postgres";
import {
  closeMultiContextTestPools,
  createMultiContextTestPools,
} from "@chase-sets/bounded-context-runtime/test-support";
import {
  all,
  append,
  configuration,
  contextOf,
  eventsOf,
  incumbent,
  settledOf,
  setup,
  withProbe,
  type Event,
  type Pass,
} from "./checkout-hold-expiry-parity.test-support";

const config = configuration();
const JOB = "job:inventory.checkout-hold-expiry";
const minutes = (count: number) => new Date(Date.now() + count * 60_000).toISOString();

it.skipIf(!config)(
  "ends lapsed checkout holds natively as the incumbent does",
  async () => {
    if (!config) throw new Error("missing checkout hold expiry fixture");
    const pools = createMultiContextTestPools({ admin: config.url.href });
    const raw = pools.admin;
    const receipts: string[] = [];
    try {
      const { native, control, requests, inc, otherRequests, passwords } = await setup(
        raw,
        config.marker,
        config.major,
      );
      const both = [native, inc] as const;
      await withProbe(config, passwords, async (start) => {
        const note = (label: string, line: string) => receipts.push(label + "=" + line);
        const same = async (label: string) => {
          expect(await eventsOf(native), label).toEqual(await eventsOf(inc));
          expect(await settledOf(native, requests), label).toEqual(await settledOf(inc, otherRequests));
        };
        /** A pass of each over the same holds, which must do and leave the same. */
        const agreed = async (label: string, apart = false) => {
          const pass = start().receipt();
          // Both have 20 seconds for a pass, which one of many holds needs for itself on a busy machine.
          if (apart) await pass;
          const [ran, other] = await Promise.all([pass, incumbent(inc, otherRequests)]);
          expect(ran, label).toBe(other);
          note(label, ran);
          await same(label);
        };
        const onBoth = async (sql: string, values: readonly unknown[] = []) => {
          for (const db of both) await db.query(sql, values);
        };
        const appended = async (stream: string, events: readonly Event[], whose?: Parameters<typeof contextOf>[0]) => {
          for (const db of both) await append(db, stream, events, whose);
        };
        const item = (id: string, account = "acc_seller") =>
          appended("inventory.item-" + id, [
            ["inventory.item.created", { itemId: id, accountId: account, totalQuantity: 5 }],
          ]);
        const listed = (id: string, expiresAt: string, account = "acc_seller", itemId = "itm_a") =>
          onBoth(
            `INSERT INTO inventory_holds (hold_id,account_id,item_id,quantity,reason,purpose,source_ref,expires_at,status)
              VALUES ($1,$2,$3,1,'Checkout','checkout','{"checkoutSessionId":"chk_a","lineKey":"1"}',$4,'active')`,
            [id, account, itemId, expiresAt],
          );
        /** A hold a checkout placed, which the read model lists with `expiresAt`, and what came after. */
        const hold = async (
          id: string,
          expiresAt: string,
          after: readonly Event[] = [],
          { itemId = "itm_a", account = "acc_seller", tenant = "tnt_identity", placed = {} } = {},
        ) => {
          const payload = {
            holdId: id,
            accountId: account,
            itemId,
            quantity: 1,
            reason: "Checkout",
            notes: null,
            purpose: "checkout",
            sourceRef: { checkoutSessionId: "chk_a", lineKey: "1" },
            expiresAt,
            ...placed,
          };
          await appended("inventory.hold-" + id, [["inventory.hold.placed", payload], ...after], { account, tenant });
          await listed(id, expiresAt, account, itemId);
        };
        const cleared = () => onBoth("DELETE FROM inventory_holds");

        // The list only says where to look, so its items need no rows of their own here.
        await onBoth("ALTER TABLE inventory_holds DROP CONSTRAINT inventory_holds_item_id_fkey");

        // a: which holds are ended, and as whose.
        await agreed("a-empty");
        await item("itm_a");
        await item("itm_other", "acc_other");
        const past = minutes(-10);
        await hold("hld_1", past);
        await hold("hld_other", minutes(-9), [], { itemId: "itm_other", account: "acc_other", tenant: "tnt_other" });
        await hold("hld_later", minutes(30));
        await hold("hld_released", past, [
          [
            "inventory.hold.released",
            { holdId: "hld_released", releasedAt: past, releaseReason: "checkout-cancelled" },
          ],
        ]);
        await hold("hld_ended", past, [["inventory.hold.expired", { holdId: "hld_ended", expiredAt: past }]]);
        await hold("hld_order", past, [
          [
            "inventory.hold.converted",
            {
              holdId: "hld_order",
              convertedAt: past,
              purpose: "order",
              sourceRef: { orderId: "ord_a", reservationRequestId: "rr_a" },
              expiresAt: null,
            },
          ],
        ]);
        const extended = (id: string, expiresAt: string, extensionCount = 1): Event => [
          "inventory.hold.extended",
          { holdId: id, extendedAt: past, expiresAt, extensionCount },
        ];
        await hold("hld_extended", past, [extended("hld_extended", minutes(30))]);
        await hold("hld_extended_once", past, [extended("hld_extended_once", minutes(-1))]);
        await hold("hld_manual", past, [], { placed: { purpose: "manual", sourceRef: null, expiresAt: null } });
        await hold("hld_never", past, [], { placed: { expiresAt: "" } });
        await listed("hld_gone", past);
        await agreed("a-first");
        // The read model has not seen it yet.
        await agreed("a-again");

        // b: holds that cannot be ended keep neither each other nor the rest.
        await cleared();
        await hold("hld_odd", minutes(-8), [["inventory.hold.noted", { holdId: "hld_odd" }]]);
        await hold("hld_no_item", minutes(-7), [], { itemId: "itm_gone" });
        await hold("hld_2", minutes(-6));
        await agreed("b-first");
        await agreed("b-again");

        // c: stock that a repricing request reserved.
        await cleared();
        const reserve = async (ownerStreamId: string, request: string, outcome?: "OPEN" | "COMMITTED") => {
          const target = { ownerStreamId };
          const reservation = {
            ...{
              reservationId: `res_${request}`,
              operationId: `op_${request}`,
              ownerStreamId,
              purpose: "repricing-stock",
            },
            ...{ resourceKey: ownerStreamId, seal: { version: 2, storeIncarnation: "inventory-fixture" }, target },
            ...{ consumer: { storeId: "marketplace", incarnation: "fixture", requestId: request } },
            commandFingerprint: `print_${request}`,
          };
          const { reservationId, operationId, purpose, commandFingerprint } = reservation;
          await onBoth(
            `INSERT INTO event_owner_stream_reservations (reservation_id,operation_id,owner_stream_id,purpose,resource_key,consumer_store_id,consumer_incarnation,request_id,seal_version,store_incarnation,target,command_fingerprint,status,created_at)
              VALUES ($1,$2,$3,$4,$3,'marketplace','fixture',$5,2,'inventory-fixture',$6::text::jsonb,$7,'OPEN',now()-interval '30 minutes')`,
            [reservationId, operationId, ownerStreamId, purpose, request, JSON.stringify(target), commandFingerprint],
          );
          const ended = async (status: string) => {
            const binding = {
              ...{
                consumerStoreId: "marketplace",
                consumerIncarnation: "fixture",
                requestId: request,
                commandFingerprint,
              },
              ...{ target, reservations: [reservation], preparationDeadline: "2026-12-02T10:01:00.000Z" },
            };
            for (const db of [requests, otherRequests])
              await db.query(
                "INSERT INTO event_request_terminals (consumer_store_id,request_id,status,binding,created_at,updated_at) VALUES ('marketplace',$1,$2,$3::text::jsonb,now(),now())",
                [request, status, JSON.stringify(binding)],
              );
          };
          if (outcome) await ended(outcome);
          return ended;
        };
        for (const id of ["one", "two", "three", "four"]) {
          await item("itm_" + id);
          await hold("hld_c_" + id, minutes(-5), [], { itemId: "itm_" + id });
        }
        await reserve("inventory.item-itm_one", "one", "OPEN");
        await reserve("inventory.channel-stock-allocation-itm_two", "two", "COMMITTED");
        await reserve('predicate:["repricing-stock","acc_seller","itm_three"]', "three", "OPEN");
        const four = await reserve("inventory.item-itm_four", "four");
        await agreed("c-reserved");
        await agreed("c-still-reserved");
        await four("COMMITTED");
        await agreed("c-settled");

        // d: more than a page, whose first holds never leave the list.
        await cleared();
        await onBoth(
          `INSERT INTO inventory_holds (hold_id,account_id,item_id,quantity,reason,purpose,source_ref,expires_at,status)
            SELECT 'hld_gone_' || n,'acc_seller','itm_a',1,'Checkout','checkout','{"checkoutSessionId":"chk_a","lineKey":"1"}',$1::timestamptz,'active'
            FROM generate_series(1,520) AS n`,
          [minutes(-60)],
        );
        await hold("hld_last", minutes(-1));
        await agreed("d-pages", true);

        // e: slow appends end the pass between two holds.
        await cleared();
        await onBoth(
          `CREATE FUNCTION slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(3); RETURN NEW; END $$`,
        );
        await onBoth(
          `CREATE TRIGGER slow BEFORE INSERT ON event_store_events FOR EACH ROW WHEN (NEW.event_type='inventory.hold.expired') EXECUTE FUNCTION slow()`,
        );
        for (let n = 0; n < 9; n++) await hold("hld_slow_" + n, minutes(-9 + n / 10));
        const told = async (ran: Promise<string>) => {
          const [, due, , acted] = /^ran (\d+) (\d+) (\d+) failed $/.exec(await ran)!.map(Number);
          return due === acted && due! > 1 && due! < 9 ? "some of them" : `${due} ${acted}`;
        };
        const slow = await Promise.all([told(start().receipt()), told(incumbent(inc, otherRequests))]);
        expect(slow[0]).toBe(slow[1]);
        note("e-slow", slow[0]!);
        await onBoth("DROP TRIGGER slow ON event_store_events");
        await Promise.all([start().receipt(), incumbent(inc, otherRequests)]);
        await same("e-rest");

        /** Until a session waits for a lock, of the job's own role if `user` says so. */
        const waits = (user = "%") =>
          expect
            .poll(
              async () =>
                (
                  await all(
                    raw,
                    "SELECT 1 FROM pg_stat_activity WHERE wait_event_type='Lock' AND datname=current_database() AND usename LIKE $1",
                    [user],
                  )
                ).length,
              { timeout: 20_000, interval: 50 },
            )
            .toBeGreaterThan(0);

        // f: a hold that moves while it is being ended.
        const moved = async (label: string, id: string, event: Event) => {
          await cleared();
          await hold(id, minutes(-3));
          const ran = [];
          for (const [db, run] of [
            [native, () => start().receipt()],
            [inc, () => incumbent(inc, otherRequests)],
          ] as const) {
            const store = createPostgresEventStore({ pool: db });
            const client = await db.connect();
            let pass: Promise<string>;
            try {
              await client.query("BEGIN");
              await store.appendToStreamInTransaction(client, {
                streamId: "inventory.hold-" + id,
                expectedVersion: 1,
                context: contextOf(),
                events: [{ eventType: event[0], payload: event[1] }],
              });
              pass = run();
              await waits();
              await client.query("COMMIT");
            } catch (error) {
              await client.query("ROLLBACK");
              throw error;
            } finally {
              client.release();
            }
            ran.push(await pass);
          }
          expect(ran[0]!.replace("not-stored", "Error"), label).toBe(ran[1]);
          note(label, ran[0]!);
          await same(label);
        };
        await moved("f-extended", "hld_f_later", extended("hld_f_later", minutes(30)));
        await moved("f-extended-a-little", "hld_f_soon", extended("hld_f_soon", minutes(-2)));
        await agreed("f-next");

        // g: a lost lease, a second worker and a process that dies.
        const blocked = async (lock: string, work: () => Promise<void>) => {
          const client = await native.connect();
          try {
            await client.query("BEGIN");
            await client.query(lock);
            running = start();
            await waits("hold_expiry_target_writer");
            await work();
          } finally {
            await client.query("ROLLBACK");
            client.release();
          }
        };
        const appending = "LOCK TABLE event_store_events IN SHARE MODE";
        let running: Pass | undefined;
        const settle = async (label: string) => {
          note(label, await start().receipt());
          await incumbent(inc, otherRequests);
          await same(label);
        };
        await cleared();
        await hold("hld_g_lease", minutes(-3));
        await blocked("LOCK TABLE inventory_holds IN ACCESS EXCLUSIVE MODE", async () => {
          await control.query(
            "UPDATE platform_control_leases SET owner_id='another',fencing_token=fencing_token+1 WHERE lease_name=$1",
            [JOB],
          );
          // It learns of it when it renews.
          await new Promise((resolve) => setTimeout(resolve, 6_000));
        });
        note("g-lease", await running!.receipt());
        await control.query("DELETE FROM platform_control_leases");
        await settle("g-lease-next");

        await hold("hld_g_second", minutes(-3));
        await blocked(appending, async () => {
          note("g-second", await start("another-worker").receipt());
        });
        note("g-first", await running!.receipt());
        await settle("g-both");

        await hold("hld_g_killed", minutes(-3));
        await blocked(appending, async () => {
          await running!.crash();
        });
        await control.query("DELETE FROM platform_control_leases");
        await settle("g-killed-next");
        const ended = await all(
          native,
          "SELECT stream_id FROM event_store_events WHERE event_type='inventory.hold.expired' GROUP BY stream_id HAVING count(*)>1",
        );
        note("g-ended-twice", String(ended.length));
      });
    } finally {
      await closeMultiContextTestPools(pools);
    }
    expect(receipts).toEqual([
      "a-empty=ran 0 0 0 failed ",
      "a-first=ran 10 10 3 failed ",
      "a-again=ran 10 10 0 failed ",
      "b-first=ran 3 1 1 failed hld_odd=event-unknown hld_no_item=stock-owner-unknown",
      "b-again=ran 3 1 0 failed hld_odd=event-unknown hld_no_item=stock-owner-unknown",
      "c-reserved=ran 4 3 3 failed hld_c_four=stock-change-pending",
      "c-still-reserved=ran 4 3 0 failed hld_c_four=stock-change-pending",
      "c-settled=ran 4 4 1 failed ",
      "d-pages=ran 521 521 1 failed ",
      "e-slow=some of them",
      "f-extended=ran 1 1 0 failed ",
      "f-extended-a-little=ran 1 0 0 failed hld_f_soon=not-stored",
      "f-next=ran 1 1 1 failed ",
      "g-lease=lease lost",
      "g-lease-next=ran 1 1 1 failed ",
      "g-second=contended",
      "g-first=ran 2 2 1 failed ",
      "g-both=ran 2 2 0 failed ",
      "g-killed-next=ran 3 3 1 failed ",
      "g-ended-twice=0",
    ]);
  },
  600_000,
);
