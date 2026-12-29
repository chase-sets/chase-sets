# Request actor

Decides who an API request acts as, from its `Cookie` and `Authorization` headers alone. It is
`resolveActorFromRequest` with `fenceAgentGrantActor` around it, over the same tables:

1. A bearer token that begins `cc_` is a connector's and names no actor, whatever else is sent.
2. One that begins `ucp_at_` is an agent's. Its grant must be active before and after the membership
   is read, and it holds the role's permissions that its scopes cover.
3. The session cookie, else the bearer token, names a Session. The Session's own stream says who it
   is and whether it is over, and its User's authority stream whether it was superseded. A projection
   only supplies the User's status, the membership, the role and the verified email.
4. The guest checkout cookie names a guest, who can do nothing but check out.

A membership counts while it, its account and its User are active. A User whose row has not arrived yet
counts as active.

A failure to read any of this is an error, never "no actor". So is a Session of more than 10,000
events. A cookie that cannot be decoded is ignored.

Not here until a native route needs it: when the Session signed in, the account's capability grants,
the permissions withheld with their reason, and the names a screen shows. Connector and staff
receipt-lookup credentials are resolved elsewhere.
