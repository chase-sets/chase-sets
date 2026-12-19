//! Account preferences belong to Identity. Only its current answer can change the document.
use super::motion::{Effect, Motion};
use crate::session::{Appearance, ColorMode, Presentation, ReducedMotion};
use corten::{
    Local,
    http::{HeaderMap, StatusCode, Uri, header},
    prelude::*,
    view::AttrValue,
};

corten::i18n::messages! {
    pub struct AppearanceMsg { "en" => "locales/appearance.en.json" }
}
corten::script::script!(pub mod handlers = "appearance.js");

#[derive(Id)]
pub struct AppearanceSheetId;
#[derive(Id)]
struct AppearanceTitleId;
#[derive(Id)]
struct AppearanceResultId;

#[derive(Fields)]
pub struct AppearanceForm {
    appearance_attempt: SubmitKey,
    owner: String,
    return_to: String,
    color: String,
    motion: String,
    previous_color: String,
    previous_motion: String,
}

fn movement(value: ReducedMotion) -> &'static str {
    match value {
        ReducedMotion::Always => "always",
        ReducedMotion::Never => "never",
        ReducedMotion::User => "user",
    }
}

#[component(css)]
pub fn AppearanceSheet<'a, A: AttrValue, H: Route>(
    t: AppearanceMsg,
    req: &'a Req,
    action: A,
    home: H,
    owner: &'a str,
    current: Presentation,
) -> impl Render {
    let f = AppearanceForm::FIELDS;
    let back = Appearance::return_to();
    // The shell must not echo preview tokens, stale form attempts or other page query data.
    let path = back.split_once('?').map_or(back.as_str(), |(path, _)| path);
    let back = Local::parse(path).filter(|to| req.serves(to)).map_or_else(|| home.href(), |to| to.to_string());
    let colors = [(ColorMode::Dark, t.dark()), (ColorMode::Light, t.light()), (ColorMode::System, t.system())];
    let motion = [(ReducedMotion::User, t.device()), (ReducedMotion::Always, t.reduce()), (ReducedMotion::Never, t.full())];
    html! {
        <dialog
            id={AppearanceSheetId}
            class={(Panel, Motion { effect: Effect::Sheet }, Motion { effect: Effect::Controls })}
            aria-labelledby={AppearanceTitleId}
            on:close={handlers::reset(target)}
        >
            <div class={Heading}>
                <h2 id={AppearanceTitleId}>{t.title()}</h2>
                <button type="button" command="close" commandfor={AppearanceSheetId}>{t.close()}</button>
            </div>
            <form
                method="post"
                action={action}
                data-patch
                on:change={handlers::edited(target)}
                on:connect={handlers::guard(target, signal)}
            >
                <input type="hidden" name={f.owner} value={owner}>
                <input type="hidden" name={f.return_to} value={&back}>
                <fieldset>
                    <legend>{t.theme()}</legend>
                    <div class={Previews}>
                        for (color, label) in colors {
                            <label>
                                <span aria-hidden="true" class={Scene} data-mode={color.as_str()}><i></i></span>
                                <span>
                                    <input
                                        type="radio"
                                        name={f.color}
                                        value={color.as_str()}
                                        data-theme-choice={color.as_str()}
                                        checked={color == current.color_mode}
                                        required
                                    >
                                    {label}
                                </span>
                            </label>
                        }
                    </div>
                </fieldset>
                <fieldset>
                    <legend>{t.motion()}</legend>
                    <div class={Movement}>
                        for (value, label) in motion {
                            <label>
                                <input
                                    type="radio"
                                    name={f.motion}
                                    value={movement(value)}
                                    data-motion-choice={movement(value)}
                                    checked={value == current.reduced_motion}
                                    required
                                >
                                {label}
                            </label>
                        }
                    </div>
                </fieldset>
                <AppearanceResult
                    color={current.color_mode.as_str()}
                    motion={movement(current.reduced_motion)}
                    state={StateOfSave::Initial}
                />
                <button class={Save} type="submit">{t.save()}</button>
            </form>
        </dialog>
    }
}

enum StateOfSave<'a> {
    Initial,
    Saved(&'a str),
    Failed(&'a SubmitKey, &'a str),
}

#[component(css = AppearanceSheet)]
fn AppearanceResult<'a>(color: &'a str, motion: &'a str, state: StateOfSave<'a>) -> impl Patch {
    let f = AppearanceForm::FIELDS;
    let confirmed = matches!(state, StateOfSave::Saved(_));
    html! {
        <div
            id={AppearanceResultId}
            class={Result}
            data-confirmed={confirmed.then_some(color)}
            data-motion={motion}
            on:connect={handlers::applied(target)}
        >
            <input type="hidden" name={f.previous_color} value={color}>
            <input type="hidden" name={f.previous_motion} value={motion}>
            if let StateOfSave::Failed(key, message) = state {
                <input type="hidden" name={f.appearance_attempt} value={key.as_str()}>
                <p role="alert">{message}</p>
            } else {
                {SubmitKey::field(f.appearance_attempt)}
                if let StateOfSave::Saved(message) = state {
                    <p role="status">{message}</p>
                }
            }
        </div>
    }
}

// A plain submit returns to the filtered page when the browser sent a same-origin referrer.
// Without it the form's local page path is sufficient. Never redirect to the header itself.
fn return_page(req: &Req, headers: &HeaderMap, proto: &str, path: &str) -> Option<Local> {
    let back = Local::parse(path).filter(|to| req.serves(to))?;
    let referer = headers.get(header::REFERER).and_then(|h| h.to_str().ok()).and_then(|s| s.parse::<Uri>().ok());
    if let Some(from) = referer
        && from.scheme_str() == Some(proto)
        && let Some(host) = headers.get(header::HOST).and_then(|h| h.to_str().ok())
        && from.authority().is_some_and(|a| a.as_str().eq_ignore_ascii_case(host))
        && from.path() == back.path()
        && let Some(local) = from.path_and_query().and_then(|p| Local::parse(p.as_str()))
    {
        return Some(local);
    }
    Some(back)
}

pub async fn save(
    req: &Req,
    caller: &crate::api::Caller<'_>,
    headers: &HeaderMap,
    proto: &str,
    user: &str,
    form: AppearanceForm,
) -> HtmlResult {
    if user.is_empty() || user != form.owner {
        return Err(corten::Error::status(StatusCode::FORBIDDEN));
    }
    let bad = || corten::Error::status(StatusCode::BAD_REQUEST);
    let back = return_page(req, headers, proto, &form.return_to).ok_or_else(bad)?;
    let color = ColorMode::parse(&form.color).ok_or_else(bad)?;
    if !matches!(form.motion.as_str(), "user" | "always" | "never") {
        return Err(bad());
    }
    // Do not replace a setting changed on a different device when editing only the other one.
    let mut changes = serde_json::Map::new();
    if form.color != form.previous_color {
        changes.insert("colorMode".into(), color.as_str().into());
    }
    if form.motion != form.previous_motion {
        changes.insert("reducedMotion".into(), form.motion.as_str().into());
    }
    if changes.is_empty() {
        return match req.action() {
            Some(action) => {
                action.patch(AppearanceResult { color: &form.color, motion: &form.motion, state: StateOfSave::Initial })
            }
            None => req.redirect(&back),
        };
    }
    let t: AppearanceMsg = req.t();
    match caller.save_presentation(user, &form.appearance_attempt, changes.into()).await {
        Ok(current) => {
            let response = match req.action() {
                Some(action) => action.patch(AppearanceResult {
                    color: current.color_mode.as_str(),
                    motion: movement(current.reduced_motion),
                    state: StateOfSave::Saved(t.saved()),
                })?,
                // Corten carries this notice to the next page in the one-minute __Host-corten-notice
                // cookie, or in sessionStorage as corten-notice when that page has to reload.
                None => req.redirect_with_notice(&back, t.saved())?,
            };
            Ok(response.with_cookie(current.color_mode.preference_cookie(proto)))
        }
        Err(status) => {
            let message = if status == StatusCode::CONFLICT { t.conflict() } else { t.failed() };
            match req.action() {
                Some(action) => action.patch_with_status(
                    status,
                    AppearanceResult {
                        color: &form.previous_color,
                        motion: &form.previous_motion,
                        state: StateOfSave::Failed(&form.appearance_attempt, message),
                    },
                ),
                None => req.redirect_with_notice(&back, message),
            }
        }
    }
}
