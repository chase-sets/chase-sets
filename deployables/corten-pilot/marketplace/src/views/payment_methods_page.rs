//! The account's saved payment methods (Payments' `AccountPaymentMethodsRoute`): what the last change
//! did or what a setup saved, read first; Add, or its secure step once it has started a setup; then
//! each method, a card each, with what kind it is, since when, Make default and Remove (a dialog that
//! asks first); and last, asking the provider about them again. A removed one is not shown. With none,
//! the empty state has Add.
//!
//! An unconfirmed change is asked about from the message about it, whose form holds the same attempt,
//! and the same change is off until then. A method the provider cannot charge says so and what to do
//! instead of being offered as the default.
use corten::prelude::*;
use platform::{
    buttons::{ghost, outline, primary},
    section::Section,
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant},
        badge::{Badge, BadgeEmphasis, BadgeTone},
        empty_state::EmptyState,
    },
};

use super::{
    account_frame::{AccountHeader, AskFirst, ConfirmDialog, Fact, FactList, RecordActions, day, to_account},
    record_card::{RecordCard, RecordList},
    stripe_paper::StripePaper,
};
use crate::{
    api::{PaymentMethod, SetupSession},
    app::url,
    auth::Viewer,
    payment_methods::{AttemptState, FormKey, MethodInput, MethodsScreen, Outcome, SetupResult, after_setup},
    text::{PaymentMethodsMsg, Pilot},
};

/// A payment method's kind: anything Payments may add later is a card.
fn category(p: Pilot, value: &str) -> &'static str {
    match value {
        "bank-account" => p.payment_methods_bank_account(),
        "platform-credit" => p.payment_methods_credit(),
        _ => p.payment_methods_card(),
    }
}

/// What came of the last change, in a tone and words. A change that was applied is said as done only
/// once the page shows it.
fn said(t: PaymentMethodsMsg, p: Pilot, screen: &MethodsScreen, outcome: &Outcome) -> (AlertVariant, &'static str) {
    let shown = |id: &str| screen.active().find(|method| method.instrument_id == id);
    match outcome.state {
        AttemptState::Succeeded => {
            let words = match outcome.form.split_once(':') {
                Some(("default", id)) if shown(id).is_some_and(|m| m.is_default) => p.payment_methods_defaulted(),
                Some(("remove", id)) if shown(id).is_none() => p.payment_methods_removed(),
                _ => p.payment_methods_saved_soon(),
            };
            (AlertVariant::Success, words)
        }
        AttemptState::Refused => (AlertVariant::Destructive, p.payment_methods_refused()),
        AttemptState::Unconfirmed => (AlertVariant::Warning, p.payment_methods_unconfirmed()),
        AttemptState::Conflict => (AlertVariant::Warning, p.payment_methods_conflict()),
        AttemptState::AccountChanged => (AlertVariant::Warning, p.payment_methods_other_account()),
        AttemptState::ReauthRequired => (AlertVariant::Warning, t.attempt_reauth_required()),
    }
}

/// The page.
#[component(css)]
pub fn PaymentMethodsPage<'a>(t: PaymentMethodsMsg, p: Pilot, viewer: &'a Viewer, screen: &'a MethodsScreen) -> impl Render {
    let none = screen.active().next().is_none();
    let adds = screen.may_manage && screen.setup.is_none();
    html! {
        <AccountHeader
            p={p}
            title={p.payment_methods_title()}
            description={p.payment_methods_about()}
            back={to_account(viewer, p)}
        />
        <LastChange t={t} p={p} screen={screen} />
        if let Some(setup) = &screen.setup {
            <Section title={p.payment_methods_add()}>
                <PaymentSetup t={t} p={p} setup={setup} />
            </Section>
        }
        if none && screen.setup.is_none() {
            <EmptyState title={p.payment_methods_none()}>
                <p>{p.payment_methods_none_about()}</p>
                if adds {
                    <AddForm p={p} screen={screen} />
                }
            </EmptyState>
        }
        if !none {
            if adds {
                <AddForm p={p} screen={screen} />
            }
            <RecordList id="payment-methods" title={p.payment_methods_list()} about={None}>
                for method in screen.active() {
                    <MethodCard p={p} screen={screen} method={method} />
                }
            </RecordList>
        }
        if !none && adds {
            <form class={Recheck} method="post" action={url::PaymentMethods::default()}>
                <input type="hidden" name={MethodInput::FIELDS.intent} value="reconcile">
                <p>{p.payment_methods_recheck_about()}</p>
                <button class={ghost()} type="submit">{p.payment_methods_recheck()}</button>
            </form>
        }
    }
}

/// What the last change did, what a setup saved, or why neither happened. An unconfirmed change has the
/// form that asks about it, with the same attempt, so Payments applies it once.
#[component(css = PaymentMethodsPage)]
fn LastChange<'a>(t: PaymentMethodsMsg, p: Pilot, screen: &'a MethodsScreen) -> impl Render {
    let asked = screen.outcome.as_ref().filter(|outcome| outcome.state == AttemptState::Unconfirmed);
    let (intent, instrument) = asked.map_or(("add", None), |outcome| match outcome.form.split_once(':') {
        Some((intent, id)) => (intent, Some(id)),
        None => ("add", None),
    });
    let f = MethodInput::FIELDS;
    html! {
        if let Some(outcome) = &screen.outcome {
            let (variant, words) = said(t, p, screen, outcome);
            <div class={Said} tabindex="-1" autofocus>
                <Alert variant={variant} emphasis={AlertEmphasis::Soft}>
                    <strong>{words}</strong>
                    if let Some(asked) = asked {
                        <form method="post" action={url::PaymentMethods::default()}>
                            <input type="hidden" name={f.intent} value={intent}>
                            <input type="hidden" name={f.account_id} value={&screen.account_id}>
                            if let Some(id) = instrument {
                                <input type="hidden" name={f.instrument_id} value={id}>
                            }
                            <input type="hidden" name={f.attempt} value={&asked.attempt}>
                            <button class={outline()} type="submit">{p.payment_methods_check_again()}</button>
                        </form>
                    }
                </Alert>
            </div>
        }
        if let Some(failed) = screen.failed {
            <div class={Said} tabindex="-1" autofocus>
                <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}><strong>{failed}</strong></Alert>
            </div>
        }
        match screen.setup_result {
            Some(SetupResult::Saved) => {
                <div class={Said} tabindex="-1" autofocus>
                    <Alert variant={AlertVariant::Success} emphasis={AlertEmphasis::Soft}>
                        <strong>{p.payment_methods_added()}</strong>
                    </Alert>
                </div>
            }
            Some(SetupResult::Pending) => {
                <div class={Said} role="status">
                    <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                        if screen.watching {
                            <strong>{p.payment_methods_adding()}</strong>
                            <p>{p.payment_methods_adding_about()}</p>
                        } else {
                            <strong>{p.payment_methods_not_added_yet()}</strong>
                            <p>{p.payment_methods_not_added_yet_about()}</p>
                        }
                    </Alert>
                </div>
            }
            None => {}
        }
    }
}

/// Add, which answers with its secure step. Off while an earlier Add is not confirmed.
#[component(css = PaymentMethodsPage)]
fn AddForm<'a>(p: Pilot, screen: &'a MethodsScreen) -> impl Render {
    html! {
        <form method="post" action={url::PaymentMethods::default()}>
            <Change screen={screen} form={&FormKey::Add} />
            <button class={primary()} type="submit" disabled={screen.held(&FormKey::Add)}>{p.payment_methods_add()}</button>
        </form>
    }
}

/// A change's hidden fields: which one, the account the page was drawn for, the payment method and a
/// new attempt.
#[component(css = PaymentMethodsPage)]
fn Change<'a>(screen: &'a MethodsScreen, form: &'a FormKey) -> impl Render {
    let f = MethodInput::FIELDS;
    let (intent, instrument) = match form {
        FormKey::Add => ("add", None),
        FormKey::Default(id) => ("default", Some(id.as_str())),
        FormKey::Remove(id) => ("remove", Some(id.as_str())),
    };
    html! {
        <input type="hidden" name={f.intent} value={intent}>
        <input type="hidden" name={f.account_id} value={&screen.account_id}>
        if let Some(id) = instrument {
            <input type="hidden" name={f.instrument_id} value={id}>
        }
        {SubmitKey::field(f.attempt)}
    }
}

/// A payment method: what it is, since when, and what can be done with it.
#[component(css = PaymentMethodsPage)]
fn MethodCard<'a>(p: Pilot, screen: &'a MethodsScreen, method: &'a PaymentMethod) -> impl Render {
    let id = method.instrument_id.as_str();
    let name = method.display_label.as_str();
    let ready = method.readiness == "ready";
    let (default, remove) = (FormKey::Default(id.to_owned()), FormKey::Remove(id.to_owned()));
    let dialog = format!("remove-payment-method-{id}");
    let title = p.payment_methods_remove_title(name).to_string();
    let badges = html! {
        if method.is_default {
            <span class={Badge { tone: BadgeTone::Primary, emphasis: BadgeEmphasis::Soft }}>{p.payment_methods_default()}</span>
        }
        if !ready {
            <span class={Badge { tone: BadgeTone::Warning, emphasis: BadgeEmphasis::Soft }}>{p.payment_methods_unusable()}</span>
        }
    };
    html! {
        <RecordCard name={name} retired={false} badges={badges}>
            <FactList>
                <Fact name={p.payment_methods_kind()} value={category(p, &method.payment_method_category)} />
                <Fact name={p.payment_methods_added_on()} value={&day(p, &method.created_at)} />
            </FactList>
            if !ready {
                <p>{p.payment_methods_unusable_about()}</p>
            }
            if screen.may_manage {
                <RecordActions>
                    if ready && !method.is_default {
                        <form method="post" action={url::PaymentMethods::default()}>
                            <Change screen={screen} form={&default} />
                            <button class={outline()} type="submit" disabled={screen.held(&default)}>
                                {p.payment_methods_make_default()}
                            </button>
                        </form>
                    }
                    <AskFirst id={&dialog} label={p.payment_methods_remove()} />
                </RecordActions>
                <ConfirmDialog
                    p={p}
                    id={&dialog}
                    title={&title}
                    text={p.payment_methods_remove_about()}
                    action={url::PaymentMethods::default()}
                    confirm={p.payment_methods_remove()}
                    held={screen.held(&remove)}
                >
                    <Change screen={screen} form={&remove} />
                </ConfirmDialog>
            }
        </RecordCard>
    }
}

/// Add's secure step (`StripeSetupCard`): Stripe's fields, mounted by the script with the setup's
/// secret, and Save payment method (off until they are ready); a provider's own page is a link. Cancel
/// goes back to the page without saving anything.
#[component(css = PaymentMethodsPage, js)]
pub fn PaymentSetup<'a>(t: PaymentMethodsMsg, p: Pilot, setup: &'a SetupSession) -> impl Render {
    let stripe = setup.processor_client_secret.as_deref().zip(setup.processor_publishable_key.as_deref());
    let (fields, skeleton, error, error_text, processing, save) = refs();
    let parts = js::Parts { fields, skeleton, error, error_text, processing, save };
    let after = after_setup(setup);
    let cancel = move || {
        html! { <a class={ghost()} href={url::PaymentMethods::default()}>{p.payment_methods_cancel()}</a> }
    };
    html! {
            <div class={Setup}>
                match stripe {
                    Some((secret, key)) => {
                        <p>{p.payment_methods_secure()}</p>
                        <div class={(Provider, StripePaper {})} data-theme="light" aria-busy="true">
                            <div ref={skeleton} class={Skeleton} aria-hidden="true"></div>
                            <div
                                ref={fields}
                                class={Fields}
                                on:connect={js::mount(target, parts, key, secret, t.step_stripe_could_not_load(), signal)}
                            ></div>
                        </div>
                        <noscript><p>{t.step_stripe_can_only_load_in_the()}</p></noscript>
                        <div ref={error} hidden>
                            <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                                <strong>{p.payment_methods_not_added()}</strong>
                                <p ref={error_text}></p>
                            </Alert>
                        </div>
                        <div ref={processing} role="status" hidden>
                            <Alert variant={AlertVariant::Info} emphasis={AlertEmphasis::Soft}>
                                <strong>{p.payment_methods_adding()}</strong>
                            </Alert>
                        </div>
                        <RecordActions>
                            <button
                                ref={save}
                                type="button"
                                class={primary()}
                                disabled
                                on:click={js::save(parts, &after, t.step_the_secure_processor_could_not_complete(), t.step_stripe_is_still_loading(), p.payment_methods_saving(), p.payment_methods_saving())}
                            >
                                {t.save()}
                            </button>
                            {cancel()}
                        </RecordActions>
                    }
                    None => {
                        if let Some(redirect) = &setup.processor_redirect_url {
                            <p>{p.payment_methods_secure_elsewhere()}</p>
                            <RecordActions>
                                <a class={primary()} href={redirect.as_str()}>{p.payment_methods_secure_continue()}</a>
                                {cancel()}
                            </RecordActions>
                        } else {
                            <Alert variant={AlertVariant::Destructive} emphasis={AlertEmphasis::Soft}>
                                <strong>{p.payment_methods_not_added()}</strong>
                                <p>{t.step_stripe_could_not_load()}</p>
                            </Alert>
                            <RecordActions>{cancel()}</RecordActions>
                        }
                    }
                }
            </div>
    }
}
