//! What a check or a new listing is compared with (`readEbayMatchState`).
use super::{Pass, Stop, get};
use crate::{
    Refusal,
    matching::{Link, Scan, Scope},
};
use chase_sets_channels_ebay::postgres::{Credential, current, grant};
use chase_sets_channels_ebay_setup_check_runner::postgres::{selection, setup};
use chase_sets_channels_ebay_setup_runner::Selection;
use chase_sets_projection_runner::{
    js,
    postgres::{
        Error, Handler,
        append::{Context, Decided},
    },
};
use serde::Serialize;
use serde_json::json;
use zeroize::Zeroizing;

/// The seller is who eBay last said they are.
pub(crate) const KNOWN: &str = "SELECT coalesce(subject_fingerprint,'')<>'' FROM channels_ebay_seller_bindings WHERE binding_id=$1";
pub(crate) const HEAD: &str = "SELECT stream_version,payload FROM event_store_events
     WHERE stream_id=$1 AND for_account_id=$2 AND event_type='channels.ebay-listing-scan.completed'
     ORDER BY stream_version DESC LIMIT 1";
pub(crate) const LINK_VERSION: &str = "SELECT max(stream_version) AS version,
       coalesce((array_agg(event_type ORDER BY stream_version DESC)
         FILTER (WHERE event_type<>'channels.channel-listing.publication-blocked'))[1]
         ='channels.channel-listing.existing-ended',true) AS clean
     FROM event_store_events WHERE stream_id=$1";

/// The last check that was committed.
pub struct Head {
    pub version: i64,
    pub scan: Scan,
}

/// The seller's current setup and last listing check, whose binding and Connection stay
/// locked until the transaction ends.
pub struct State {
    pub scope: Scope,
    /// The seller lets Chase Sets read the listings made outside the Inventory API.
    pub census: bool,
    pub setup: Selection,
    pub stream: String,
    pub head: Option<Head>,

    pub token: Zeroizing<String>,
    credential: String,
    connection: i64,
}

/// What of a seller's setup everything here goes by. Their Connection stays locked until the
/// transaction ends.
pub struct Standing {
    pub scope: Scope,
    /// As in `State`.
    pub census: bool,
    pub setup: Selection,
    /// How many events the Connection's stream holds.
    connection: i64,
}

impl State {
    /// What a check stands on: another means that something it read has changed. A renewed
    /// access token is no such change, and a new consent can be one. It is stored as text, so
    /// its members stay in the incumbent's order.
    pub fn fence(&self, scan: Option<i64>) -> Result<String, Error> {
        let (connection, census) = (self.connection, self.census);
        fence(&self.scope, &self.credential, connection, census, scan)
    }

    /// `fence` of the last check that was committed.
    pub fn standing(&self) -> Result<String, Error> {
        self.fence(self.head.as_ref().map(|head| head.version))
    }
}

impl Standing {
    /// What a check of this setup stands on, after the last one that was committed (`State::fence`).
    pub fn fence(&self, credential: &Credential, scan: Option<i64>) -> Result<String, Error> {
        let row = &credential.envelope.row_id;
        fence(&self.scope, row, self.connection, self.census, scan)
    }
}

pub(crate) fn fence(
    scope: &Scope,
    credential: &str,
    connection: i64,
    census: bool,
    scan: Option<i64>,
) -> Result<String, Error> {
    let scan = scan.map(|version| version.to_string());
    let parts = (scope, credential, connection.to_string(), census, scan);
    serde_json::to_string(&parts).map_err(|_| Error::State)
}

/// Reads all of it. A refusal is in the words the seller is told.
pub async fn read(
    pass: &Pass<'_, '_>,
    handler: &Handler<'_>,
    account: &str,
    connection: &str,
) -> Result<State, Stop> {
    // Without a credential of its own, trying again may help. One that is of no use does not
    // get better.
    if current(handler, account, connection).await?.is_none() {
        return Err(Refusal::Incomplete.into());
    }
    let granted = grant(handler, pass.custody, account, connection).await?;
    let granted = granted.ok_or(Refusal::CredentialNotCurrent)?;
    let standing = standing(handler, &granted.credential, account, connection).await?;
    let credential = granted.credential;
    let stream = scans(&standing.scope.binding_id);
    let head = head(handler, &stream, account).await?;
    Ok(State {
        scope: standing.scope,
        census: standing.census,
        setup: standing.setup,
        head,
        stream,

        token: granted.access_token,
        credential: credential.envelope.row_id,
        connection: standing.connection,
    })
}

/// The stream of a seller's checks.
pub fn scans(binding: &str) -> String {
    format!("channels.ebay-listing-scan-{binding}")
}

/// The last check of that stream that was committed.
pub async fn head(
    handler: &Handler<'_>,
    stream: &str,
    account: &str,
) -> Result<Option<Head>, Error> {
    let rows = handler.rows(HEAD, &[&stream, &account]).await?;
    let head = rows.first().map(|row| {
        let scan = get(row, "payload")?;
        Ok(Head {
            version: get(row, "stream_version")?,
            scan: serde_json::from_value(scan).map_err(|_| Error::State)?,
        })
    });
    head.transpose()
}

/// `readEbayMatchState` without the last check: what the seller chose and lets Chase Sets do,
/// for a credential that `current` found in this transaction.
pub async fn standing(
    handler: &Handler<'_>,
    credential: &Credential,
    account: &str,
    connection: &str,
) -> Result<Standing, Stop> {
    let binding = &credential.binding_id;
    let known = handler.rows(KNOWN, &[binding]).await?;
    let known = known.first().map(|row| row.try_get(0));
    if !known
        .transpose()
        .map_err(|_| Error::State)?
        .unwrap_or(false)
    {
        return Err(Refusal::CredentialNotCurrent.into());
    }
    let standing = setup(handler, account, connection).await?;
    let standing = standing.filter(|setup| !setup.paused);
    let standing = standing.ok_or(Refusal::InvalidSelection)?;
    let chosen = selection(handler, account, connection).await?;
    let chosen = chosen
        .filter(|chosen| chosen.generation == standing.generation)
        .filter(|chosen| chosen.connection == connection)
        .ok_or(Refusal::InvalidSelection)?;
    Ok(Standing {
        scope: Scope {
            connection_id: connection.into(),
            binding_id: binding.clone(),
            setup_generation: standing.generation,
            writable: credential.allows("inventoryPublication"),
        },
        census: credential.allows("listingCensus"),
        setup: chosen,
        connection: standing.version,
    })
}

/// Commits what a check found after `loaded` events of its stream.
pub async fn commit(
    handler: &mut Handler<'_>,
    context: &Context,
    stream: &str,
    loaded: i64,
    scan: &impl Serialize,
) -> Result<(), Error> {
    let completed = Decided {
        kind: "channels.ebay-listing-scan.completed",
        payload: serde_json::to_value(scan).map_err(|_| Error::State)?,
    };
    handler.append(context, stream, loaded, &[completed]).await
}

/// Records on the listing's own stream that Chase Sets manages this eBay offer, or that
/// the offer ended (`recordEbayLink`). It is refused where the stream says so already.
pub async fn record(
    handler: &mut Handler<'_>,
    context: &Context,
    link: &Link,
    ending: bool,
) -> Result<(), Stop> {
    let stream = format!("channels.channel-listing-{}", link.channel_listing_id);
    let head = handler.rows(LINK_VERSION, &[&stream]).await?;
    let head = head.first().ok_or(Error::State)?;
    let version: Option<i64> = get(head, "version")?;
    let clean: bool = get(head, "clean")?;
    let fits = if ending {
        version.is_some() && !clean
    } else {
        clean
    };
    if !fits {
        return Err(Refusal::GenerationConflict.into());
    }
    let event = Decided {
        kind: if ending {
            "channels.channel-listing.existing-ended"
        } else {
            "channels.channel-listing.existing-managed"
        },
        payload: serde_json::to_value(link).map_err(|_| Error::State)?,
    };
    let loaded = version.unwrap_or(0);
    Ok(handler.append(context, &stream, loaded, &[event]).await?)
}

/// The seller's places as the stock statement reads them.
pub(crate) fn places(setup: &Selection) -> String {
    let pairs = setup.locations.iter().map(|pair| {
        json!({ "merchantLocationKey": pair.location.id, "storageLocationId": pair.storage })
    });
    js::stringify(&pairs.collect())
}
