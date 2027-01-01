//! The receipt of a notice: `recordEbayAccountDeletionReceipt`. It holds who the notice is about sealed, and a
//! fingerprint to find it by.

use crate::notice::{Notice, TOPIC};
use chase_sets_api_mounts::Failed;
use chase_sets_channels_ebay::{Keyring, SealedSubject};
use chase_sets_event_store::{DbError, Param, Pool, Session, Type, column};

pub const READ: &str = "SELECT subject_fingerprint AS fingerprint,
      subject_key_id AS \"keyId\", topic, event_date AS \"eventDate\", subject_iv AS iv, subject_ciphertext AS ciphertext, subject_tag AS tag
      FROM channels_ebay_account_deletion_receipts WHERE notification_id = $1 FOR SHARE";

pub const KEEP: &str = "INSERT INTO channels_ebay_account_deletion_receipts
          (notification_id,topic,event_date,publish_date,publish_attempt_count,subject_key_id,subject_fingerprint,
           subject_iv,subject_ciphertext,subject_tag,received_at,expires_at)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,statement_timestamp(),
            statement_timestamp() + make_interval(secs => $11))
          ON CONFLICT (notification_id) DO NOTHING RETURNING notification_id";

/// `ebayReceiptRetention.retentionSeconds`
pub const KEPT_FOR: f64 = 2_592_000.0;

#[derive(Debug, Eq, PartialEq)]
pub enum Kept {
    Recorded,
    /// The same notice was kept before.
    Before,
    /// Another notice was kept under its id.
    Otherwise,
}

struct Receipt {
    topic: String,
    event_date: String,
    subject: SealedSubject,
}

/// Keeps a notice. An error says that it is not known to be kept, and never why in the notice's words.
pub async fn keep(db: &Pool, keys: Option<&Keyring>, notice: &Notice) -> Result<Kept, Failed> {
    let keys = keys.ok_or_else(unavailable)?;
    let mut db = db.session().await?;
    db.begin().await?;
    // A session that goes back with a transaction open is rolled back.
    let kept = kept(&mut db, keys, notice).await?;
    db.commit().await?;
    Ok(kept)
}

async fn kept(db: &mut Session, keys: &Keyring, notice: &Notice) -> Result<Kept, Failed> {
    if let Some(before) = read(db, &notice.id).await? {
        return compared(keys, &before, notice);
    }
    let sealed = keys.seal_subject(&notice.id, &notice.user);
    let sealed = sealed.ok_or_else(unavailable)?;
    let binds: [Param<'_>; 11] = [
        (&notice.id, Type::TEXT),
        (&TOPIC, Type::TEXT),
        (&notice.event_date, Type::TEXT),
        (&notice.publish_date, Type::TEXT),
        (&notice.attempt, Type::INT8),
        (&sealed.key_id, Type::TEXT),
        (&sealed.fingerprint, Type::TEXT),
        (&sealed.iv, Type::BYTEA),
        (&sealed.ciphertext, Type::BYTEA),
        (&sealed.tag, Type::BYTEA),
        (&KEPT_FOR, Type::FLOAT8),
    ];
    if !db.query(KEEP, &binds).await?.is_empty() {
        return Ok(Kept::Recorded);
    }
    // Somebody else kept one meanwhile.
    let before = read(db, &notice.id).await?.ok_or_else(unavailable)?;
    compared(keys, &before, notice)
}

/// One that was kept counts only while it can be opened, so a key that is missing here is no conflict.
fn compared(keys: &Keyring, before: &Receipt, notice: &Notice) -> Result<Kept, Failed> {
    let opened = keys.open_subject(&notice.id, &before.subject);
    let fingerprint = opened.and_then(|_| keys.fingerprint(&notice.user));
    let fingerprint = fingerprint.ok_or_else(unavailable)?;
    let is_same = fingerprint == before.subject.fingerprint
        && before.topic == TOPIC
        && before.event_date == notice.event_date;
    Ok(match is_same {
        true => Kept::Before,
        false => Kept::Otherwise,
    })
}

async fn read(db: &mut Session, id: &str) -> Result<Option<Receipt>, DbError> {
    let rows = db.query(READ, &[(&id, Type::TEXT)]).await?;
    let receipt = |row| {
        Ok(Receipt {
            topic: column(row, 2)?,
            event_date: column(row, 3)?,
            subject: SealedSubject {
                fingerprint: column(row, 0)?,
                key_id: column(row, 1)?,
                iv: column(row, 4)?,
                ciphertext: column(row, 5)?,
                tag: column(row, 6)?,
            },
        })
    };
    rows.first().map(receipt).transpose()
}

fn unavailable() -> Failed {
    Failed("a receipt could not be sealed or opened".into())
}
