//! Marketplace's sign-in page (`SignInPage`), its registration page (`RegisterPage`), its account
//! selection (`AccountSelectPage`), an invitation (`InvitePage`) and a sign-in link that could not sign
//! in (`LinkFailed`) or makes an account and asks for its terms (`LinkTerms`).
//!
//! They share one narrow column: a title, what went wrong or was sent, one card with the step's own
//! form and its one primary button, and the way to the other page under it. Each step is an address,
//! each method a link and each action a form. A passkey's form is the shared passkey step's
//! (`platform::auth::passkey`): its script runs the browser's WebAuthn before the form is sent.
use corten::{form::Within, prelude::*, view::Id};
use platform::{
    auth::passkey,
    buttons::{outline, primary},
    heading::{PageTitle, PartTitle},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        card::{CardPanel, CardSize, CardSurface},
        checkbox::Checkbox,
        field::Field,
        input::Input,
        segmented::{SegmentedLinks, SegmentedWidth},
    },
};

corten::script::script!(pub mod analytics = "register_analytics.js");

use super::form_fields::{FormField, Kind as InputKind};
use crate::{
    app::url,
    email_verification::Purpose,
    invite::{self, AcceptForm, Invitation, InviteScreen, Phase},
    register::{self, Join, RegisterForm, RegisterScreen},
    registration_consent::{Shown, Terms},
    sign_in::{
        Ask, Back, DEFAULT_SUCCESS, Journey, Label as _, Link, MagicForm, Membership, Method, Notice, SelectForm, SignInForm,
        SignInScreen, Verifying, safe_return_to, social_start,
    },
    text::Pilot,
};

/// The form asking for an email or phone.
#[derive(Id, Clone, Copy)]
struct IdentifierFormId;

/// The form that signs in.
#[derive(Id, Clone, Copy)]
struct SignInFormId;

/// The form that creates an account.
#[derive(Id, Clone, Copy)]
struct RegisterFormId;

/// The form that accepts an invitation.
#[derive(Id, Clone, Copy)]
struct AcceptFormId;

/// The card a step's form is in.
fn panel() -> CardPanel {
    CardPanel { size: CardSize::Md, surface: CardSurface::Raised }
}

/// The terms of a new account, in the form that makes it: the server's answer, sent back as it came,
/// and one checkbox that names its policies, each with a link to read it. Nothing is drawn where
/// nothing is asked, and only the server's answer when it asks for no policy.
#[component(css = SignInPage)]
fn Agreement<'a>(p: Pilot, terms: &'a Terms, raw: FieldName<String>, agree: FieldName<String>) -> impl Render {
    html! {
        if let Some(shown) = terms.shown() {
            <input type="hidden" name={raw} value={&shown.raw}>
            if !shown.policies.is_empty() {
                <div class={Consent}>
                    <Checkbox label={&agreed_to(p, shown)}>
                        <input type="checkbox" name={agree} value="on" checked={shown.agreed} required>
                    </Checkbox>
                    <ul>
                        for (name, href) in &shown.policies {
                            <li><a class={More} href={href} target="_blank" rel="noreferrer">{p.sign_in_terms_read(name)}</a></li>
                        }
                    </ul>
                </div>
            }
        }
    }
}

/// The same, already agreed to on the step before.
#[component(css = SignInPage)]
fn Agreed<'a>(terms: &'a Terms, raw: FieldName<String>, agree: FieldName<String>) -> impl Render {
    html! {
        if let Some(shown) = terms.shown() {
            <input type="hidden" name={raw} value={&shown.raw}>
            if !shown.policies.is_empty() {
                <input type="hidden" name={agree} value="on">
            }
        }
    }
}

/// "I agree to the Terms of Service and Privacy Policy."
fn agreed_to(p: Pilot, shown: &Shown) -> String {
    let names: Vec<&str> = shown.policies.iter().map(|(name, _)| *name).collect();
    let policies = match names.as_slice() {
        [first @ .., last] if !first.is_empty() => {
            p.sign_in_terms_and(crate::text::pilot::SignInTermsAnd { policies: &first.join(", "), last }).to_string()
        }
        names => names.concat(),
    };
    p.sign_in_terms_agree(&policies).to_string()
}

/// The terms could not be shown, so there is no form that makes an account.
#[component(css = SignInPage)]
fn NoTerms<'a>(p: Pilot, again: &'a str) -> impl Render {
    html! {
        <Said variant={AlertVariant::Warning} title={p.sign_in_terms_unavailable()} text={p.sign_in_terms_unavailable_about()} />
        <a class={outline()} href={again}>{p.sign_in_terms_retry()}</a>
    }
}

/// Google and Facebook, under the page's own form. Each link takes `data-reload`: the start is a
/// redirect to the provider, not a page, so a touch or a hover must not prefetch it and a click must
/// not fetch it as a page first.
#[component(css = SignInPage)]
fn Social<'a>(p: Pilot, journey: Journey, return_to: &'a str) -> impl Render {
    html! {
        <p class={Or}><span>{p.sign_in_or()}</span></p>
        <div class={Providers}>
            <a class={outline()} href={&social_start("google", journey, return_to)} data-reload>{p.sign_in_google()}</a>
            <a class={outline()} href={&social_start("facebook", journey, return_to)} data-reload>{p.sign_in_facebook()}</a>
        </div>
    }
}

/// The same under a form that asks for the terms: its buttons send that form, so its checkbox
/// answers for them too. The form's other fields may stay empty.
#[component(css = SignInPage)]
fn SocialAgreed(p: Pilot) -> impl Render {
    let provider = RegisterForm::FIELDS.provider;
    html! {
        <p class={Or}><span>{p.sign_in_or()}</span></p>
        <div class={Providers}>
            <button type="submit" class={outline()} form={RegisterFormId} name={provider} value="google" formnovalidate>
                {p.sign_in_google()}
            </button>
            <button type="submit" class={outline()} form={RegisterFormId} name={provider} value="facebook" formnovalidate>
                {p.sign_in_facebook()}
            </button>
        </div>
    }
}

/// Something the page calls out over its form: a title and a sentence.
#[component(css = SignInPage)]
fn Said<'a>(variant: AlertVariant, title: &'a str, text: &'a str) -> impl Render {
    html! {
        <Alert variant={variant} emphasis={AlertEmphasis::Soft}>
            <strong>{title}</strong>
            <p>{text}</p>
        </Alert>
    }
}

/// Why a form was refused, read first when the page comes back.
#[component(css = SignInPage)]
fn Refused<'a>(title: &'a str, text: &'a str) -> impl Render {
    let said = html! { <Said variant={AlertVariant::Destructive} title={title} text={text} /> };
    html! { <div class={Trouble} tabindex="-1" autofocus>{said}</div> }
}

/// What the passkey step shows and moves focus to when the browser could not use a passkey.
#[component(css = SignInPage)]
fn PasskeyTrouble<'a>(warning: Ref<el::HTMLDivElement>, title: &'a str, text: &'a str) -> impl Render {
    let said = html! { <Said variant={AlertVariant::Warning} title={title} text={text} /> };
    html! { <div ref={warning} class={Trouble} tabindex="-1" hidden>{said}</div> }
}

/// A password, or a code texted to a phone, focused because it is all the step asks for.
#[component(css = SignInPage)]
fn Secret<'a, I: Id>(
    label: &'a str,
    name: FieldName<String>,
    code: bool,
    auto: &'a str,
    hint: &'a str,
    focus: bool,
    errors: &'a Within<'a, I>,
) -> impl Render {
    html! {
        <Field id={errors.id(name)} label={label} hint={hint} error={errors.message(name)}>
            <input
                class={Input {}}
                type={if code { "text" } else { "password" }}
                autocomplete={auto}
                inputmode={code.then_some("numeric")}
                autofocus={focus}
                required
                {..errors.control(name).hint()}
            >
        </Field>
    }
}

/// Signing in: the email or phone first, then a way to prove it.
#[component(css)]
pub fn SignInPage<'a>(p: Pilot, screen: &'a SignInScreen) -> impl Render {
    let join = Join { return_to: screen.ask.return_to.clone(), ..Join::default() };
    let sent = match (&screen.notice, &screen.identifier) {
        (Some(Notice::MagicLinkSent), Some((to, _))) => Some((p.sign_in_link_sent(), p.sign_in_link_sent_about(to).to_string())),
        (Some(Notice::PhoneCodeSent { .. }), Some((to, _))) if screen.error.is_none() => {
            Some((p.sign_in_code_sent(), p.sign_in_code_sent_about(to).to_string()))
        }
        _ => None,
    };
    html! {
        <div class={Page}>
            <header class={Header}>
                <h1 class={PageTitle {}}>{p.sign_in_title()}</h1>
                match &screen.identifier {
                    Some((identifier, _)) => {
                        <div class={Who}>
                            <p>{p.sign_in_as(identifier)}</p>
                            <a class={More} href={url::SignIn { ask: screen.ask.change() }}>{p.sign_in_change()}</a>
                        </div>
                    }
                    None => { <p>{p.sign_in_about()}</p> }
                }
            </header>
            if let Some((title, text)) = screen.context {
                <Said variant={AlertVariant::Info} title={title} text={text} />
            }
            if let Some(error) = screen.error.as_deref().or(screen.social_error) {
                <Said variant={AlertVariant::Destructive} title={p.sign_in_failed()} text={error} />
            }
            if let Some((title, text)) = &sent {
                <Said variant={AlertVariant::Success} title={title} text={text} />
            }
            <section class={(panel(), Body)}>
                if let (Some((identifier, _)), Some(method)) = (&screen.identifier, screen.method) {
                    <Challenge p={p} screen={screen} identifier={identifier} method={method} />
                } else {
                    <Start p={p} ask={&screen.ask} />
                }
            </section>
            <p class={Foot}>
                {p.sign_in_new_here()}
                " "
                <a class={More} href={url::Register { join }}>{p.sign_in_create()}</a>
            </p>
        </div>
    }
}

/// Verifying the email of someone already signed in: the one thing to do is send the link to it.
#[component(css = SignInPage)]
pub fn VerifyEmailPage<'a>(p: Pilot, screen: &'a SignInScreen, verifying: &'a Verifying) -> impl Render {
    let email = &verifying.email;
    let sent = screen.notice == Some(Notice::MagicLinkSent);
    let from = || verifying.return_to.clone();
    let (title, back, home) = match verifying.purpose {
        Purpose::CancelPurchase => (p.sign_in_context_cancel(), p.sign_in_verify_back_purchase(), from()),
        Purpose::PayPurchase => (p.sign_in_context_pay(), p.sign_in_verify_back_purchase(), from()),
        Purpose::PayCheckout => (p.sign_in_context_checkout(), p.sign_in_verify_back_checkout(), from()),
        Purpose::Sell if from().starts_with("/items/") => (p.sign_in_context_sell(), p.sign_in_verify_back_item(), from()),
        // A selling page would only send them here again.
        Purpose::Sell => (p.sign_in_context_sell(), p.sign_in_verify_back_desk(), url::Desk.href()),
    };
    html! {
        <div class={Page}>
            <header class={Header}>
                <h1 class={PageTitle {}}>{title}</h1>
                if !sent {
                    <p>{p.sign_in_verify_about(email)}</p>
                }
            </header>
            if let Some(error) = screen.error.as_deref() {
                <Refused title={p.sign_in_verify_failed()} text={error} />
            }
            if sent {
                <Said
                    variant={AlertVariant::Success}
                    title={p.sign_in_link_sent()}
                    text={&p.sign_in_verify_sent(email).to_string()}
                />
            }
            <section class={(panel(), Body)}>
                <LinkForm
                    p={p}
                    ask={&screen.ask}
                    identifier={email}
                    sent={sent}
                    about={p.sign_in_verify_link()}
                    send={p.sign_in_verify_send()}
                />
            </section>
            <p class={Foot}><a class={More} href={&home}>{back}</a></p>
        </div>
    }
}

/// Sending the emailed link, or sending it again.
#[component(css = SignInPage)]
fn LinkForm<'a>(p: Pilot, ask: &'a Ask, identifier: &'a str, sent: bool, about: &'a str, send: &'a str) -> impl Render {
    let f = SignInForm::FIELDS;
    html! {
        <form class={Form} method="post" action={url::SignIn { ask: ask.clone() }}>
            <input type="hidden" name={f.intent} value="magic-link-request">
            <input type="hidden" name={f.email} value={identifier}>
            if sent {
                <p class={About}>{p.sign_in_link_wait()}</p>
                <button type="submit" class={outline()}>{p.sign_in_link_again()}</button>
            } else {
                <p class={About}>{about}</p>
                <button type="submit" class={primary()}>{send}</button>
            }
        </form>
    }
}

/// The first step: an email or phone (a GET to the page, which offers its methods), or a social
/// account.
#[component(css = SignInPage)]
fn Start<'a>(p: Pilot, ask: &'a Ask) -> impl Render {
    let f = Ask::FIELDS;
    let e = Within::none(IdentifierFormId);
    let return_to = safe_return_to(ask.return_to.as_deref(), DEFAULT_SUCCESS);
    html! {
        <form id={IdentifierFormId} class={Form} method="get" action={url::SignIn::default()}>
            if let Some(back) = &ask.return_to {
                <input type="hidden" name={f.return_to} value={back}>
            }
            <input type="hidden" name={f.sign_in_method} value={ask.first_method().key()}>
            <Field id={e.id(f.sign_in_identifier)} label={p.sign_in_identifier()} hint="" error="">
                <input
                    class={Input {}}
                    type="text"
                    autocomplete="username"
                    autocapitalize="none"
                    spellcheck="false"
                    required
                    {..e.control(f.sign_in_identifier).hint()}
                >
            </Field>
            <button type="submit" class={primary()}>{p.sign_in_continue()}</button>
        </form>
        <Social p={p} journey={Journey::SignIn} return_to={&return_to} />
    }
}

/// The second step: a link per method the identifier offers, and the shown method's form.
#[component(css = SignInPage)]
fn Challenge<'a>(p: Pilot, screen: &'a SignInScreen, identifier: &'a str, method: Method) -> impl Render {
    let f = SignInForm::FIELDS;
    let e = Within::none(SignInFormId);
    let ask = &screen.ask;
    let methods = screen.identifier.as_ref().map_or(&[][..], |(_, kind)| kind.methods());
    let sent = screen.notice == Some(Notice::MagicLinkSent);
    let token_id = match &screen.notice {
        Some(Notice::PhoneCodeSent { token_id }) => Some(token_id.as_str()),
        _ => None,
    };
    html! {
        if methods.len() > 1 {
            <nav class={(SegmentedLinks { width: SegmentedWidth::Fill }, Methods)} aria-label={p.sign_in_method()}>
                for choice in methods {
                    <a
                        href={url::SignIn { ask: ask.with_method(*choice) }}
                        aria-current={(*choice == method).then_some("page")}
                    >
                        {choice.label(p)}
                    </a>
                }
            </nav>
        }
        match method {
            Method::Password => {
                <form id={SignInFormId} class={Form} method="post" action={url::SignIn { ask: ask.clone() }}>
                    <input type="hidden" name={f.intent} value="password">
                    <input type="hidden" name={f.email} value={identifier}>
                    <Secret
                        label={p.sign_in_password()}
                        name={f.password}
                        code={false}
                        auto="current-password"
                        hint=""
                        focus={true}
                        errors={&e}
                    />
                    <button type="submit" class={primary()}>{p.sign_in_submit()}</button>
                </form>
            }
            Method::MagicLink => {
                <LinkForm
                    p={p}
                    ask={ask}
                    identifier={identifier}
                    sent={sent}
                    about={p.sign_in_link_about()}
                    send={p.sign_in_link_send()}
                />
            }
            Method::PhoneCode => {
                // The code's form once a code is sent: it sends the request's id back.
                if let Some(token_id) = token_id {
                    <form id={SignInFormId} class={Form} method="post" action={url::SignIn { ask: ask.clone() }}>
                        <input type="hidden" name={f.intent} value="phone-code-consume">
                        <input type="hidden" name={f.token_id} value={token_id}>
                        <input type="hidden" name={f.phone} value={identifier}>
                        <Secret
                            label={p.sign_in_code()}
                            name={f.code}
                            code={true}
                            auto="one-time-code"
                            hint=""
                            focus={true}
                            errors={&e}
                        />
                        <Agreement p={p} terms={&screen.terms} raw={f.terms} agree={f.agree} />
                        <button type="submit" class={primary()}>{p.sign_in_submit()}</button>
                    </form>
                }
                <form class={Form} method="post" action={url::SignIn { ask: ask.clone() }}>
                    <input type="hidden" name={f.intent} value="phone-code-request">
                    <input type="hidden" name={f.phone} value={identifier}>
                    if token_id.is_some() {
                        <button type="submit" class={outline()}>{p.sign_in_code_again()}</button>
                    } else {
                        <p class={About}>{p.sign_in_code_about()}</p>
                        <button type="submit" class={primary()}>{p.sign_in_code_send()}</button>
                    }
                </form>
            }
            Method::Passkey => {
                <PasskeyForm p={p} ask={ask} identifier={identifier} unknown={screen.unknown_passkey.as_deref()} />
            }
        }
    }
}

/// Signing in with a passkey: the passkey step signs a challenge for the identifier and sends the
/// form with the credential. The browser is asked to forget an `unknown` one, which Auth does not have.
#[component(css = SignInPage)]
fn PasskeyForm<'a>(p: Pilot, ask: &'a Ask, identifier: &'a str, unknown: Option<&'a str>) -> impl Render {
    let f = SignInForm::FIELDS;
    let (challenge_id, challenge, credential_id, response, button, warning) = refs();
    let parts = passkey::Parts { challenge_id, challenge, credential_id, response, button, warning };
    let challenges = url::PasskeyChallenge.href();
    html! {
        <form
            class={Form}
            method="post"
            action={url::SignIn { ask: ask.clone() }}
            on:connect={unknown.map(passkey::forget)}
            on:submit={passkey::signIn(event, target, parts, &challenges, identifier)}
        >
            <input type="hidden" name={f.intent} value="passkey-sign-in">
            <input type="hidden" name={f.email} value={identifier}>
            <input type="hidden" ref={challenge_id} name={f.challenge_id} value="">
            <input type="hidden" ref={challenge} name={f.challenge} value="">
            <input type="hidden" ref={credential_id} name={f.external_credential_id} value="">
            <input type="hidden" ref={response} name={f.webauthn_response} value="">
            <p class={About}>{p.sign_in_passkey_about()}</p>
            <PasskeyTrouble warning={warning} title={p.sign_in_passkey_trouble()} text={p.sign_in_passkey_trouble_about()} />
            <button ref={button} type="submit" class={primary()}>{p.sign_in_passkey_use()}</button>
        </form>
    }
}

/// The accounts the user may act for, each its own form.
#[component(css = SignInPage)]
pub fn AccountSelectPage<'a>(p: Pilot, memberships: &'a [Membership], error: Option<&'a str>, back: &'a Back) -> impl Render {
    let f = SelectForm::FIELDS;
    html! {
        <div class={Page}>
            <header class={Header}>
                <h1 class={PageTitle {}}>{p.sign_in_choose_title()}</h1>
                <p>{p.sign_in_choose_about()}</p>
            </header>
            if let Some(error) = error {
                <Refused title={p.sign_in_failed()} text={error} />
            }
            <ul class={Accounts}>
                for membership in memberships {
                    <li class={(panel(), Account)}>
                        <div>
                            <h2 class={PartTitle {}}>{&membership.account_name}</h2>
                            <p class={About}>{p.sign_in_choose_role(&membership.role_label)}</p>
                        </div>
                        <form method="post" action={url::AccountSelect { back: back.clone() }}>
                            <input type="hidden" name={f.account_id} value={&membership.account_id}>
                            <button
                                type="submit"
                                class={outline()}
                                aria-label={p.sign_in_choose_use_named(&membership.account_name)}
                            >
                                {p.sign_in_choose_use()}
                            </button>
                        </form>
                    </li>
                }
            </ul>
        </div>
    }
}

/// A sign-in link that could not sign in: why, and another one.
#[component(css = SignInPage)]
pub fn LinkFailed<'a>(p: Pilot, title: &'a str, text: &'a str, again: &'a url::SignIn) -> impl Render {
    html! {
        <div class={Page}>
            <header class={Header}>
                <h1 class={PageTitle {}}>{title}</h1>
                <p>{text}</p>
            </header>
            <a class={primary()} href={again}>{p.sign_in_link_new()}</a>
        </div>
    }
}

/// A sign-in link that makes a new account: the terms, then the account. The link works until they
/// are agreed to.
#[component(css = SignInPage)]
pub fn LinkTerms<'a>(p: Pilot, link: &'a Link, shown: &'a Shown, again: bool) -> impl Render {
    let f = MagicForm::FIELDS;
    let terms = Terms::Shown(shown.clone());
    html! {
        <div class={Page}>
            <header class={Header}>
                <h1 class={PageTitle {}}>{p.sign_in_register_title()}</h1>
                <p>{p.sign_in_terms_link_about()}</p>
            </header>
            if again {
                <Refused title={p.sign_in_register_failed()} text={p.sign_in_terms_needed()} />
            }
            <section class={(panel(), Body)}>
                <form class={Form} method="post" action={url::MagicLink { link: link.clone() }}>
                    <Agreement p={p} terms={&terms} raw={f.terms} agree={f.agree} />
                    <button type="submit" class={primary()}>{p.sign_in_register_submit()}</button>
                </form>
            </section>
        </div>
    }
}

/// Creating an account: a method's form, or a social account. The methods are a row of links.
#[component(css = SignInPage)]
pub fn RegisterPage<'a>(p: Pilot, screen: &'a RegisterScreen) -> impl Render {
    let method = screen.method;
    let ask = Ask { return_to: screen.join.return_to.clone(), ..Ask::default() };
    let sent = match &screen.notice {
        Some(register::Notice::MagicLinkSent) => {
            Some((p.sign_in_link_sent(), p.sign_in_register_link_sent_about(&screen.typed.email).to_string()))
        }
        Some(register::Notice::PhoneCodeSent { .. }) if screen.error.is_none() => {
            Some((p.sign_in_code_sent(), p.sign_in_code_sent_about(&screen.typed.phone).to_string()))
        }
        Some(register::Notice::PasskeyAdded { message }) => Some((p.sign_in_passkey_added(), (*message).to_owned())),
        _ => None,
    };
    html! {
        <div class={Page}>
            <header class={Header}>
                <h1 class={PageTitle {}}>{p.sign_in_register_title()}</h1>
                <p>{p.sign_in_register_about()}</p>
            </header>
            if let Some((title, text)) = screen.context {
                <Said variant={AlertVariant::Info} title={title} text={text} />
            }
            if let Some(error) = screen.error.as_deref().or(screen.social_error) {
                <div on:connect={screen.failed.map(|reason| analytics::failed(method.key(), reason))}>
                    <Refused title={p.sign_in_register_failed()} text={error} />
                </div>
            }
            if let Some((title, text)) = &sent {
                <Said variant={AlertVariant::Success} title={title} text={text} />
            }
            <section class={(panel(), Body)}>
                <nav
                    class={(SegmentedLinks { width: SegmentedWidth::Fill }, Methods)}
                    aria-label={p.sign_in_register_method()}
                    on:connect={analytics::watch(signal, method.key(), screen.opened)}
                >
                    for choice in register::Method::ALL {
                        <a
                            href={url::Register { join: screen.join.with_method(choice) }}
                            aria-current={(choice == method).then_some("page")}
                            on:click={(choice != method).then(|| analytics::choose(event, choice.key()))}
                        >
                            {choice.label(p)}
                        </a>
                    }
                </nav>
                if matches!(screen.terms, Terms::Unavailable) {
                    <NoTerms p={p} again={&url::Register { join: screen.join.with_method(method) }.href()} />
                } else {
                    // Each form's submit, after its own handler: what the analytics count as sent.
                    <div class={Forms} on:submit={analytics::completed(event, method.key())}>
                        <MethodForm p={p} screen={screen} />
                    </div>
                    if screen.terms.asks() {
                        <SocialAgreed p={p} />
                    } else {
                        <Social p={p} journey={Journey::Registration} return_to={&screen.return_to} />
                    }
                }
            </section>
            <p class={Foot}>
                {p.sign_in_register_have()}
                " "
                <a class={More} href={url::SignIn { ask }}>{p.sign_in_submit()}</a>
            </p>
        </div>
    }
}

/// The shown method's form, with what was last typed.
#[component(css = SignInPage)]
fn MethodForm<'a>(p: Pilot, screen: &'a RegisterScreen) -> impl Render {
    let f = RegisterForm::FIELDS;
    let e = Within::none(RegisterFormId);
    let action = url::Register { join: Join { registration_method: None, social_login_error: None, ..screen.join.clone() } };
    let typed = &screen.typed;
    let sent = screen.notice == Some(register::Notice::MagicLinkSent);
    let agreed = screen.terms.shown().is_some_and(|shown| shown.agreed);
    let token_id = match &screen.notice {
        Some(register::Notice::PhoneCodeSent { token_id }) => Some(token_id.as_str()),
        _ => None,
    };
    html! {
        match screen.method {
            register::Method::Passkey => { <RegisterPasskey p={p} action={&action} typed={typed} terms={&screen.terms} /> }
            register::Method::MagicLink => {
                // No name: the link's account is named from its email, whatever is typed here.
                <form id={RegisterFormId} class={Form} method="post" action={&action}>
                    <input type="hidden" name={f.intent} value="magic-link-register">
                    <p class={About}>{p.sign_in_register_link_about()}</p>
                    <FormField
                        label={p.sign_in_email()}
                        name={f.email}
                        value={&typed.email}
                        kind={InputKind::Email}
                        auto="email"
                        required={true}
                        hint={None}
                        errors={&e}
                    />
                    <Agreement p={p} terms={&screen.terms} raw={f.terms} agree={f.agree} />
                    <button type="submit" class={if sent { outline() } else { primary() }}>
                        {if sent { p.sign_in_link_again() } else { p.sign_in_register_link() }}
                    </button>
                </form>
            }
            register::Method::PhoneCode => {
                // The code's form once a code is sent: it sends the request's id back with the name.
                if let Some(token_id) = token_id {
                    <form id={RegisterFormId} class={Form} method="post" action={&action}>
                        <input type="hidden" name={f.intent} value="phone-code-consume">
                        <input type="hidden" name={f.token_id} value={token_id}>
                        <input type="hidden" name={f.display_name} value={&typed.display_name}>
                        <input type="hidden" name={f.phone} value={&typed.phone}>
                        <Secret
                            label={p.sign_in_code()}
                            name={f.code}
                            code={true}
                            auto="one-time-code"
                            hint=""
                            focus={true}
                            errors={&e}
                        />
                        // Agreed to before the code was sent; asked again when the API wants it.
                        if agreed {
                            <Agreed terms={&screen.terms} raw={f.terms} agree={f.agree} />
                        } else {
                            <Agreement p={p} terms={&screen.terms} raw={f.terms} agree={f.agree} />
                        }
                        <button type="submit" class={primary()}>{p.sign_in_register_submit()}</button>
                    </form>
                    <form class={Form} method="post" action={&action}>
                        <input type="hidden" name={f.intent} value="phone-code-request">
                        if agreed {
                            <Agreed terms={&screen.terms} raw={f.terms} agree={f.agree} />
                        }
                        <input type="hidden" name={f.display_name} value={&typed.display_name}>
                        <input type="hidden" name={f.phone} value={&typed.phone}>
                        <button type="submit" class={outline()}>{p.sign_in_code_again()}</button>
                    </form>
                } else {
                    <form id={RegisterFormId} class={Form} method="post" action={&action}>
                        <input type="hidden" name={f.intent} value="phone-code-request">
                        <p class={About}>{p.sign_in_register_code_about()}</p>
                        <DisplayName p={p} typed={typed} errors={&e} />
                        <FormField
                            label={p.sign_in_phone()}
                            name={f.phone}
                            value={&typed.phone}
                            kind={InputKind::Tel}
                            auto="tel"
                            required={true}
                            hint={None}
                            errors={&e}
                        />
                        <Agreement p={p} terms={&screen.terms} raw={f.terms} agree={f.agree} />
                        <button type="submit" class={primary()}>{p.sign_in_code_send()}</button>
                    </form>
                }
            }
            register::Method::Password => {
                <form id={RegisterFormId} class={Form} method="post" action={&action}>
                    <input type="hidden" name={f.intent} value="password">
                    <DisplayName p={p} typed={typed} errors={&e} />
                    <FormField
                        label={p.sign_in_email()}
                        name={f.email}
                        value={&typed.email}
                        kind={InputKind::Email}
                        auto="email"
                        required={true}
                        hint={None}
                        errors={&e}
                    />
                    <FormField
                        label={p.sign_in_password()}
                        name={f.password}
                        value=""
                        kind={InputKind::Password { refused: false }}
                        auto="new-password"
                        required={true}
                        hint={Some(p.sign_in_new_password_hint())}
                        errors={&e}
                    />
                    <Agreement p={p} terms={&screen.terms} raw={f.terms} agree={f.agree} />
                    <button type="submit" class={primary()}>{p.sign_in_register_submit()}</button>
                </form>
            }
        }
    }
}

/// The name a new account shows to others.
#[component(css = SignInPage)]
fn DisplayName<'a>(p: Pilot, typed: &'a RegisterForm, errors: &'a Within<'a, RegisterFormId>) -> impl Render {
    html! {
        <FormField
            label={p.sign_in_display_name()}
            name={RegisterForm::FIELDS.display_name}
            value={&typed.display_name}
            kind={InputKind::Text}
            auto="nickname"
            required={true}
            hint={Some(p.sign_in_display_name_hint())}
            errors={errors}
        />
    }
}

/// Creating an account with a passkey: the passkey step creates one for the email and name typed and
/// sends the form with its credential.
#[component(css = SignInPage)]
fn RegisterPasskey<'a>(p: Pilot, action: &'a url::Register, typed: &'a RegisterForm, terms: &'a Terms) -> impl Render {
    let f = RegisterForm::FIELDS;
    let e = Within::none(RegisterFormId);
    let (challenge_id, challenge, credential_id, response, button, warning) = refs();
    let parts = passkey::Parts { challenge_id, challenge, credential_id, response, button, warning };
    let (email, name) = refs();
    let challenges = url::PasskeyChallenge.href();
    html! {
        <form
            id={RegisterFormId}
            class={Form}
            method="post"
            action={action}
            on:submit={passkey::register(event, target, parts, &challenges, email, name)}
        >
            <input type="hidden" name={f.intent} value="passkey-register">
            <input type="hidden" ref={challenge_id} name={f.challenge_id} value="">
            <input type="hidden" ref={challenge} name={f.challenge} value="">
            <input type="hidden" ref={credential_id} name={f.external_credential_id} value="">
            <input type="hidden" ref={response} name={f.webauthn_response} value="">
            <div class={Advice}>
                <span class={Badge { tone: BadgeTone::Success, emphasis: BadgeEmphasis::Soft }}>{p.sign_in_recommended()}</span>
                <p class={About}>{p.sign_in_register_passkey_about()}</p>
            </div>
            <Field id={e.id(f.display_name)} label={p.sign_in_display_name()} hint={p.sign_in_display_name_hint()} error="">
                <input
                    ref={name}
                    class={Input {}}
                    type="text"
                    autocomplete="nickname"
                    required
                    value={&typed.display_name}
                    {..e.control(f.display_name).hint()}
                >
            </Field>
            <Field id={e.id(f.email)} label={p.sign_in_email()} hint="" error="">
                <input
                    ref={email}
                    class={Input {}}
                    type="email"
                    autocomplete="email"
                    required
                    value={&typed.email}
                    {..e.control(f.email).hint()}
                >
            </Field>
            <PasskeyTrouble
                warning={warning}
                title={p.sign_in_register_passkey_trouble()}
                text={p.sign_in_register_passkey_trouble_about()}
            />
            <Agreement p={p} terms={terms} raw={f.terms} agree={f.agree} />
            <button ref={button} type="submit" class={primary()}>{p.sign_in_register_passkey()}</button>
        </form>
    }
}

/// Accepting an invitation: who sent it and as what, then a passkey or a password; once an attempt
/// has a state of its own, that state and what to do about it.
#[component(css = SignInPage)]
pub fn InvitePage<'a>(p: Pilot, screen: &'a InviteScreen) -> impl Render {
    let action = url::Invite { id: &screen.id, invited: invite::Invited { credential_method: None, ..screen.invited.clone() } };
    html! {
        <div class={Page}>
            if let Some((phase, attempt)) = &screen.phase {
                <Attempt p={p} phase={*phase} attempt={attempt} action={&action} />
            } else {
                match &screen.invitation {
                    Invitation::Pending { invited_by_name, account_name, role_label, email, .. } => {
                        <header class={Header}>
                            <h1 class={PageTitle {}}>{p.sign_in_join_title(account_name)}</h1>
                            <p>
                                {p.sign_in_join_about(crate::text::pilot::SignInJoinAbout { inviter: invited_by_name, role: role_label })}
                            </p>
                            <p>{p.sign_in_join_as(email)}</p>
                        </header>
                        if screen.failed_safe {
                            let why = match screen.method {
                                _ if screen.terms_needed => p.sign_in_terms_needed(),
                                invite::Method::Passkey => p.sign_in_join_failed_passkey(),
                                invite::Method::Password => screen.weak_password.unwrap_or_else(|| p.sign_in_join_failed_about()),
                            };
                            <Refused title={p.sign_in_join_failed()} text={why} />
                        }
                        <section class={(panel(), Body)}>
                            <nav
                                class={(SegmentedLinks { width: SegmentedWidth::Fill }, Methods)}
                                aria-label={p.sign_in_register_method()}
                            >
                                for choice in invite::Method::ALL {
                                    <a
                                        href={url::Invite { id: &screen.id, invited: screen.invited.with_method(choice) }}
                                        aria-current={(choice == screen.method).then_some("page")}
                                    >
                                        {choice.label(p)}
                                    </a>
                                }
                            </nav>
                            if matches!(screen.terms, Terms::Unavailable) {
                                <NoTerms
                                    p={p}
                                    again={&url::Invite { id: &screen.id, invited: screen.invited.with_method(screen.method) }.href()}
                                />
                            } else if screen.method == invite::Method::Passkey {
                                <InvitePasskey p={p} action={&action} email={email} terms={&screen.terms} />
                            } else {
                                <InvitePassword p={p} action={&action} terms={&screen.terms} />
                            }
                        </section>
                    }
                    ended => { <Ended p={p} invitation={ended} /> }
                }
            }
        </div>
    }
}

/// Where an acceptance that is not a session stands: check it again while it may still settle, or
/// sign in.
#[component(css = SignInPage)]
fn Attempt<'a>(p: Pilot, phase: Phase, attempt: &'a str, action: &'a url::Invite<'a>) -> impl Render {
    let f = AcceptForm::FIELDS;
    let (title, about) = phase.words(p);
    let open = !matches!(phase, Phase::AcceptedReauthRequired | Phase::RouteDenied);
    html! {
        <header class={Header} role="status">
            <h1 class={PageTitle {}}>{title}</h1>
            <p>{about}</p>
        </header>
        if open {
            <form class={Form} method="post" action={action}>
                <input type="hidden" name={f.intent} value="status">
                <input type="hidden" name={f.attempt} value={attempt}>
                <button type="submit" class={primary()}>{p.sign_in_join_check()}</button>
            </form>
        }
        <a class={if open { outline() } else { primary() }} href={url::SignIn::default()}>{p.sign_in_submit()}</a>
    }
}

/// An invitation that cannot be accepted any more, and what to do instead.
#[component(css = SignInPage)]
fn Ended<'a>(p: Pilot, invitation: &'a Invitation) -> impl Render {
    let used = *invitation == Invitation::Accepted;
    html! {
        <header class={Header}>
            <h1 class={PageTitle {}}>
                {match invitation {
                    Invitation::Expired => p.sign_in_join_expired(),
                    Invitation::Revoked => p.sign_in_join_revoked(),
                    Invitation::Accepted => p.sign_in_join_used(),
                    _ => p.sign_in_join_unavailable(),
                }}
            </h1>
            <p>{if used { p.sign_in_join_used_about() } else { p.sign_in_join_new_about() }}</p>
        </header>
        if used {
            <a class={primary()} href={url::SignIn::default()}>{p.sign_in_submit()}</a>
        }
    }
}

/// Accepting with a password, the one the user has or a new one.
#[component(css = SignInPage)]
fn InvitePassword<'a>(p: Pilot, action: &'a url::Invite<'a>, terms: &'a Terms) -> impl Render {
    let f = AcceptForm::FIELDS;
    let e = Within::none(AcceptFormId);
    html! {
        <form id={AcceptFormId} class={Form} method="post" action={action}>
            {SubmitKey::field(f.attempt)}
            <Secret
                label={p.sign_in_password()}
                name={f.password}
                code={false}
                auto="new-password"
                hint={p.sign_in_join_password_hint()}
                focus={false}
                errors={&e}
            />
            <Agreement p={p} terms={terms} raw={f.terms} agree={f.agree} />
            <button type="submit" class={primary()}>{p.sign_in_join_password()}</button>
        </form>
    }
}

/// Accepting with a passkey: the passkey step creates one for the invited email and sends the
/// acceptance with its credential, as one attempt.
#[component(css = SignInPage)]
fn InvitePasskey<'a>(p: Pilot, action: &'a url::Invite<'a>, email: &'a str, terms: &'a Terms) -> impl Render {
    let f = AcceptForm::FIELDS;
    let (challenge_id, challenge, credential_id, response, button, warning) = refs();
    let parts = passkey::Parts { challenge_id, challenge, credential_id, response, button, warning };
    let challenges = url::PasskeyChallenge.href();
    html! {
        <form
            class={Form}
            method="post"
            action={action}
            on:submit={passkey::accept(event, target, parts, &challenges, email)}
        >
            {SubmitKey::field(f.attempt)}
            <input type="hidden" name={f.intent} value="passkey">
            <input type="hidden" ref={challenge_id} name={f.challenge_id} value="">
            <input type="hidden" ref={challenge} name={f.challenge} value="">
            <input type="hidden" ref={credential_id} name={f.external_credential_id} value="">
            <input type="hidden" ref={response} name={f.webauthn_response} value="">
            <p class={About}>{p.sign_in_passkey_about()}</p>
            <PasskeyTrouble
                warning={warning}
                title={p.sign_in_register_passkey_trouble()}
                text={p.sign_in_join_passkey_trouble_about()}
            />
            <Agreement p={p} terms={terms} raw={f.terms} agree={f.agree} />
            <button ref={button} type="submit" class={primary()}>{p.sign_in_join_passkey()}</button>
        </form>
    }
}
