# Request actor

Decides who an API request acts as, from its `Cookie` and `Authorization` headers alone. It is
`resolveActorFromRequest` with `fenceAgentGrantActor` around it, over the same tables:

1. A bearer token that begins `cc_` is a connector's and names no actor, whatever else is sent.
2. One that begins `ucp_at_` is an agent's. Its grant must be active before and after the membership
   is read, and it holds what the member it acts for holds, as far as its scopes cover that.
3. The session cookie, else the bearer token, names a Session. The Session's own stream says who it
   is and whether it is over, and its User's authority stream (`generation`) whether it was superseded. A projection
   only supplies the User's status, the membership, the role and the verified email.
4. The guest checkout cookie names a guest, who can do nothing but check out.

A membership counts while it, its account and its User are active. A User whose row has not arrived yet
counts as active.

A member holds the permissions of the role. The five that `permissions.rs` names need a verified
primary email: the User's own contact method for that address says so, and neither the way of signing
in nor a linked login does. A User without a primary email has nothing to verify, and one that Auth's
copy does not have counts as unverified. `withheld` names those of the role's five that this keeps back
from a member.

A Session signed in when its start was stored. Who has no Session, or one with more than one start, has
no such time, and a route that wants a recent sign-in refuses them.

A failure to read any of this is an error, never "no actor". So is a Session of more than 10,000
events. A cookie that cannot be decoded is ignored.

A route that tells somebody who they are asks for more: the capabilities granted to the account, which
only a member with a verified email has, and how far an agent's grant goes. For the admin site neither a
guest nor an agent is anybody, and neither is a Session of a social sign-in, unless it was Google's and made
for that site. These take one more read, so no other request pays for them.

A route that ends a Session asks for the one the request's own token names, whether or not its User may still
act for the account. A route that moves one asks whether its User is a member of the other account.

Not here until a native route needs it: the names a screen shows. Connector and staff receipt-lookup
credentials are resolved elsewhere.
