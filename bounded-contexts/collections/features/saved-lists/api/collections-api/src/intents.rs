//! What guests saved before they had an account. A row is found by the fingerprint of the id their
//! browser keeps, and every change moves its revision on, so a change that was decided on an older
//! row does nothing: `discovery-runtime.ts`.

use crate::{
    Stop, digest,
    discovery::{Destination, Refusal, Surface},
    product::{Product, is_plain},
};
use chase_sets_api_mounts::coerce;
use chase_sets_event_store::{DbError, Param, Row, Session, Type, column, create_id};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};

macro_rules! intent {
    () => {
        concat!(
            "intent_id, anonymous_owner_fingerprint, owner_revision, source_path, source_surface, catalog_catalog_item_id, product_id, selected_options, product_summary, add_command_id, line_id, status, claimed_account_id, claimed_list_id, claimed_create_command_id, claimed_list_title, claimed_tracked_quantity, claimed_expected_version, ",
            iso!("claimed_at"),
            ", ",
            iso!("expires_at"),
            ", ",
            iso!("created_at"),
            ", ",
            iso!("updated_at")
        )
    };
}

/// Gives rows that only hold the browser's id its fingerprint too. Once the cutover is active the
/// id itself goes. The lock keeps that decision until the statement ends.
const BIND: &str = "WITH activation AS MATERIALIZED (SELECT activated_at IS NOT NULL AS is_active FROM collections_anonymous_owner_activation WHERE singleton FOR SHARE) \
    UPDATE collections_anonymous_saved_list_intents SET anonymous_owner_fingerprint = $2, anonymous_owner_id = CASE WHEN (SELECT is_active FROM activation) THEN NULL ELSE anonymous_owner_id END, owner_revision = owner_revision + 1 \
    WHERE anonymous_owner_id = $1 AND anonymous_owner_fingerprint IS NULL AND (intent_id = $3 OR ($3 IS NULL AND status = 'active'))";
const EXPIRE: &str = "UPDATE collections_anonymous_saved_list_intents SET status = 'expired', owner_revision = owner_revision + 1, updated_at = now() WHERE anonymous_owner_fingerprint = $1 AND status = 'active' AND expires_at <= now()";
const READ: &str = concat!(
    "SELECT ",
    intent!(),
    " FROM collections_anonymous_saved_list_intents WHERE intent_id = $1 AND anonymous_owner_fingerprint = $2"
);
/// 720 hours are 30 days in every time zone.
const REFRESH: &str = concat!(
    "UPDATE collections_anonymous_saved_list_intents SET source_path = $5, source_surface = $6, product_summary = $7, expires_at = now() + interval '720 hours', owner_revision = owner_revision + 1, updated_at = now() \
    WHERE status = 'active' AND intent_id = (SELECT intent_id FROM collections_anonymous_saved_list_intents WHERE anonymous_owner_fingerprint = $1 AND status = 'active' AND expires_at > now() AND catalog_catalog_item_id = $2 AND product_id = $3 AND selected_options @> $4::jsonb AND selected_options <@ $4::jsonb ORDER BY updated_at DESC LIMIT 1) \
    RETURNING ",
    intent!()
);
/// Inserts nothing for a guest who has 20 waiting.
const INSERT: &str = concat!(
    "WITH activation AS MATERIALIZED (SELECT activated_at IS NULL AS keeps_id FROM collections_anonymous_owner_activation WHERE singleton FOR SHARE) \
    INSERT INTO collections_anonymous_saved_list_intents (anonymous_owner_fingerprint, catalog_catalog_item_id, product_id, selected_options, source_path, source_surface, product_summary, anonymous_owner_id, intent_id, add_command_id, line_id, expires_at) \
    SELECT $1, $2, $3, $4::jsonb, $5, $6, $7, CASE WHEN (SELECT keeps_id FROM activation) THEN $8 END, $9, $10, $11, now() + interval '720 hours' \
    WHERE (SELECT count(*) FROM collections_anonymous_saved_list_intents WHERE anonymous_owner_fingerprint = $1 AND status = 'active' AND expires_at > now()) < 20 \
    RETURNING ",
    intent!()
);
const RESERVE: &str = "UPDATE collections_anonymous_saved_list_intents SET status = 'claiming', claimed_account_id = $3, claimed_list_id = $4, claimed_create_command_id = $5, claimed_list_title = $6, claimed_tracked_quantity = $7, owner_revision = owner_revision + 1, updated_at = now() WHERE intent_id = $1 AND owner_revision = $2 AND status = 'active' AND expires_at > now()";
const REMEMBER: &str = "UPDATE collections_anonymous_saved_list_intents SET claimed_expected_version = $4, owner_revision = owner_revision + 1, updated_at = now() WHERE intent_id = $1 AND owner_revision = $2 AND claimed_account_id = $3 AND status = 'claiming'";
const COMPLETE: &str = "UPDATE collections_anonymous_saved_list_intents SET status = 'claimed', claimed_response = $4::jsonb, claimed_at = COALESCE(claimed_at, now()), owner_revision = owner_revision + 1, updated_at = now() WHERE intent_id = $1 AND owner_revision = $2 AND claimed_account_id = $3 AND status = 'claiming'";

/// A guest, by the id their browser keeps.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Guest {
    pub id: String,
    pub fingerprint: String,
}

impl Guest {
    /// `readAnonymousOwnerId`. None for a header that is missing or names no guest.
    pub fn named(header: Option<String>) -> Option<Self> {
        let id = header.filter(|id| is_plain(id) && coerce::is_guest(id))?;
        let told = js::stringify(&json!(["collections.anonymous-owner.v1", id]));
        Some(Self {
            fingerprint: digest("sha256:v1:", &told),
            id,
        })
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Status {
    Active,
    Claiming,
    Claimed,
    Expired,
}

const STATUSES: [(&str, Status); 4] = [
    ("active", Status::Active),
    ("claiming", Status::Claiming),
    ("claimed", Status::Claimed),
    ("expired", Status::Expired),
];

impl Status {
    fn name(self) -> &'static str {
        STATUSES[self as usize].0
    }

    fn named(name: &str) -> Option<Self> {
        STATUSES
            .iter()
            .find(|(known, _)| *known == name)
            .map(|(_, status)| *status)
    }
}

/// `AnonymousSavedListIntent`, and what a claim of it goes by.
#[derive(Clone, Debug)]
pub struct Intent {
    id: String,
    fingerprint: String,
    revision: i32,
    path: String,
    surface: String,
    pub product: Product,
    summary: Option<String>,
    pub command: String,
    pub line: String,
    pub status: Status,
    /// Empty until an account claims it.
    account: Option<String>,
    list: Option<String>,
    creation: Option<String>,
    title: Option<String>,
    quantity: Option<i32>,
    /// The version of the list the claim last tried to add to.
    expected: Option<i32>,
    claimed_at: Option<String>,
    expires_at: String,
    created_at: String,
    updated_at: String,
}

/// What a guest wants kept.
#[derive(Clone, Copy, Debug)]
pub struct Saving<'a> {
    pub path: &'a str,
    pub surface: Surface,
    pub product: &'a Product,
    pub summary: Option<&'a str>,
}

async fn bind(db: &mut Session, guest: &Guest, intent: Option<&str>) -> Result<(), DbError> {
    let bound: [Param<'_>; 3] = [
        (&guest.id, Type::TEXT),
        (&guest.fingerprint, Type::TEXT),
        (&intent, Type::TEXT),
    ];
    db.execute(BIND, &bound).await?;
    db.execute(EXPIRE, &[(&guest.fingerprint, Type::TEXT)])
        .await?;
    Ok(())
}

impl Intent {
    /// Keeps what a guest saved: in the addition that is waiting with the same Product, or in a new
    /// one.
    pub async fn save(
        db: &mut Session,
        guest: &Guest,
        saving: Saving<'_>,
    ) -> Result<Self, Stop<Refusal>> {
        bind(db, guest, None).await?;
        let options = js::stringify(&saving.product.json()["selectedOptions"]);
        let surface = saving.surface.name();
        let kept: [Param<'_>; 7] = [
            (&guest.fingerprint, Type::TEXT),
            (&saving.product.item, Type::TEXT),
            (&saving.product.id, Type::TEXT),
            (&options, Type::TEXT),
            (&saving.path, Type::TEXT),
            (&surface, Type::TEXT),
            (&saving.summary, Type::TEXT),
        ];
        if let Some(waiting) = db.query(REFRESH, &kept).await?.first() {
            return Self::read(waiting);
        }
        let (id, command, line) = (create_id("sli"), create_id("slc"), create_id("sll"));
        let new: [Param<'_>; 4] = [
            (&guest.id, Type::TEXT),
            (&id, Type::TEXT),
            (&command, Type::TEXT),
            (&line, Type::TEXT),
        ];
        let rows = db.query(INSERT, &[&kept[..], &new].concat()).await?;
        Self::read(rows.first().ok_or(Refusal::TooManyIntents)?)
    }

    /// The guest's intent as an account may see it: one that has not expired and that no other
    /// account has claimed.
    pub async fn open(
        db: &mut Session,
        guest: &Guest,
        id: &str,
        account: &str,
    ) -> Result<Self, Stop<Refusal>> {
        bind(db, guest, Some(id)).await?;
        let rows = db
            .query(READ, &[(&id, Type::TEXT), (&guest.fingerprint, Type::TEXT)])
            .await?;
        let intent = Self::read(rows.first().ok_or(Refusal::IntentMissing)?)?;
        if intent.status == Status::Expired {
            return Err(Refusal::IntentExpired.into());
        }
        let claimed = intent.account.as_deref().filter(|by| !by.is_empty());
        if claimed.is_some_and(|by| by != account) {
            return Err(Refusal::IntentClaimed.into());
        }
        Ok(intent)
    }

    fn read(row: &Row) -> Result<Self, Stop<Refusal>> {
        let text = |at| column::<String>(row, at);
        let maybe = |at| column::<Option<String>>(row, at);
        let mut product = json!({ "catalogItemId": text(5)?, "productId": text(6)? });
        let options: Value = column(row, 7)?;
        product["selectedOptions"] = if options.is_array() {
            options
        } else {
            json!([])
        };
        Ok(Self {
            id: text(0)?,
            fingerprint: text(1)?,
            revision: column(row, 2)?,
            path: text(3)?,
            surface: text(4)?,
            product: Product::given(&product).ok_or(Refusal::Product)?,
            summary: maybe(8)?,
            command: text(9)?,
            line: text(10)?,
            status: Status::named(column(row, 11)?).ok_or(DbError::Column)?,
            account: maybe(12)?,
            list: maybe(13)?,
            creation: maybe(14)?,
            title: maybe(15)?,
            quantity: column(row, 16)?,
            expected: column(row, 17)?,
            claimed_at: maybe(18)?,
            expires_at: text(19)?,
            created_at: text(20)?,
            updated_at: text(21)?,
        })
    }

    pub fn json(&self) -> Value {
        json!({
            "intentId": self.id,
            "anonymousOwnerFingerprint": self.fingerprint,
            "sourcePath": self.path,
            "sourceSurface": self.surface,
            "product": self.product.json(),
            "productSummary": self.summary,
            "addCommandId": self.command,
            "lineId": self.line,
            "status": self.status.name(),
            "claimedAccountId": self.account,
            "claimedListId": self.list,
            "claimedCreateCommandId": self.creation,
            "claimedListTitle": self.title,
            "claimedTrackedQuantity": self.quantity,
            "claimedAt": self.claimed_at,
            "expiresAt": self.expires_at,
            "createdAt": self.created_at,
            "updatedAt": self.updated_at,
        })
    }

    /// `claimedDestination`: where a claim that has begun puts the Product.
    pub fn destination(&self) -> Option<Destination> {
        let told = |text: &Option<String>| text.clone().filter(|text| !text.is_empty());
        let list = told(&self.list)?;
        Some(match told(&self.creation).zip(told(&self.title)) {
            Some((command, title)) => Destination::New {
                list,
                command,
                title,
            },
            None => Destination::Existing { list },
        })
    }

    /// `assertMatchingClaim`: whether the claim that has begun is this one.
    pub fn is_claimed_as(&self, account: &str, destination: &Destination, quantity: i64) -> bool {
        self.account.as_deref() == Some(account)
            && self.quantity.map(i64::from) == Some(quantity)
            && self.destination().as_ref() == Some(destination)
    }
}

/// A claim under way, and the revision its last change left the row at.
#[derive(Debug)]
pub struct Claiming {
    id: String,
    account: String,
    revision: i32,
    pub expected: Option<i64>,
}

impl Claiming {
    /// Sets the intent aside for one account, list and quantity, or goes on with the claim that
    /// already did.
    pub async fn begin(
        db: &mut Session,
        intent: &Intent,
        account: &str,
        destination: &Destination,
        quantity: i64,
    ) -> Result<Self, Stop<Refusal>> {
        let mut claiming = Self {
            id: intent.id.clone(),
            account: account.to_owned(),
            revision: intent.revision,
            expected: intent.expected.map(i64::from),
        };
        if intent.status == Status::Active {
            let (creation, title) = match destination {
                Destination::New { command, title, .. } => (Some(command), Some(title)),
                Destination::Existing { .. } => (None, None),
            };
            let reserved = db
                .execute(
                    RESERVE,
                    &[
                        (&claiming.id, Type::TEXT),
                        (&claiming.revision, Type::INT4),
                        (&account, Type::TEXT),
                        (&destination.list(), Type::TEXT),
                        (&creation, Type::TEXT),
                        (&title, Type::TEXT),
                        (&quantity, Type::INT8),
                    ],
                )
                .await?;
            claiming.moved(reserved)?;
        }
        Ok(claiming)
    }

    /// Keeps the version the claim is about to add at, so that a claim cut off there goes on from
    /// the same one.
    pub async fn remember(&mut self, db: &mut Session, version: i64) -> Result<(), Stop<Refusal>> {
        let remembered = db
            .execute(
                REMEMBER,
                &[
                    (&self.id, Type::TEXT),
                    (&self.revision, Type::INT4),
                    (&self.account, Type::TEXT),
                    (&version, Type::INT8),
                ],
            )
            .await?;
        self.moved(remembered)
    }

    pub async fn complete(
        mut self,
        db: &mut Session,
        response: &Value,
    ) -> Result<(), Stop<Refusal>> {
        let response = js::stringify(response);
        let completed = db
            .execute(
                COMPLETE,
                &[
                    (&self.id, Type::TEXT),
                    (&self.revision, Type::INT4),
                    (&self.account, Type::TEXT),
                    (&response, Type::TEXT),
                ],
            )
            .await?;
        self.moved(completed)
    }

    /// No row is one that somebody else has changed since.
    fn moved(&mut self, rows: u64) -> Result<(), Stop<Refusal>> {
        if rows == 0 {
            return Err(Refusal::IntentClaimed.into());
        }
        self.revision += 1;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn intent() -> Intent {
        let product =
            json!({ "catalogItemId": "itm_1", "productId": "itm_1::", "selectedOptions": [] });
        Intent {
            id: "sli_1".into(),
            fingerprint: "sha256:v1:00".into(),
            revision: 3,
            path: "/search".into(),
            surface: "search".into(),
            product: Product::given(&product).unwrap(),
            summary: None,
            command: "slc_1".into(),
            line: "sll_1".into(),
            status: Status::Claiming,
            account: Some("acc_1".into()),
            list: Some("svl_1".into()),
            creation: Some("slc_2".into()),
            title: Some("Wants".into()),
            quantity: Some(2),
            expected: None,
            claimed_at: None,
            expires_at: "2027-01-23T10:00:00.000Z".into(),
            created_at: "2026-12-24T10:00:00.000Z".into(),
            updated_at: "2026-12-24T10:00:00.000Z".into(),
        }
    }

    /// The fingerprint is `savedListFingerprint`'s for the same id.
    #[test]
    fn a_guest_is_named_by_a_plain_id_of_theirs() {
        let guest = Guest::named(Some("anon_caf\u{e9}".into())).unwrap();
        assert_eq!(
            guest.fingerprint,
            "sha256:v1:c232125211c0a515d8311301e55b14f055a1941cf13e9ca83e1496622089a458"
        );
        for refused in [
            None,
            Some(""),
            Some("usr_1"),
            Some("anon_"),
            Some(" anon_1"),
            Some("anon_1\u{a0}"),
        ] {
            assert_eq!(
                Guest::named(refused.map(str::to_owned)),
                None,
                "{refused:?}"
            );
        }
    }

    #[test]
    fn a_status_is_read_by_the_name_it_has() {
        for (name, status) in STATUSES {
            assert_eq!((Status::named(name), status.name()), (Some(status), name));
        }
        assert_eq!(Status::named("other"), None);
    }

    #[test]
    fn a_claim_goes_on_only_as_it_began() {
        let begun = intent();
        let new = |title: &str| Destination::New {
            list: "svl_1".into(),
            command: "slc_2".into(),
            title: title.into(),
        };
        let existing = Destination::Existing {
            list: "svl_1".into(),
        };
        assert!(begun.is_claimed_as("acc_1", &new("Wants"), 2));
        assert!(!begun.is_claimed_as("acc_2", &new("Wants"), 2));
        assert!(!begun.is_claimed_as("acc_1", &new("Wants"), 3));
        assert!(!begun.is_claimed_as("acc_1", &new("Other"), 2));
        assert!(!begun.is_claimed_as("acc_1", &existing, 2));
        let untitled = Intent {
            title: None,
            ..intent()
        };
        assert!(untitled.is_claimed_as("acc_1", &existing, 2));
        let waiting = Intent {
            list: None,
            ..intent()
        };
        assert_eq!(waiting.destination(), None);
    }
}
