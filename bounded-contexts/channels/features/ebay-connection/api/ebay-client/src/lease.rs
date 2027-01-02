//! The row leases of `channels_ebay_account_deletion_leases` (`row-lease.ts`), which the incumbent takes as well.
//! Whoever works with one of these keys is alone with it until they give it back or its time is over.

/// The holder, where the key was free.
pub const TAKE: &str = "WITH swept AS (
       DELETE FROM channels_ebay_account_deletion_leases
       WHERE lease_key <> $1 AND expires_at <= clock_timestamp() - interval '1 hour'
     )
     INSERT INTO channels_ebay_account_deletion_leases AS lease (lease_key, holder_id, expires_at)
     VALUES ($1, gen_random_uuid()::text, clock_timestamp() + $2::double precision * interval '1 millisecond')
     ON CONFLICT (lease_key) DO UPDATE SET holder_id = EXCLUDED.holder_id, expires_at = EXCLUDED.expires_at
     WHERE lease.expires_at <= clock_timestamp()
     RETURNING holder_id";
pub const EXTEND: &str = "UPDATE channels_ebay_account_deletion_leases
       SET expires_at = clock_timestamp() + $3::double precision * interval '1 millisecond'
       WHERE lease_key = $1 AND holder_id = $2 AND expires_at > clock_timestamp()
       RETURNING holder_id";
pub const GIVE_BACK: &str =
    "DELETE FROM channels_ebay_account_deletion_leases WHERE lease_key = $1 AND holder_id = $2";

/// What holds a seller back who signs in again, while eBay is asked to end what they had allowed
/// (`revocationLeaseKey`).
pub fn revocation(binding: &str) -> String {
    format!("ebay-revocation:{binding}")
}
