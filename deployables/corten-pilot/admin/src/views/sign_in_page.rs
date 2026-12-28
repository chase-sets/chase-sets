//! admin-web's sign-in page (`SignInPage` with `adminAuthHostConfig`), its account selection
//! (`AccountSelectionPage`) and a magic link that could not sign in (`MagicLinkLandingPage`).
//!
//! No script: each step is an address, each method a link and each action a form. One narrow
//! column on every screen, every control at least --control-height tall.
use corten::prelude::*;
use platform::callout::Callout;
use platform::{
    auth::{Kind, Membership, Method, passkey},
    buttons::{outline, primary},
    heading::{HeadStack, PageTitle, PartTitle},
};

use crate::{
    sign_in::{Ask, Back, Notice, SelectForm, SignInForm, SignInScreen, label, url},
    site::files::WorkspaceStart,
    text::SignInMsg,
    views::small,
};

/// The page.
#[component(css)]
pub fn SignInPage<'a>(t: SignInMsg, screen: &'a SignInScreen, workspace: &'a WorkspaceStart) -> impl Render {
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <h1 class={PageTitle {}}>{t.page_sign_in()}</h1>
                <p class={Muted}>{t.page_use_social_email_or_phone()}</p>
            </header>
            if let Some(error) = screen.error {
                <div class={Callout::DANGER} role="alert">
                    <p class={Strong}>{t.page_sign_in_failed()}</p>
                    <p>{error}</p>
                </div>
            } else {
                if let Some(error) = screen.social_error {
                    <div class={Callout::DANGER} role="alert">
                        <p class={Strong}>{t.page_sign_in_failed()}</p>
                        <p>{error}</p>
                    </div>
                }
            }
            if let Some(notice) = &screen.notice {
                <div class={Callout::SUCCESS} role="status">
                    if *notice == Notice::MagicLinkSent {
                        <p class={Strong}>{t.page_magic_link_sent()}</p>
                        <p>{t.page_magic_link_ready_check_your_email()}</p>
                    } else {
                        <p class={Strong}>{t.page_phone_code_sent()}</p>
                        <p>{t.page_phone_code_ready_check_your_phone()}</p>
                    }
                </div>
            }
            if let (Some((identifier, kind)), Some(method)) = (&screen.identifier, screen.method) {
                <Challenge
                    t={t}
                    ask={&screen.ask}
                    identifier={identifier}
                    kind={*kind}
                    method={method}
                    unknown={screen.unknown_passkey.as_deref()}
                    notice={screen.notice.as_ref()}
                />
            } else {
                <Start t={t} ask={&screen.ask} workspace={workspace} />
            }
        </div>
    }
}

/// The first step: Google Workspace, or an email or phone (a GET to the page, which offers its
/// methods).
#[component(css = SignInPage)]
fn Start<'a>(t: SignInMsg, ask: &'a Ask, workspace: &'a WorkspaceStart) -> impl Render {
    let f = Ask::FIELDS;
    html! {
        <section class={(Card, Flush)}>
            <p class={Muted}>{t.page_continue_with_workspace_account()}</p>
            <a class={outline()} href={workspace} data-reload>
                {t.page_continue_with_google_workspace()}
            </a>
        </section>
        <section class={Card}>
            <p class={Muted}>{t.page_you_can_sign_in_with()}</p>
            <ul class={Plain}>
                for method in Method::ALL {
                    <li>{label(t, method)}</li>
                }
            </ul>
            <form class={Form} method="get" action={url::SignIn::default()}>
                if let Some(back) = &ask.return_to {
                    <input type="hidden" name={f.return_to} value={back}>
                }
                <input type="hidden" name={f.sign_in_method} value={Method::Password.key()}>
                <label class={Field}>
                    <span class={Label}>{t.page_email_or_phone()}</span>
                    <input type="text" name={f.sign_in_identifier} autocomplete="username" required>
                </label>
                <button type="submit" class={primary()}>{t.page_continue()}</button>
            </form>
        </section>
    }
}

/// The second step: the identifier, a link per method it offers, and the method's form.
#[component(css = SignInPage)]
fn Challenge<'a>(
    t: SignInMsg,
    ask: &'a Ask,
    identifier: &'a str,
    kind: Kind,
    method: Method,
    unknown: Option<&'a str>,
    notice: Option<&'a Notice>,
) -> impl Render {
    let f = SignInForm::FIELDS;
    let methods = kind.methods();
    let token_id = match notice {
        Some(Notice::PhoneCodeSent { token_id }) => Some(token_id.as_str()),
        _ => None,
    };
    html! {
        <div class={Row}>
            <p class={Muted}>{t.page_signing_in_with(identifier)}</p>
            <a class={small::outline()} href={url::SignIn { ask: ask.change() }}>{t.page_change()}</a>
        </div>
        if methods.len() > 1 {
            <nav class={Methods} aria-label={t.page_method()}>
                for choice in methods {
                    <a
                        class={Choice}
                        href={url::SignIn { ask: ask.with_method(*choice) }}
                        aria-current={(*choice == method).then_some("true")}
                    >
                        {label(t, *choice)}
                    </a>
                }
            </nav>
        }
        <section class={Card}>
            if method == Method::Password {
                <form class={Form} method="post" action={url::SignIn { ask: ask.clone() }}>
                    <input type="hidden" name={f.intent} value="password">
                    <input type="hidden" name={f.email} value={identifier}>
                    <label class={Field}>
                        <span class={Label}>{t.page_password_2()}</span>
                        <input type="password" name={f.password} autocomplete="current-password" required>
                    </label>
                    <button type="submit" class={primary()}>{t.page_sign_in_2()}</button>
                </form>
            }
            if method == Method::MagicLink {
                <p class={Muted}>{t.page_magic_link_description()}</p>
                <form class={Form} method="post" action={url::SignIn { ask: ask.clone() }}>
                    <input type="hidden" name={f.intent} value="magic-link-request">
                    <input type="hidden" name={f.email} value={identifier}>
                    <button type="submit" class={primary()}>{t.page_send_magic_link()}</button>
                </form>
            }
            if method == Method::PhoneCode {
                <form class={Form} method="post" action={url::SignIn { ask: ask.clone() }}>
                    <input type="hidden" name={f.intent} value="phone-code-request">
                    <input type="hidden" name={f.phone} value={identifier}>
                    <button type="submit" class={primary()}>{t.page_send_phone_code()}</button>
                </form>
                // The code's form once a code is sent: it sends the request's id back.
                if let Some(token_id) = token_id {
                    <form class={Form} method="post" action={url::SignIn { ask: ask.clone() }}>
                        <input type="hidden" name={f.intent} value="phone-code-consume">
                        <input type="hidden" name={f.token_id} value={token_id}>
                        <input type="hidden" name={f.phone} value={identifier}>
                        <label class={Field}>
                            <span class={Label}>{t.page_phone_code_2()}</span>
                            <input
                                type="text"
                                name={f.code}
                                autocomplete="one-time-code"
                                inputmode="numeric"
                                required
                            >
                        </label>
                        <button class={outline()} type="submit">{t.page_continue_with_code()}</button>
                    </form>
                }
            }
            if method == Method::Passkey {
                <PasskeyForm t={t} ask={ask} identifier={identifier} unknown={unknown} />
            }
        </section>
    }
}

/// Use Passkey: the passkey step signs a challenge for the identifier and sends the form with
/// the credential; its warning says when the browser could not. The browser is asked to forget an
/// `unknown` one, which Auth does not have.
#[component(css = SignInPage)]
fn PasskeyForm<'a>(t: SignInMsg, ask: &'a Ask, identifier: &'a str, unknown: Option<&'a str>) -> impl Render {
    let f = SignInForm::FIELDS;
    let (challenge_id, challenge, credential_id, response, button, warning) = refs();
    let parts = passkey::Parts { challenge_id, challenge, credential_id, response, button, warning };
    let challenges = url::PasskeyChallenge.href();
    html! {
        <form
            class={Form}
            method="post"
            action={url::SignIn { ask: ask.clone() }}
            on:connect={unknown.map(|credential| passkey::forget(credential))}
            on:submit={passkey::signIn(event, target, parts, &challenges, identifier)}
        >
            <input type="hidden" name={f.intent} value="passkey-sign-in">
            <input type="hidden" name={f.email} value={identifier}>
            <input type="hidden" ref={challenge_id} name={f.challenge_id} value="">
            <input type="hidden" ref={challenge} name={f.challenge} value="">
            <input type="hidden" ref={credential_id} name={f.external_credential_id} value="">
            <input type="hidden" ref={response} name={f.webauthn_response} value="">
            <div ref={warning} class={Callout::WARNING} role="alert" tabindex="-1" hidden>
                <p class={Strong}>{t.page_passkey_unavailable()}</p>
                <p>{t.page_passkey_sign_in_failed()}</p>
            </div>
            <button ref={button} type="submit" class={primary()}>{t.page_use_passkey()}</button>
        </form>
    }
}

/// The accounts the user may act for, each its own form.
#[component(css = SignInPage)]
pub fn AccountSelectPage<'a>(t: SignInMsg, memberships: &'a [Membership], error: Option<&'a str>, back: &'a Back) -> impl Render {
    let f = SelectForm::FIELDS;
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <h1 class={PageTitle {}}>{t.select_choose_account()}</h1>
                <p class={Muted}>{t.select_this_user_can_act_for_more()}</p>
            </header>
            if let Some(error) = error {
                <div class={Callout::DANGER} role="alert"><p>{error}</p></div>
            }
            for membership in memberships {
                let named = format!("account-{}", membership.account_id);
                <form
                    class={(Card, Form)}
                    method="post"
                    action={crate::sign_in::account_select::AccountSelect { back: back.clone() }}
                >
                    <input type="hidden" name={f.account_id} value={&membership.account_id}>
                    <div class={Tight}>
                        <h2 class={PartTitle {}} id={&named}>{&membership.account_name}</h2>
                        <p class={Muted}>{t.select_role(&membership.role_label)}</p>
                    </div>
                    <button type="submit" class={outline()} aria-describedby={&named}>{t.select_continue()}</button>
                </form>
            }
        </div>
    }
}

/// A magic link that could not sign in: why, and the sign-in again.
#[component(css = SignInPage)]
pub fn MagicLinkFailed<'a>(t: SignInMsg, title: &'a str, description: &'a str, again: &'a url::SignIn) -> impl Render {
    html! {
        <div class={Page}>
            <header class={HeadStack {}}>
                <h1 class={PageTitle {}}>{title}</h1>
                <p class={Muted}>{description}</p>
            </header>
            <p><a class={primary()} href={again}>{t.magic_request_new_link()}</a></p>
        </div>
    }
}
