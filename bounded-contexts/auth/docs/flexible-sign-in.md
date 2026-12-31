# Flexible Sign-In

Auth owns the interactive registration and sign-in journeys. Identity owns the durable User, Contact Method, Verification, Authentication Method, Account, and Membership facts those journeys use.

## Two-Step Sign-In

The first sign-in screen lists the host-configured methods as static information. Method selection follows the identifier step; the list does not reveal account-specific enrollment.

1. The user either starts Social Login or enters one Sign-In Identifier.
2. Auth infers only the identifier kind and presents the strongest compatible host-enabled method first, with secondary methods available after that step.

Auth must not reveal account-specific Authentication Method enrollment before authentication succeeds. Step two uses a fixed, non-enumerating method ladder:

- Email identifier: Passkey, then magic link, then password.
- Phone identifier: Phone Code.

This keeps Passkey as the strongest default for email-backed users while avoiding pre-authentication disclosure of whether a user exists, whether a passkey is enrolled, or which fallback methods are configured for that user.

Password sign-in uses the same generic rejection and one current-cost password derivation for an unknown email, a User with no password credential, and an incorrect password. Registration enumeration (including passkey registration and invitation-mode magic links) is tracked separately in [#10245 [auth] Make registration non-committal: create accounts on a verified email link](https://github.com/chase-sets/chase-sets/issues/10245).

Public `POST /api/auth/guest-checkout/start` always starts without Guest Contact, even if the request supplies an email. Binding Guest Contact through `POST /api/auth/guest-checkout/contact` retains the `409 account_sign_in_required` response and retry-or-sign-in choice for an existing account, with both the guest-claim IP and account limiters.

## Supported Methods

- Passkey
- Phone Code
- Magic link
- Password
- Social Login

Marketplace registration keeps passkey as the first path, but phone code, email magic link, password, and social login are first-class alternatives.

## The First Proof Of An Email Or Phone

A person can register with a password and confirm their email later. Until a User has proven one email or phone, what was set up for it belongs to whoever proves one first. `applyFirstProof` holds that rule, and an email link, a phone code, a social login whose provider verifies the email, an invitation and a guest checkout claim all call it before they verify the contact method and start a Session.

When the browser is already signed in as that User, nothing ends. Otherwise the first proof ends what was set up before it:

- Passkeys and linked logins no longer sign anybody in, and earlier Sessions, unfinished Account selections, connected extensions and linked agents end.
- The password is set aside. It signs nobody in until the person confirms or replaces it.
- Any other email or phone that was there before the proof and has not been confirmed since does not sign anybody in to that User, also while the proof is still being finished. That includes one an operator confirmed before the proof; an operator can confirm it again.
- What the person sees in the Account stays for them to review: the display name, other contact methods, addresses, members and API keys.

An operator who confirms an email or phone verifies it, with every permission that follows, but proves nothing for the person: the first proof the person makes still ends what came before it. Identity tells the two apart by who recorded the confirmation. Auth records a proof as the system; a confirmation by anybody else, also by an operator for their own User, came from the operator screen or tool. `contact-proof` answers this as `provenByPerson`, next to `proven`, which counts every confirmation. It also says when each contact method was last confirmed.

The sign-in answer then carries `firstProof: true`, and the marketplace opens `/account/check-details`, which says what ended and asks for the password. `GET /api/auth/password` answers `needs-confirmation` while one is set aside. `POST /api/auth/password/confirm` with the old password puts it back in use, at the same rate limits as password sign-in, and `POST /api/auth/password` sets another. Skipping the page is safe: the password stays unusable, and password sign-in answers `403 password_needs_confirmation` to somebody who types it correctly.

`auth_first_contact_proofs` keeps one row per User who proved a first contact method; `ended_earlier` says whether the proof ended something. It is Auth's own record, not a projection, so no reset or rebuild may clear it. The row is written together with the changes to Auth's credentials, before anything else ends. It counts as settled when a sign-in follows, so a proof that stopped part way is finished, and told to the person, by the next one.

Every sign-in carries when it began (`SignInEvidence`): the moment its link, code, ceremony or Account selection was stored, or the moment the request read the clock. `requireStandingEvidence` compares it with the recorded proof in the transaction that stores a Session Token, an Account selection, a password or a passkey, under the same lock as the proof. A sign-in that a first proof overtook is therefore refused with `401 sign_in_ended`, whichever finishes first. Agent and extension grants make the same check after they are stored and are taken back.

Whether a person is new is Identity's answer, not Auth's: Auth's copy of a User can lag. `createPersonalIdentity` returns `userExisted`, and a route that proves an address then applies the first-proof rule. Registering an email that already has a User answers `409 email_already_taken` unless the password is the one already stored.

A Session whose primary email is not verified does not hold `memberships.manage` either, so nobody is let into the Account before its email is proven. A linked agent holds no more than the person it acts for, and a User that Auth's copy does not have yet counts as not verified.

## Setting Or Changing A Password

A signed-in person sets or changes their own password with `POST /api/auth/password` (`currentPassword`, `newPassword`).

- Only the person's own Auth Session may do it. Guest checkout and linked agents are refused whatever permissions they carry, and so is a post from another origin.
- A current password that is sent must be right. It can be left out only within `PASSWORD_CHANGE_RECENT_SIGN_IN_MAX_AGE_MINUTES` (10) of the sign-in that started the Session, which is how somebody without a password, or who forgot it, sets one after an email link.
- The new password follows the registration rule, which today only refuses an empty one.
- Wrong current passwords are limited per User and per address, at the same rate as password sign-in.
- The new hash replaces only the hash that was verified. Password sign-in's hash upgrade follows the same rule, so an overlapping sign-in cannot restore the old password.
- The change then ends every other live Session of that User and voids their unfinished Account selections. It revokes each Session by itself; it does not advance the User Session Generation. A password sign-in that overlaps the change checks the stored password again after it starts and ends its own Session if the password no longer matches.
- A request that failed part way can be sent again as it was: for 10 minutes after the change, the new password being stored already counts as the change having been made.

No security notice is sent yet, because Auth has no message for it. Agent grants stay as they are; the person ends those under their agents.

## Adding A Passkey

A signed-in person adds a passkey with `POST /api/auth/passkeys/register` and `addToSignedInUser: true`. That needs what setting a password without the current one needs: the person's own Auth Session, started within the same 10 minutes. Guest checkout, linked agents and posts from another origin are refused before the challenge is used, and so is a request nobody is signed in for. Adding one ends no Session.

The page gives every new passkey a random WebAuthn user id. A device keeps one passkey per site and user id, so with a fixed one, such as the email, a second passkey added on the same device would take the first one's place there while Auth still listed the first and counted it as a way to sign in.

Without `addToSignedInUser` the same call registers a new person, whoever the browser acts for. A shopper with a guest checkout gets a new Account like any visitor, and so does somebody who is already signed in. Nothing is added to the guest checkout, its orders or the signed-in User; saving a guest order to an Account stays the guest checkout claim. Every other registration method works the same way.

## Seeing And Removing Passkeys

`GET /api/auth/passkeys` lists the signed-in person's own passkeys: Auth's id for each, when it was added and when it last signed them in. It never returns the authenticator's credential id, the public key or the counter. The passkey row is written when it is added and at each sign-in, so its last write after that is its last use. `otherWays` names how the person can sign in without any one of them (`password`, `magic-link`, `passkey` for another passkey, or a linked provider's name), which the page says before it removes one. It is read from Auth's own copies; the removal checks again.

`POST /api/auth/passkeys/:id/remove` removes one. It needs what adding one needs, the person's own Auth Session started within the last 10 minutes, and like a password change it is refused without our own `Origin`.

- The only way to sign in stays (`409 last_sign_in_method`). Another way is another passkey, a password, an email address the person has confirmed, which can receive a link, or a linked login whose provider this host has configured and whose ownership claim Identity confirms. An address nobody confirmed does not count, because the link may go to somebody else. A phone code does not count either: Auth cannot tell whether this host sends text messages.
- The check and the removal are one transaction, and a User's removals take turns on an advisory lock, so two at once cannot remove the last two passkeys. Removing a passkey is the only thing that takes a way to sign in away.
- The removal then ends every other live Session of that User and voids their unfinished Account selections, as a password change does. A Session does not record which passkey started it. Agent grants stay.
- A sign-in that overlaps the removal looks for the passkey again after it starts and ends its own Session if it is gone. It answers as for a passkey Auth never knew.
- Removing the last passkey turns the `passkey` Authentication Method off in Identity with `identity.user.auth-method-disabled`. Identity keeps the ids of the passkeys a User ever registered; nothing signs in with them.
- The same request can be sent again, and finishes a removal that failed part way. A passkey that is not the person's, or is already gone, gets the same answer and changes nothing.

The authenticator keeps its own copy, so a phone or password manager may still offer a removed passkey until the person deletes it there.

A refused `POST /api/auth/passkeys/sign-in` is a 401 with one of three codes, and none depends on whether the typed email has an account:

- `passkey_unknown`: Auth has no such passkey. The page asks the browser to stop offering it with `PublicKeyCredential.signalUnknownCredential`, where that exists, naming only the credential id the browser itself sent.
- `passkey_refused`: the passkey is not of the email's User, or its signature did not verify. The browser is told nothing, because the passkey may still sign somebody in.
- `passkey_challenge_expired`: the challenge ran out or was used. Registering answers this too, also for a credential it cannot verify.

## Phone Code

A phone-code journey starts with `/api/auth/phone-code/request`. Auth normalizes the phone number, stores a short-lived challenge, and enqueues a security notification through `notification_outbox` with an `sms` channel.

The code is consumed through `/api/auth/phone-code/consume`. Existing users are resolved through Auth's Identity projection phone lookup. Unknown users are created only after the code is verified, at which point Identity records the verified phone Contact Method and enables the `sms-code` Authentication Method.

Auth must not call SMS providers directly. Platform worker dispatches notification outbox deliveries through noop adapters locally or Twilio adapters when mobile messaging is configured.

## Switched Off Methods

An operator can switch an Authentication Method off for one person. From then on Auth refuses it on every journey, asking Identity's own record of the User (`contact-proof`) before anything changes. A refusal reads like a wrong password, a wrong code, an unknown link or a refused passkey. When Identity does not answer, nobody is signed in.

Proving an email or a phone, accepting an invitation or claiming a guest order never turns a method on again. Setting a password, adding a passkey or linking a login does, when the person is signed in and their Session was started another way. Open Sessions stay: ending them is a separate step. A method that is switched off does not count as another way to sign in when a passkey is removed.

## Email Compatibility

Email magic link, password, and passkey flows remain available. Existing email-backed users continue to project into Auth email lookup tables, while phone-backed users may have no primary email.
