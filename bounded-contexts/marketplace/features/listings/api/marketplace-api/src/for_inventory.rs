//! What Inventory asks Marketplace for when a seller corrects the company, the grade or the certification number
//! of a graded card: what is listed of the card, the end of its listings, and a draft like the last of them once
//! the card is another item. `replacement-draft.ts`, which the TypeScript asks through a port of its host.

use crate::{
    IDENTITY, INVENTORY, NAME, TERMS, authored_text,
    changes::{self, BEHIND, Maker, event},
    listing_changes::{self, Refused, closing},
    listing_create, listing_photo_files as photo_files, listing_state,
    listing_stock::anonymous,
    previews::Terms,
    streams, text,
};
use chase_sets_api_mounts::{
    Caller, Commits, Failed, Hosted,
    rows::{self, Bind},
};
use chase_sets_event_store::{AppendIdentified, Expected, Pool, Trace, room};
use chase_sets_inventory_current_item as inventory;
use chase_sets_marketplace_inventory_supply_runner::listing::STREAM;
use chase_sets_marketplace_listing_command_runner::create;
use chase_sets_marketplace_listing_photos::{
    photos::{active, merged},
    sha256,
    studio::{Copied, Files, Miss},
};
use chase_sets_projection_runner::js;
use http::HeaderMap;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap},
    iter,
};

/// `LISTINGS_CREATED_FOR_ITEMS_SQL`
const CREATED: &str = "SELECT payload->>'inventoryItemId' AS inventory_item_id, stream_id \
    FROM event_store_events WHERE event_type = 'marketplace.listing.created' \
    AND starts_with(stream_id, 'marketplace.listing-') \
    AND payload->'inventoryItemId' = ANY($1::text[]::jsonb[])";
const WITHDRAWN_LAST: &str = "SELECT stream_id FROM event_store_events \
    WHERE event_type='marketplace.listing.withdrawn' AND stream_id=ANY($1::text[]) \
    ORDER BY global_position DESC LIMIT 1";
const WITHDRAWN: &str = "marketplace.listing.withdrawn";
const PHOTOS_ADDED: &str = "marketplace.listing.photos-added";

/// `decidedAgainOnConflict`
const PASSES: usize = 5;
/// `SalesFeeExceedsPriceError`
const FEE: &str = "Marketplace sales fee cannot exceed the basis amount.";

const ALPHABET: &[u8; 32] = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/// The members of a kept picture, in the order a change tells them.
const PICTURE: [&str; 9] = [
    "role",
    "width",
    "height",
    "density",
    "mediaType",
    "storageKey",
    "publicUrl",
    "byteSize",
    "generatedAt",
];

/// What a host has to be told to bring a card's photos along.
pub const SETTINGS: [&str; 8] = photo_files::KEPT_IN;

/// Whether a host with these settings can.
pub fn is_open(of: impl Fn(&str) -> Option<String>) -> bool {
    let told = SETTINGS.map(|name| (name, of(name)));
    let of = |asked: &str| {
        let found = told.iter().find(|(name, _)| *name == asked)?;
        found.1.as_deref()
    };
    photo_files::files(of).is_some()
}

/// Who corrects the card, and where it is told what Marketplace stored.
pub struct Seller<'a> {
    pub caller: &'a Caller,
    pub trace: Option<Trace>,
    pub commits: Commits,
}

/// A card in stock, and the items it was before its details were corrected, the latest first.
#[derive(Clone, Copy)]
pub struct Card<'a> {
    pub item: &'a str,
    pub earlier: &'a [String],
}

/// `CardListing`
#[derive(Debug, Default, PartialEq)]
pub struct Listed {
    /// Its open listing.
    pub id: Option<String>,
    /// A draft can be made from an earlier listing, or the draft that was made still lacks that listing's photos.
    pub is_unfinished: bool,
}

/// Why a listing was not changed.
#[derive(Debug, PartialEq)]
pub enum Undone {
    /// It cannot be, in the words of `MarketplaceListingDomainError`.
    Refused(String),
    /// Others were first, each time.
    Overtaken(String),
    /// Its COMMIT got no answer in time, so it may be stored.
    Unconfirmed(String),
    Failed(Failed),
}

impl From<Failed> for Undone {
    fn from(failed: Failed) -> Self {
        Self::Failed(failed)
    }
}

/// What is thrown past the routes of Marketplace, as the host's `errorHandler` sees it: only what is no fault of
/// the request by its own name is one of the server.
impl From<listing_changes::Stop> for Undone {
    fn from(stop: listing_changes::Stop) -> Self {
        use listing_changes::Stop;
        match stop {
            Stop::Refused(Refused::NoItem) => Self::Refused(create::NO_ITEM.into()),
            Stop::Refused(Refused::Unmeasured) => Self::Refused(create::UNMEASURED.into()),
            Stop::Refused(Refused::Fee) => Self::Refused(FEE.into()),
            Stop::Because(Refused::Certificate | Refused::Rejected, why) => {
                Self::Refused(why.into_owned())
            }
            Stop::Overtaken => Self::Overtaken(BEHIND.into()),
            Stop::Awaited(why) => Self::Overtaken(why.into()),
            Stop::Unanswered(Failed(why)) => Self::Unconfirmed(why),
            Stop::Failed(failed) => Self::Failed(failed),
            Stop::Refused(why) | Stop::Because(why, _) => {
                Self::Failed(Failed(format!("a draft of a corrected card: {why:?}")))
            }
            Stop::Told(_) => Self::Failed(Failed("a draft of a corrected card".into())),
        }
    }
}

/// A listing as its events tell it.
struct Known {
    id: String,
    state: Value,
}

impl Known {
    fn is(&self, name: &str, value: &str) -> bool {
        self.state[name] == value
    }

    fn says(&self, name: &str) -> Option<&str> {
        self.state[name].as_str().filter(|said| !said.is_empty())
    }

    fn photos(&self) -> &[Value] {
        let photos = self.state["evidence"].as_array();
        photos.map(Vec::as_slice).unwrap_or_default()
    }

    /// Whether a draft can be made from it. One Chase Sets took down is not brought back this way.
    fn is_usable(&self) -> bool {
        self.is("publicationScope", "native")
            && self.says("priceAmount").is_some()
            && self.says("priceCurrencyCode").is_some()
            && self.state["listingEnforcement"].is_null()
    }
}

/// A card's open listing, and the withdrawn one a draft can take its price and photos from.
struct Found {
    open: Option<Known>,
    source: Option<Known>,
}

/// The listings of graded cards.
pub struct Listings {
    db: Pool,
    stock: Pool,
    terms: Terms,
    files: Option<Files>,
}

impl Listings {
    /// # Panics
    /// When the host has no database of Marketplace, Inventory, Commercial Terms or Identity, as
    /// [`Hosted::database`] says.
    pub fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            stock: hosted.database(INVENTORY),
            terms: Terms {
                db: hosted.database(TERMS),
                accounts: hosted.database(IDENTITY),
            },
            files: photo_files::files(|name| hosted.setting(name)),
        }
    }

    /// `readListing`
    pub async fn read(&self, account: &str, card: Card<'_>) -> Result<Listed, Failed> {
        let Found { open, source } = self.look(account, card).await?;
        let Some(open) = open else {
            return Ok(Listed {
                id: None,
                is_unfinished: source.is_some(),
            });
        };
        let source = source.filter(|source| {
            open.id == draft_of(card.item, &source.id) && lacks_photos(&open.state, source)
        });
        let is_unfinished = match source {
            Some(source) => self.can_bring(&source).await?,
            None => false,
        };
        Ok(Listed {
            id: Some(open.id),
            is_unfinished,
        })
    }

    /// `withdrawListings`: ends every listing of the item, and names all it ever had.
    pub async fn withdraw(&self, by: &Seller<'_>, item: &str) -> Result<Vec<String>, Undone> {
        let maker = by.maker();
        let listings = self.known(maker.account(), &[item]).await?;
        for listing in &listings {
            let mut passes = PASSES;
            loop {
                passes -= 1;
                match self.end(&maker, &listing.id).await {
                    Err(stop) if passes > 0 && stop.is_passing() => {}
                    done => break done?,
                }
            }
        }
        Ok(listings.into_iter().map(|listing| listing.id).collect())
    }

    async fn end(&self, maker: &Maker, id: &str) -> Result<(), listing_changes::Stop> {
        let stream = format!("{STREAM}{id}");
        let facts = streams::whole(&self.db, &stream, None).await?.facts;
        let state = listing_state::folded(&facts, id)?.ok_or_else(rows::unread)?;
        if state["status"] == "withdrawn" {
            return Ok(());
        }
        let append = AppendIdentified {
            stream: &stream,
            expected: Expected::Version(facts.len() as i64),
            context: &maker.context,
            events: &[anonymous((WITHDRAWN, json!({})))],
        };
        let stored = closing(&self.db, id, &[append]).await?;
        maker.commits.record(NAME, &stored);
        Ok(())
    }

    /// `remakeDraft`: a draft at the price and with the photos of the listing that was withdrawn last. A repeat
    /// answers with the same draft and brings the photos that are not there yet.
    pub async fn remake(&self, by: &Seller<'_>, card: Card<'_>) -> Result<Listed, Undone> {
        let maker = by.maker();
        let Found { open, source } = self.look(maker.account(), card).await?;
        let listed = |id| Listed {
            id,
            is_unfinished: false,
        };
        let Some(source) = source else {
            return Ok(listed(open.map(|open| open.id)));
        };
        let id = draft_of(card.item, &source.id);
        if let Some(open) = &open
            && open.id != id
        {
            return Ok(listed(Some(open.id.clone())));
        }
        if open.is_none() {
            self.create(&maker, card.item, &id, &source).await?;
        }
        if open.is_none_or(|open| lacks_photos(&open.state, &source)) {
            self.bring(&maker, &id, &source).await?;
        }
        Ok(listed(Some(id)))
    }

    /// The listings ever made of these items, in their order.
    async fn known(&self, account: &str, items: &[&str]) -> Result<Vec<Known>, Failed> {
        let quoted: Vec<_> = items
            .iter()
            .map(|item| Value::from(*item).to_string())
            .collect();
        let quoted: Vec<_> = quoted.iter().map(String::as_str).collect();
        let mut made: HashMap<String, BTreeSet<String>> = HashMap::new();
        for row in rows::all(&self.db, CREATED, &[Bind::Texts(&quoted)]).await? {
            let item = text(&row, "inventory_item_id")?.to_owned();
            let stream = text(&row, "stream_id")?.to_owned();
            made.entry(item).or_default().insert(stream);
        }
        let made = items.iter().filter_map(|item| made.remove(*item)).flatten();
        let made: Vec<_> = made.collect();
        let mut known = Vec::new();
        for some in made.chunks(streams::AT_ONCE) {
            let some: Vec<_> = some.iter().map(String::as_str).collect();
            let mut told = streams::several(&self.db, &some, usize::MAX).await?;
            for stream in some {
                let facts = told.remove(stream).flatten().ok_or_else(rows::unread)?;
                let id = stream.strip_prefix(STREAM).unwrap_or_default().to_owned();
                let state = listing_state::folded(&facts, &id)?;
                let state = state.filter(|state| state["accountId"] == account);
                known.extend(state.map(|state| Known { id, state }));
            }
        }
        Ok(known)
    }

    async fn look(&self, account: &str, card: Card<'_>) -> Result<Found, Failed> {
        let items = iter::once(card.item).chain(card.earlier.iter().map(String::as_str));
        let mut known = self.known(account, &items.collect::<Vec<_>>()).await?;
        let is_open =
            |one: &Known| one.is("inventoryItemId", card.item) && !one.is("status", "withdrawn");
        let open = known.iter().position(is_open).map(|at| known.remove(at));
        known.retain(|one| one.is("status", "withdrawn"));
        if known.is_empty() {
            return Ok(Found { open, source: None });
        }
        let ended: Vec<_> = known
            .iter()
            .map(|one| format!("{STREAM}{}", one.id))
            .collect();
        let ended: Vec<_> = ended.iter().map(String::as_str).collect();
        let last = rows::all(&self.db, WITHDRAWN_LAST, &[Bind::Texts(&ended)]).await?;
        let last = last.first().map(|row| text(row, "stream_id")).transpose()?;
        let last = last.and_then(|stream| stream.strip_prefix(STREAM));
        let source = known
            .into_iter()
            .find(|one| last == Some(one.id.as_str()))
            .filter(Known::is_usable);
        Ok(Found { open, source })
    }

    async fn create(
        &self,
        maker: &Maker,
        item: &str,
        id: &str,
        source: &Known,
    ) -> Result<(), Undone> {
        let (account, tenant) = (maker.account(), &maker.context.tenant_id);
        let current = inventory::read(&self.stock, tenant, account, item).await;
        let current = current.map_err(|error| match error {
            inventory::Error::Database(error) => error.into(),
            inventory::Error::History => Failed("an item in stock cannot be read".into()),
        })?;
        let current = current.ok_or_else(|| Undone::Refused(create::NO_ITEM.into()))?;
        let cap = match source.state["followsStock"] == true {
            true => Value::Null,
            false => 1.into(),
        };
        let name = json!(["replacement-draft", account, id]);
        let asked = json!({
            "inventoryItemId": item,
            "priceAmount": source.says("priceAmount"),
            "priceCurrencyCode": source.says("priceCurrencyCode"),
            "quantityCap": cap,
            "listingIdOverride": id,
            "idempotencyKey": sha256(js::stringify(&name).as_bytes()),
            "inventorySnapshot": {
                "inventoryItemId": item,
                "catalogItemId": current.catalog_item,
                "productId": current.product,
                "storageLocationId": current.place.id,
                "shipFromAddress": current.place.address,
                "totalQuantity": current.total,
                "availableQuantity": current.available,
            },
        });
        let of = listing_create::Sources {
            terms: &self.terms,
            stock: &self.stock,
        };
        listing_create::made(&self.db, of, maker, &HeaderMap::new(), &asked).await?;
        Ok(())
    }

    /// `canBringPhotos`: false once the files of the listing are gone, because asking again then brings nothing.
    async fn can_bring(&self, source: &Known) -> Result<bool, Failed> {
        let Some(files) = &self.files else {
            return Ok(false);
        };
        for photo in active(source.photos()) {
            let keys = pictures(photo).map(|picture| picture["storageKey"].as_str());
            let keys: Option<Vec<_>> = keys.collect();
            if files
                .are_kept(&keys.ok_or_else(rows::unread)?)
                .await
                .map_err(unkept)?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    /// `bringPhotos`
    async fn bring(&self, maker: &Maker, id: &str, source: &Known) -> Result<(), Undone> {
        let mut photos = Vec::new();
        for photo in active(source.photos()) {
            let files = self.files.as_ref();
            let files = files.ok_or_else(|| Failed("no bucket keeps photos here".into()))?;
            photos.extend(room::step(copied(files, id, photo)).await?);
        }
        if photos.is_empty() {
            return Ok(());
        }
        let is_unsafe =
            |photo: &Value| photo["altText"].as_str().and_then(authored_text::rejection);
        if photos.iter().any(|photo| is_unsafe(photo).is_some()) {
            return Err(Failed("what is written of a photo cannot be said again".into()).into());
        }
        let mut passes = PASSES;
        loop {
            passes -= 1;
            match self.add(maker, id, source, &photos).await {
                Err(changes::Stop::Overtaken) if passes > 0 => {}
                Err(changes::Stop::Overtaken) => return Err(Undone::Overtaken(BEHIND.into())),
                Err(changes::Stop::Failed(failed)) => return Err(failed.into()),
                Err(_) => return Err(Failed("a draft takes no photos".into()).into()),
                Ok(()) => return Ok(()),
            }
        }
    }

    async fn add(
        &self,
        maker: &Maker,
        id: &str,
        source: &Known,
        photos: &[Value],
    ) -> Result<(), changes::Stop> {
        let stream = format!("{STREAM}{id}");
        let facts = streams::whole(&self.db, &stream, None).await?.facts;
        let draft = listing_state::folded(&facts, id)?.ok_or_else(rows::unread)?;
        if !lacks_photos(&draft, source) {
            return Ok(());
        }
        let evidence = photos
            .iter()
            .fold(Vec::new(), |all, photo| merged(&all, photo.clone()));
        let added = event(PHOTOS_ADDED, json!({ "evidence": evidence }));
        maker
            .store(&self.db, &stream, facts.len() as i64, &[added])
            .await
            .map(drop)
    }
}

impl Seller<'_> {
    fn maker(&self) -> Maker {
        Maker::new(self.caller, self.trace.clone(), self.commits.clone())
    }
}

fn unkept(miss: Miss) -> Failed {
    Failed(format!("the photos of a corrected card: {}", miss.code()))
}

/// The one draft that is made of a withdrawn listing for an item.
fn draft_of(item: &str, source: &str) -> String {
    derived("lst", [item, source])
}

/// `derivedId`
fn derived(prefix: &str, parts: [&str; 2]) -> String {
    let [first, second] = parts;
    let named = js::stringify(&json!(["slab-correction", prefix, first, second]));
    let digest = Sha256::digest(named.as_bytes());
    let letters = digest.iter().take(26).enumerate().map(|(at, byte)| {
        let most = if at == 0 { 7 } else { 31 };
        char::from(ALPHABET[usize::from(byte & most)])
    });
    format!("{prefix}_{}", letters.collect::<String>())
}

fn lacks_photos(draft: &Value, source: &Known) -> bool {
    let has_none = draft["evidence"].as_array().is_none_or(Vec::is_empty);
    draft["status"] == "draft" && has_none && active(source.photos()).next().is_some()
}

/// The copy that is kept of a photo, then its sizes.
fn pictures(photo: &Value) -> impl Iterator<Item = &Value> {
    let set = &photo["assetSet"];
    let sizes = set["variants"].as_array().into_iter().flatten();
    iter::once(&set["source"]).chain(sizes)
}

/// `copyPhoto`: the photo as the listing `id` has it. None where one of its files is gone. The same photo gets the
/// same files each time, so a copy that stopped leaves nothing behind.
async fn copied(files: &Files, id: &str, photo: &Value) -> Result<Option<Value>, Failed> {
    let old = photo["photoId"].as_str().ok_or_else(rows::unread)?;
    let new = derived("lpho", [id, old]);
    let copies = pictures(photo).map(|picture| {
        let key = picture["storageKey"].as_str()?;
        let bytes = picture["byteSize"].as_u64()?;
        let file = key.rsplit('/').next().unwrap_or_default();
        Some(Copied {
            from: key.to_owned(),
            to: format!("marketplace/listings/{id}/{new}/{file}"),
            most: usize::try_from(bytes).ok()?,
        })
    });
    let copies: Option<Vec<_>> = copies.collect();
    let copies = copies.ok_or_else(rows::unread)?;
    let bytes = copies.iter().map(|copy| copy.most).sum();
    room::makes(bytes).await.map_err(Failed::from)?;
    let read: Option<Vec<_>> = files
        .copies(&copies)
        .await
        .map_err(unkept)?
        .into_iter()
        .collect();
    let Some(read) = read else {
        return Ok(None);
    };
    let placed = pictures(photo).zip(copies.iter().zip(read));
    let mut placed = placed.map(|(picture, (copy, address))| {
        let members = PICTURE.into_iter().filter_map(|name| {
            let member = match name {
                "storageKey" => copy.to.as_str().into(),
                "publicUrl" => address.as_str().into(),
                name => picture.get(name)?.clone(),
            };
            Some((name.to_owned(), member))
        });
        Value::Object(members.collect::<Map<_, _>>())
    });
    let source = placed.next().unwrap_or_default();
    let sizes: Value = placed.collect();
    let mut photo = photo.clone();
    photo["photoId"] = new.into();
    photo["replacesPhotoId"] = Value::Null;
    photo["assetSet"]["source"] = source;
    photo["assetSet"]["variants"] = sizes;
    Ok(Some(photo))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// As a listing's events leave a photo.
    fn photo(id: &str) -> Value {
        let mut photo = crate::photos::tests::photo(id);
        photo["status"] = "active".into();
        photo
    }

    fn known(state: Value) -> Known {
        Known {
            id: "lst_1".into(),
            state,
        }
    }

    /// Worked out with `derivedId`.
    #[test]
    fn a_draft_and_its_photos_have_the_ids_the_typescript_gives_them() {
        let draft = draft_of("inv_2", "lst_1");
        assert_eq!(draft, "lst_00J8XPXZN7MT39N0N0AMYCB7KN");
        let photo = derived("lpho", [&draft, "lpho_1"]);
        assert_eq!(photo, "lpho_625NCD1HWTKEW14EWXNYHB3XDC");
    }

    #[test]
    fn a_draft_is_made_of_a_listing_that_was_on_sale_here_and_not_taken_down() {
        let usable = json!({
            "publicationScope": "native",
            "priceAmount": "12.00",
            "priceCurrencyCode": "USD",
            "listingEnforcement": null,
        });
        assert!(known(usable.clone()).is_usable());
        for (name, value) in [
            ("publicationScope", json!("channel-only")),
            ("priceAmount", Value::Null),
            ("priceCurrencyCode", json!("")),
            ("listingEnforcement", json!({ "sourceActionId": "a" })),
        ] {
            let mut state = usable.clone();
            state[name] = value;
            assert!(!known(state).is_usable(), "{name}");
        }
    }

    #[test]
    fn only_a_draft_without_a_photo_takes_those_of_its_source() {
        let shown = known(json!({ "evidence": [photo("lpho_1")] }));
        let draft =
            |status: &str, evidence: Value| json!({ "status": status, "evidence": evidence });
        assert!(lacks_photos(&draft("draft", json!([])), &shown));
        assert!(!lacks_photos(&draft("active", json!([])), &shown));
        assert!(!lacks_photos(
            &draft("draft", json!([photo("lpho_2")])),
            &shown
        ));
        let mut gone = photo("lpho_1");
        gone["status"] = "removed".into();
        for none in [json!([]), json!([gone])] {
            let source = known(json!({ "evidence": none }));
            assert!(!lacks_photos(&draft("draft", json!([])), &source));
        }
    }

    #[test]
    fn a_refusal_keeps_the_words_of_the_listing_and_a_precondition_is_a_failure() {
        use crate::listing_changes::Stop;
        let refused = |words: &str| Undone::Refused(words.into());
        assert_eq!(
            Undone::from(Stop::Refused(Refused::NoItem)),
            refused("Inventory item not found.")
        );
        assert_eq!(
            Undone::from(Refused::Certificate.because("No.")),
            refused("No.")
        );
        assert_eq!(
            Undone::from(Stop::Overtaken),
            Undone::Overtaken(BEHIND.into())
        );
        let unanswered = Stop::Unanswered(Failed("late".into()));
        assert_eq!(Undone::from(unanswered), Undone::Unconfirmed("late".into()));
        for failed in [
            Refused::Rejected,
            Refused::Snapshot,
            Refused::Unplaced,
            Refused::Address,
        ] {
            assert!(matches!(
                Undone::from(Stop::Refused(failed)),
                Undone::Failed(_)
            ));
        }
    }

    #[test]
    fn photos_are_brought_only_where_a_bucket_keeps_them() {
        let all = |name: &str| match name {
            photo_files::PATH_STYLE => None,
            "MARKETPLACE_LISTING_PHOTO_STORAGE_KIND" => Some("s3".to_owned()),
            photo_files::ENDPOINT | "MARKETPLACE_LISTING_PHOTO_PUBLIC_BASE_URL" => {
                Some("https://photos.test".to_owned())
            }
            _ => Some("nyc3".to_owned()),
        };
        assert!(is_open(all));
        for name in SETTINGS {
            let is_needed = ![photo_files::PATH_STYLE, photo_files::ENDPOINT].contains(&name);
            let without = |asked: &str| all(asked).filter(|_| asked != name);
            assert_eq!(!is_open(without), is_needed, "{name}");
        }
    }
}
