import { agreedTo, current, inForce, notAgreed } from "./agreements";
import type { Bench } from "./bench";
import { accounts, insert } from "./callers";
import { sides } from "./databases";
import { tells } from "./payments-funding";
import { does, feeOf, makes, ordered, paying, ready, recovers, refused, starts } from "./payments-start";
import { newCard, withCard } from "./payments-start-cards";
import { tellWallet, walletOf } from "./settlement-wallets";
import { ago, day } from "./times";

const text = "terms-of-service";
const { stream, opened, posted } = walletOf(accounts.owner);
const settlement = async (bench: Bench, sql: string, values: readonly unknown[]) => {
  for (const side of sides) await bench.databases.on(side, "settlement").query(sql, [...values]);
};
/** The owner has no wallet, and nobody agreed to anything. */
async function nothing(bench: Bench) {
  for (const table of ["event_store_events", "event_store_streams"])
    await settlement(bench, `DELETE FROM ${table} WHERE stream_id = $1`, [stream]);
  for (const table of ["settlement_wallet_spend_holds", "settlement_wallet_pages"])
    await settlement(bench, `DELETE FROM ${table} WHERE account_id = $1`, [accounts.owner]);
  await inForce(bench, text, []);
  await agreedTo(bench, text, []);
}

/** A part of a payment is taken from the balance of a buyer who agreed to that, by the TypeScript API. */
export async function credits(bench: Bench) {
  const { compare } = bench;
  await ready(bench);
  await nothing(bench);
  const at = ago(day);
  for (const side of sides)
    await insert(bench.databases.on(side, "settlement"), "settlement_wallet_pages", {
      account_id: accounts.owner,
      currency_code: "usd",
      pending_balance_amount: "0.00",
      available_balance_amount: "500.00",
      total_credited_amount: "500.00",
      total_debited_amount: "0.00",
      opened_at: at,
      updated_at: at,
    });
  await tellWallet(bench, accounts.owner, [opened, posted("led_1", "credit", "500.00")]);
  await inForce(bench, text, current);
  const made = { says: makes(), times: 1 };
  const part = { requestedBalanceCreditAmount: "3.00" };
  const none = { balance_credit_amount: "0.00", processor_amount: "18.82" };
  for (const [name, all] of notAgreed[text]) {
    await agreedTo(bench, text, all);
    for (const path of [starts, recovers]) {
      const { ask } = await paying(bench, part, { path });
      const { native } = await does(bench, `${path} under terms that ${name}`, 201, ask, made);
      tells(bench, `${path} under terms that ${name}`, native, none);
    }
  }
  await agreedTo(bench, text, []);
  const earlier = await paying(bench, part);
  await does(bench, "a payment before the agreement", 201, earlier.ask, made);

  await agreedTo(bench, text, [{}]);
  const relayed = { relayed: true };
  /** The fee is for what the balance leaves. */
  const withPart = async (path: string, credit: string, method = "card", body = {}) => {
    const of = await ordered(bench);
    const marketplaceCheckoutFeeQuoteFingerprint = await feeOf(bench, of, method, "owner", credit);
    const asked = { requestedBalanceCreditAmount: credit, marketplaceCheckoutFeeQuoteFingerprint, ...body };
    return (await paying(bench, asked, { of, path })).ask;
  };
  for (const path of [starts, recovers]) {
    const name = `${path} with a part from the balance`;
    const ask = await withPart(path, "3.00");
    const { native } = await does(bench, name, 201, ask, { ...made, ...relayed });
    tells(bench, name, native, { balance_credit_amount: "3.00" });
    await does(bench, `${name}, again`, 201, ask, relayed);
    await does(bench, `${name}, at the other door`, 201, ask, { door: "back" });
    // All is paid by the method of who does not ask for the balance.
    const without = await paying(bench, {}, { path });
    await does(bench, `${path} without the balance`, 201, without.ask, made);
  }
  const name = "all of it from the balance";
  const all = await does(bench, name, 201, await withPart(starts, "17.97", "platform-credit"), relayed);
  tells(bench, name, all.native, { balance_credit_amount: "17.97", processor_amount: "0.00" });
  const card = await withPart(starts, "3.00", "card", newCard());
  await does(bench, "a new card beside the balance", 201, card, { says: withCard(), times: 2, ...relayed });
  await does(bench, "a payment from before the agreement", 201, earlier.ask, relayed);
  const odd = await paying(bench, { ...part, currencyCode: "eur" });
  await refused(bench, "a part from the balance in euros", "validation_failed", odd.ask, 400, relayed);

  // Where nobody can say here whether somebody agreed, the other host says it.
  const identity = bench.databases.on("native", "identity");
  const consents = "SELECT ON identity_consents";
  const unread = await withPart(starts, "3.00");
  await identity.query(`REVOKE ${consents} FROM platform_api_native`);
  const told = await does(bench, "an agreement nobody can read here", 201, unread, { ...made, ...relayed });
  tells(bench, "an agreement nobody can read here", told.native, { balance_credit_amount: "3.00" });
  await identity.query(`GRANT ${consents} TO platform_api_native`);

  // A balance whose owner took the agreement back is left alone.
  await agreedTo(bench, text, [{ status: "withdrawn" }]);
  const back = await paying(bench, part);
  const { native } = await does(bench, "a payment after the agreement was taken back", 201, back.ask, made);
  tells(bench, "a payment after the agreement was taken back", native, none);
  compare.note("the logs", bench.hosts.logs().includes("could not be read") ? null : "do not say what failed");
  await nothing(bench);
}
