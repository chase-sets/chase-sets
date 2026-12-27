//! How a seller packs and sends every sales channel order: the most cards in a letter, what their
//! envelope and parcel packing weigh, and the service for expedited orders. Fulfillment keeps one set
//! per account and owns every rule; this page shows the standard value and the limits beside each
//! field, and what no choice changes. The form posts to the page, with or without a script.
use corten::{
    form::Errors,
    http::{HeaderMap, StatusCode},
    prelude::*,
};
use platform::{
    heading::{BackLink, HeadStack, PageTitle, PartTitle},
    ui::{
        alert::{Alert, AlertEmphasis, AlertVariant, FormAlert},
        button::{Button, ButtonSize, ButtonVariant},
        field::Field,
        input::Input,
        input_group::Adornment,
        select::Select,
    },
    unit_box::UnitBox,
};
use serde::Deserialize;
use serde_json::{Value, json};

use crate::{
    api::{ApiError, Method},
    app::{FULFILLMENT_MANAGE, Shared, read_failed, url},
    auth::{Shipper, Viewer},
    postage::ounces,
    text::{Pilot, pilot},
    views::{Layout, dollars, trim_ounces},
};

const PREFERENCES: &str = "/api/marketplace/account/sales/channel-shipping-preferences";
/// The services expedited orders can ship with, as Fulfillment names them.
const PRIORITY: &str = "Priority";
const GROUND: &str = "GroundAdvantage";

#[derive(Clone, Debug, Default, Fields)]
#[serde(default)]
pub struct Values {
    /// The version the form was filled from, so a save never replaces a change it did not show.
    pub version: String,
    pub cards: String,
    pub envelope: String,
    pub packing: String,
    pub expedited: String,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Preferences {
    max_letter_cards: u64,
    envelope_weight_ounces: f64,
    parcel_packing_weight_ounces: f64,
    expedited_service: String,
}

#[derive(Clone, Copy, Debug, Deserialize)]
pub struct Range {
    min: f64,
    max: f64,
}

/// What can be chosen, and the carrier and value rules that no choice changes.
#[derive(Clone, Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    max_letter_cards: u64,
    envelope_weight_ounces: Range,
    parcel_packing_weight_ounces: Range,
    letter_weight_ounces: f64,
    letter_thickness_inches: f64,
    tracked_from_amount: f64,
    signature_from_amount: Option<f64>,
    insurance_from_amount: Option<f64>,
}

#[derive(Clone, Debug, Deserialize)]
pub struct Settings {
    saved: bool,
    version: u64,
    preferences: Preferences,
    standard: Preferences,
    limits: Limits,
}

impl Values {
    fn of(settings: &Settings) -> Self {
        let now = &settings.preferences;
        Values {
            version: settings.version.to_string(),
            cards: now.max_letter_cards.to_string(),
            envelope: trim_ounces(now.envelope_weight_ounces),
            packing: trim_ounces(now.parcel_packing_weight_ounces),
            expedited: now.expedited_service.clone(),
        }
    }
}

pub(crate) async fn page(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Params(route): Params<url::PostageSettings<'_>>,
) -> HtmlResult {
    match read(&config, &headers).await {
        Ok(settings) => {
            let saved = route.saved.is_some() && settings.saved;
            show(&req, &viewer, &settings, &Values::of(&settings), &Errors::new(), saved)
        }
        Err(error) => read_failed(&req, Some(&viewer), error, None),
    }
}

pub(crate) async fn save(
    req: Req,
    Caller(Shipper(viewer)): Caller<Shipper>,
    State(config): State<Shared>,
    headers: HeaderMap,
    Form(values): Form<Values>,
) -> HtmlResult {
    let t: Pilot = req.t();
    let f = Values::FIELDS;
    let cards = values.cards.trim().parse::<u64>().ok().filter(|cards| *cards > 0);
    let (envelope, packing) = (ounces(values.envelope.trim()), ounces(values.packing.trim()));
    let mut errors = Errors::new();
    if cards.is_none() {
        errors.add(f.cards, t.postage_settings_whole_cards());
    }
    for (field, weight) in [(f.envelope, envelope), (f.packing, packing)] {
        if weight.is_none() {
            errors.add(field, t.postage_settings_weight());
        }
    }
    let mut over = None;
    let mut changed = false;
    if errors.is_empty() {
        let body = json!({
            "version": values.version.parse::<u64>().unwrap_or(0),
            "preferences": {
                "maxLetterCards": cards,
                "envelopeWeightOunces": envelope,
                "parcelPackingWeightOunces": packing,
                "expeditedService": values.expedited,
            },
        });
        match put(&config, &headers, &body).await {
            // The same settings sent again succeed, so an answer that never came is safe to repeat.
            None => errors.add_form(t.postage_settings_unconfirmed()),
            Some((status, _)) if status.is_success() => return req.redirect(&url::PostageSettings { saved: Some("1") }),
            Some((status, _)) if matches!(status, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN) => {
                let error = ApiError::Status { status, code: None, message: String::new() };
                return read_failed(&req, Some(&viewer), error, None);
            }
            Some((status, answer)) => {
                let error = &answer["error"];
                changed = status == StatusCode::CONFLICT;
                over = match error["field"].as_str() {
                    Some("maxLetterCards") => Some(f.cards),
                    Some("envelopeWeightOunces") => Some(f.envelope),
                    Some("parcelPackingWeightOunces") => Some(f.packing),
                    _ => None,
                };
                match (error["message"].as_str(), error["nextAction"].as_str()) {
                    (Some(reason), Some(action)) => {
                        errors.add_form(t.postage_recovery(pilot::PostageRecovery { reason, action }).to_string());
                    }
                    _ => errors.add_form(t.postage_settings_unconfirmed()),
                }
            }
        }
    }
    let settings = match read(&config, &headers).await {
        Ok(settings) => settings,
        Err(error) => return read_failed(&req, Some(&viewer), error, None),
    };
    if let Some(field) = over {
        let limits = &settings.limits;
        let (min, max) = if field == f.cards {
            ("1".to_owned(), limits.max_letter_cards.to_string())
        } else {
            let range = if field == f.envelope { limits.envelope_weight_ounces } else { limits.parcel_packing_weight_ounces };
            (trim_ounces(range.min), trim_ounces(range.max))
        };
        errors.add(field, t.postage_settings_range(pilot::PostageSettingsRange { min, max }).to_string());
    }
    // Someone else's change is shown, never saved over: the form starts again from what is saved now.
    let values = if changed { Values::of(&settings) } else { values };
    show(&req, &viewer, &settings, &values, &errors, false)
}

async fn read(config: &Shared, headers: &HeaderMap) -> Result<Settings, ApiError> {
    config.platform.caller(headers, config.proto, None).read(PREFERENCES, "fulfillment").await
}

/// Sends the settings; None when no answer came or it could not be read.
async fn put(config: &Shared, headers: &HeaderMap, body: &Value) -> Option<(StatusCode, Value)> {
    let caller = config.platform.caller(headers, config.proto, None);
    let response = caller.request(Method::PUT, PREFERENCES, "fulfillment").json(body).send().await.ok()?;
    let status = response.status();
    Some((status, response.json().await.ok()?))
}

fn show(req: &Req, viewer: &Viewer, settings: &Settings, values: &Values, errors: &Errors, saved: bool) -> HtmlResult {
    let t: Pilot = req.t();
    let can_save = viewer.actor.can(FULFILLMENT_MANAGE);
    let page = html! {
        <Layout req={req} viewer={Some(viewer)} title={t.postage_settings_title()} head="">
            <PostageSettingsPage t={t} settings={settings} values={values} errors={errors} saved={saved} can_save={can_save} />
        </Layout>
    };
    if errors.is_empty() { req.page(page) } else { req.page_with_status(StatusCode::UNPROCESSABLE_ENTITY, page) }
}

#[derive(Id, Clone, Copy)]
struct SettingsFormId;

fn service(t: Pilot, code: &str) -> &'static str {
    if code == GROUND { t.postage_settings_ground() } else { t.postage_settings_priority() }
}

fn amount(t: Pilot, value: f64) -> String {
    dollars(t, (value * 100.0).round() as i64)
}

#[component(css)]
pub fn PostageSettingsPage<'a>(
    t: Pilot,
    settings: &'a Settings,
    values: &'a Values,
    errors: &'a Errors,
    saved: bool,
    can_save: bool,
) -> impl Render {
    let f = Values::FIELDS;
    let e = errors.within(SettingsFormId);
    let (standard, limits) = (&settings.standard, &settings.limits);
    let cards_hint = t
        .postage_settings_cards_hint(pilot::PostageSettingsCardsHint {
            standard: standard.max_letter_cards,
            max: limits.max_letter_cards,
        })
        .to_string();
    let envelope_hint = t
        .postage_settings_envelope_hint(pilot::PostageSettingsEnvelopeHint {
            standard: trim_ounces(standard.envelope_weight_ounces),
            min: trim_ounces(limits.envelope_weight_ounces.min),
            max: trim_ounces(limits.envelope_weight_ounces.max),
        })
        .to_string();
    let packing_hint = t
        .postage_settings_packing_hint(pilot::PostageSettingsPackingHint {
            standard: trim_ounces(standard.parcel_packing_weight_ounces),
            min: trim_ounces(limits.parcel_packing_weight_ounces.min),
            max: trim_ounces(limits.parcel_packing_weight_ounces.max),
        })
        .to_string();
    let expedited_hint = t.postage_settings_expedited_hint(service(t, &standard.expedited_service)).to_string();
    let weights = [
        (f.envelope, t.postage_settings_envelope(), &values.envelope, envelope_hint, limits.envelope_weight_ounces),
        (f.packing, t.postage_settings_packing(), &values.packing, packing_hint, limits.parcel_packing_weight_ounces),
    ];
    let mut fixed = vec![
        t.postage_settings_fixed_letter(pilot::PostageSettingsFixedLetter {
            weight: trim_ounces(limits.letter_weight_ounces),
            thickness: trim_ounces(limits.letter_thickness_inches),
        })
        .to_string(),
        t.postage_settings_fixed_tracked(&amount(t, limits.tracked_from_amount)).to_string(),
    ];
    if let Some(from) = limits.signature_from_amount {
        fixed.push(t.postage_settings_fixed_signature(&amount(t, from)).to_string());
    }
    if let Some(from) = limits.insurance_from_amount {
        fixed.push(t.postage_settings_fixed_insurance(&amount(t, from)).to_string());
    }
    html! {
        <section class={Page}>
            <header class={HeadStack {}}>
                <BackLink href={&url::Postage{batch:None}.href()} label={t.postage_settings_back()} />
                <h1 class={PageTitle {}}>{t.postage_settings_title()}</h1>
                <p class={Muted}>{t.postage_settings_intro()}</p>
            </header>
            if saved {
                <Alert variant={AlertVariant::Success} emphasis={AlertEmphasis::Soft}><p>{t.postage_settings_saved()}</p></Alert>
            }
            if !settings.saved { <p class={Muted}>{t.postage_settings_standard()}</p> }
            if can_save {
                <form id={SettingsFormId} class={Settings} method="post" action={url::PostageSettings{saved:None}}>
                    <FormAlert errors={errors} emphasis={AlertEmphasis::Soft} />
                    <input type="hidden" name={f.version} value={&values.version}>
                    <Field id={e.id(f.cards)} label={t.postage_settings_cards()} hint={cards_hint} error={e.message(f.cards)}>
                        <input
                            class={Input {}}
                            type="number"
                            inputmode="numeric"
                            min="1"
                            max={limits.max_letter_cards}
                            step="1"
                            required
                            value={&values.cards}
                            {..e.control(f.cards).hint()}
                        >
                    </Field>
                    for (name, label, value, hint, range) in &weights {
                        <Field id={e.id(*name)} label={label} hint={hint} error={e.message(*name)}>
                            <span class={UnitBox {}}>
                                <input
                                    class={Input {}}
                                    type="number"
                                    inputmode="decimal"
                                    min={trim_ounces(range.min)}
                                    max={trim_ounces(range.max)}
                                    step="0.1"
                                    required
                                    value={*value}
                                    {..e.control(*name).hint()}
                                >
                                <Adornment>{t.postage_ounces()}</Adornment>
                            </span>
                        </Field>
                    }
                    <Field id={e.id(f.expedited)} label={t.postage_settings_expedited()} hint={expedited_hint} error="">
                        <select class={Select {}} required {..e.control(f.expedited).hint()}>
                            for code in [PRIORITY, GROUND] {
                                <option value={code} selected={values.expedited == code}>{service(t, code)}</option>
                            }
                        </select>
                    </Field>
                    <p class={Actions}>
                        <button class={Button {variant:ButtonVariant::Primary,size:ButtonSize::Md}} type="submit">
                            {t.postage_settings_save()}
                        </button>
                    </p>
                </form>
            } else {
                <dl class={Facts}>
                    <div>
                        <dt>{t.postage_settings_cards()}</dt>
                        <dd>{&values.cards}</dd>
                    </div>
                    <div>
                        <dt>{t.postage_settings_envelope()}</dt>
                        <dd>{&values.envelope}" "{t.postage_ounces()}</dd>
                    </div>
                    <div>
                        <dt>{t.postage_settings_packing()}</dt>
                        <dd>{&values.packing}" "{t.postage_ounces()}</dd>
                    </div>
                    <div>
                        <dt>{t.postage_settings_expedited()}</dt>
                        <dd>{service(t, &values.expedited)}</dd>
                    </div>
                </dl>
                <p>{t.postage_settings_ask_owner()}</p>
            }
            <h2 class={PartTitle {}}>{t.postage_settings_fixed()}</h2>
            <ul class={Rules}>
                for rule in &fixed { <li>{rule}</li> }
            </ul>
        </section>
    }
}
