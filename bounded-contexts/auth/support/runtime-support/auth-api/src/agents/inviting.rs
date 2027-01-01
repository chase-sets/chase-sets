//! What agents call at `/mcp` to invite somebody to an account and have the link sent: two tools of
//! `features/invitations/api/mcp.ts` of Identity. Identity stores the invitation first, and then Auth sends the link, as
//! `requestInvitationAcceptanceLink` asks its route to. They are here because Auth knows Identity and not the reverse.

use crate::{
    NAME,
    admission::Admission,
    changes::{Ended, MARKETPLACE},
    invitations::{After, Invitations},
    routes::{IDENTITY, INVITED},
    sites::Sites,
    starting::Lifetimes,
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed, Hosted,
    agent_tools::{Running, Runs, Stopped, Tool, ToolCall, Tools},
    coerce,
};
use chase_sets_event_store::Pool;
use chase_sets_identity_api::{
    agents::changes::{SENT, invited},
    for_auth::ForAuth,
};
use http::Method;
use serde_json::{Value, json};
use std::sync::Arc;

pub static TOOLS: Tools = Tools {
    context: NAME,
    tools: &SENT,
    runs: |hosted| Arc::new(Inviting::new(hosted)),
};

static SENDS: [(Method, &str); 1] = [(Method::POST, INVITED)];

pub(crate) const NOT_SENT: &str =
    "The invitation was saved, but its acceptance email could not be sent.";

struct Inviting {
    db: Pool,
    identity: Pool,
    marketplace: Pool,
    admission: Admission,
    lifetimes: Lifetimes,
    invitations: Invitations,
    sites: Sites,
}

impl Runs for Inviting {
    fn makes_too(&self, _tool: &Tool) -> Option<&'static [(Method, &'static str)]> {
        Some(&SENDS)
    }

    fn run(self: Arc<Self>, call: ToolCall) -> Running {
        Box::pin(async move { self.make(&call).await })
    }
}

impl Inviting {
    fn new(hosted: &Hosted) -> Self {
        Self {
            db: hosted.database(NAME),
            identity: hosted.database(IDENTITY),
            marketplace: hosted.database(MARKETPLACE),
            admission: Admission::of(hosted),
            lifetimes: Lifetimes::of(hosted),
            invitations: Invitations::new(hosted),
            sites: Sites::of(hosted),
        }
    }

    async fn make(&self, call: &ToolCall) -> Result<Value, Stopped> {
        let commits = Commits::default();
        let made = invited((&self.identity, &self.marketplace), call, &commits).await?;
        let sent = self.link(call, &made["id"], commits.position(IDENTITY));
        // Whatever kept it from being sent, the invitation is there, and that is what its caller has to know.
        let why = match sent.await.or_else(Ended::answer) {
            Ok(answer) if answer.status.is_success() => return Ok(made),
            Ok(answer) => answer.status.to_string(),
            Err(failed) => failed.to_string(),
        };
        tracing::warn!(
            r#type = "auth.invitation-acceptance-link.not-sent",
            reason = %why,
            "An invitation was stored and its link was not sent."
        );
        Err(Stopped::told(NOT_SENT))
    }

    /// `POST /invitations/acceptance-link/request`, as it is asked for the caller.
    async fn link(
        &self,
        call: &ToolCall,
        id: &Value,
        stored: Option<i64>,
    ) -> Result<Answer, Ended> {
        let none = || Failed("an invitation was not stored".into());
        let (id, stored) = id.as_str().zip(stored).ok_or_else(none)?;
        let path = format!("/invite/{}", coerce::encode_uri_component(id));
        let body = json!({ "invitationId": id, "landingPath": path });
        let site = self.sites.pages_of(&call.origin);
        let site = site.ok_or_else(|| Failed("a request for no site".into()))?;
        // As at the route, nobody is told what Identity stores for it.
        let (trace, theirs) = (call.trace.as_ref(), Commits::default());
        let identity = ForAuth::new(&self.identity, &self.marketplace, trace.cloned(), &theirs);
        let from = call.address.as_deref().filter(|from| !from.is_empty());
        let from = from.unwrap_or("local");
        let by = (&self.admission, self.lifetimes);
        let after = (After::Position(stored), trace);
        self.invitations
            .link((&self.db, &identity), by, after, &body, (&site, from))
            .await
    }
}
