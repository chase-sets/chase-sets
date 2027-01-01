//! What agents do with a checkout session at `/mcp`: the two tools of `cart/api/mcp.ts` that change one. The host keeps
//! their keys, and runs a call once under its key.

use super::tools::{NO_DRY_RUN, SIGNED_OUT, told};
use crate::{
    NAME, Row,
    routes::{CANCEL, DESTINATION, account},
    sell_list::addresses,
    session_address::placed,
    session_cancel::cancelled,
    session_change::{Chooser, OVERTAKEN, TOO_LARGE, with_commits},
    session_state::Stop,
};
use chase_sets_api_mounts::{
    Caller, Commits, Failed, Hosted,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools, id_of},
    coerce,
    launch::{CLOSED, Checkout},
};
use chase_sets_easypost::EasyPost;
use chase_sets_event_store::{Context, Pool};
use chase_sets_inventory_api::for_checkout::Holds;
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

const SELECT: &str = "checkout.select-saved-address";
const GIVE_UP: &str = "checkout.cancel-session";

/// What an agent is told of an address while nobody may check out yet.
pub(crate) const NOT_OPEN: &str = "checkout_closed";
pub(crate) const NO_ADDRESS: &str = "Saved shipping address not found.";
pub(crate) const NOT_CHOSEN: &str = "Confirm the suggested shipping address before continuing.";
pub(crate) const MOVED_ON: &str = "Expected stream version does not match current version.";

const fn tool(name: &'static str, path: &'static str) -> Tool {
    Tool {
        name,
        same_as: (Method::POST, path),
        answers_once: false,
        reads_too: &[],
    }
}

pub static SESSION_TOOLS: Tools = Tools {
    context: NAME,
    tools: &[tool(SELECT, DESTINATION), tool(GIVE_UP, CANCEL)],
    runs: |hosted| Arc::new(Sessions::new(hosted)),
};

struct Sessions {
    db: Pool,
    holds: Holds,
    /// Who knows whether mail can be delivered to an address, where this host may ask.
    easypost: Option<EasyPost>,
    checkout: Checkout,
}

impl Runs for Sessions {
    /// Where nobody can be asked about an address, the TypeScript API chooses it.
    fn makes_too(&self, tool: &Tool) -> Option<&'static [(Method, &'static str)]> {
        (tool.name != SELECT || self.easypost.is_some()).then_some(&[])
    }

    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.change(&call).await })
    }
}

impl Sessions {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            holds: Holds::new(hosted),
            easypost: account(hosted),
            checkout: Checkout::told(hosted.setting(CLOSED)),
        }
    }

    async fn change(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let is_choice = call.tool.name == SELECT;
        if is_choice && matches!(self.checkout, Checkout::Closed) {
            return Err(told(NOT_OPEN));
        }
        if call.arguments.get("dryRun") == Some(&Value::Bool(true)) {
            return Err(told(NO_DRY_RUN));
        }
        // The host has seen that the account named is the caller's.
        let caller = call.caller.as_ref();
        let caller = caller.filter(|caller| !caller.account_id.is_empty());
        let caller = caller.ok_or_else(|| told(SIGNED_OUT))?;
        let account = id_of(Some(caller.account_id.clone()), "accountId", "acc")?;
        let session = call.id("sessionId", "chk")?;
        let context = Context {
            tenant_id: caller.tenant_id.clone(),
            performed_by_user_id: caller.user_id.clone(),
            for_account_id: account.clone(),
            // As in `createActorEventStoreContext`.
            trace: None,
        };
        let who = Chooser {
            db: &self.db,
            // An agent is told of a commit in what it is told.
            commits: &Commits::default(),
            context: &context,
            session: &session,
            buyer: &account,
        };
        if is_choice {
            self.choose(&who, call).await
        } else {
            self.give_up(&who, caller, call).await
        }
    }

    async fn choose(&self, who: &Chooser<'_>, call: &ToolCall) -> Result<Value, Stopped> {
        let id = call.id("shippingAddressId", "adr")?;
        let saved = addresses(&self.db, who.buyer).await?;
        let saved = saved.iter().find(|row| row["shipping_address_id"] == id);
        let saved = saved.ok_or_else(|| told(NO_ADDRESS))?;
        // The host offers this to nobody where it has no account.
        let easypost = self.easypost.as_ref().ok_or(Stopped::Relayed)?;
        let placed = placed(who, easypost, &named(saved), None).await;
        let (_, stored) = placed.map_err(refused)?.map_err(|_| told(NOT_CHOSEN))?;
        let chosen = json!({
            "accountId": who.buyer,
            "id": who.session,
            "sessionId": who.session,
            "shippingAddressId": id,
            "status": "shipping-address-selected",
            "resourceUri": address_of(who),
        });
        Ok(with_commits(chosen, &stored))
    }

    async fn give_up(
        &self,
        who: &Chooser<'_>,
        caller: &Caller,
        call: &ToolCall,
    ) -> Result<Value, Stopped> {
        let ended = cancelled(who, caller, &self.holds, call.trace.clone()).await;
        let ended = ended.map_err(refused)?;
        let over = json!({
            "accountId": who.buyer,
            "id": who.session,
            "sessionId": who.session,
            "status": ended.status(),
            "cancelledAt": ended.session.get("cancelled_at"),
            "releasedReservationIds": ended.released,
            "resourceUri": address_of(who),
        });
        Ok(with_commits(over, &ended.stored))
    }
}

/// An agent is told of a session that moved on as the event store says it.
fn refused(stop: Stop) -> Stopped {
    match stop {
        Stop::Refused {
            code: OVERTAKEN, ..
        } => told(MOVED_ON),
        // The words of this one are about a cart, and it is none of these.
        Stop::Refused {
            code: TOO_LARGE, ..
        } => Failed("more than an event holds".into()).into(),
        Stop::Refused { message, .. } => Stopped::Told(message.into_owned()),
        Stop::Failed(failed) => failed.into(),
    }
}

fn address_of(who: &Chooser<'_>) -> String {
    let [account, session] = [who.buyer, who.session].map(coerce::encode_uri_component);
    format!("chase-sets://checkout/{account}/sessions/{session}")
}

/// `shippingAddressFromSavedAddress`
fn named(row: &Row) -> Value {
    let said = |column: &str| row.get(column).cloned().unwrap_or_default();
    json!({
        "shippingAddressId": said("shipping_address_id"),
        "name": said("recipient_name"),
        "company": said("company"),
        "line1": said("line1"),
        "line2": said("line2"),
        "city": said("city"),
        "state": said("state"),
        "postalCode": said("postal_code"),
        "country": said("country"),
        "phone": said("phone"),
        "email": said("email"),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::session_change::INVALID;

    #[test]
    fn a_saved_address_is_a_sessions_by_other_names() {
        let Value::Object(row) = json!({
            "shipping_address_id": "adr_1", "account_id": "acc_1", "label": "Home",
            "recipient_name": "Ann", "company": null, "line1": "1 Main St", "line2": "Apt 2",
            "city": "Bend", "state": "OR", "postal_code": "97701", "country": "US",
            "phone": "5551234567", "email": null, "is_default": true, "updated_at": "T1",
        }) else {
            unreachable!()
        };
        assert_eq!(
            named(&row),
            json!({
                "shippingAddressId": "adr_1", "name": "Ann", "company": null, "line1": "1 Main St",
                "line2": "Apt 2", "city": "Bend", "state": "OR", "postalCode": "97701",
                "country": "US", "phone": "5551234567", "email": null,
            })
        );
    }

    #[test]
    fn a_refusal_is_told_in_its_words_and_a_failure_is_not() {
        let words = "Checkout session has been cancelled.";
        let same = refused(Stop::refused(INVALID, words));
        assert_eq!(same, Stopped::Told(words.into()));
        let moved = refused(Stop::refused(OVERTAKEN, "Your checkout changed."));
        assert_eq!(moved, Stopped::Told(MOVED_ON.into()));
        let long = refused(Stop::refused(TOO_LARGE, "This cart is too large."));
        assert!(matches!(long, Stopped::Failed(_)));
        let failed = refused(Stop::Failed(Failed("a detail".into())));
        assert_eq!(failed, Stopped::Failed(Failed("a detail".into())));
    }
}
