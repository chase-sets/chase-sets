import type { PgQueryable } from "@chase-sets/event-core-postgres";
import type { ChannelCredentialBinding } from "../../credentials/api/runtime";
import { ChannelCredentialError } from "../../credentials/domain/contracts";

export type EbaySellerBinding = {
  binding_id: string;
  account_id: string;
  environment: "sandbox" | "production";
  subject_fingerprint: string | null;
  subject_key_id: string | null;
  current_connection_id: string | null;
  credential_reference: string | null;
  capabilities: string[];
};
export async function lockEbayConnectionBinding(db: PgQueryable, connectionId: string) {
  return (
    (
      await db.query<EbaySellerBinding>(
        `SELECT * FROM channels_ebay_seller_bindings
    WHERE current_connection_id=$1 OR binding_id=(SELECT binding_id FROM channels_ebay_disconnect_records WHERE connection_id=$1)
    FOR UPDATE`,
        [connectionId],
      )
    ).rows[0] ?? null
  );
}
/** Removes who the seller is on eBay and what their last listing check read. The emptied row anchors disconnect records. */
export async function forgetEbaySeller(db: PgQueryable, bindingId: string) {
  await db.query("DELETE FROM channels_ebay_listing_checks WHERE binding_id=$1", [bindingId]);
  await db.query(
    `UPDATE channels_ebay_seller_bindings SET subject_fingerprint=NULL,subject_key_id=NULL,
      iv=NULL,ciphertext=NULL,tag=NULL WHERE binding_id=$1`,
    [bindingId],
  );
}
export async function fenceEbayCredential(db: PgQueryable, binding: ChannelCredentialBinding) {
  if (binding.providerKey !== "ebay") return;
  const current = await lockEbayConnectionBinding(db, binding.connectionId);
  if (
    !current ||
    current.current_connection_id !== binding.connectionId ||
    current.account_id !== binding.accountId ||
    current.environment !== binding.environment
  )
    throw new ChannelCredentialError("conflict");
}
