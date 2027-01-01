//! The page of the unsubscribe link: what it does or did, and one button, or that the link does not work.
use corten::prelude::*;
use platform::{
    buttons::{outline, primary},
    callout::Callout,
    heading::ReadingTitle,
};

use crate::{
    app::url::{contact::Contact, files::Unsubscribe},
    text::Pilot,
    unsubscribe::Said,
};

#[component(css = crate::views::welcome_page::WelcomePage)]
pub fn UnsubscribePage(p: Pilot, said: Said, stop: Unsubscribe, resume: Unsubscribe) -> impl Render {
    let (title, text) = match said {
        Said::Asks | Said::Failed { wanted: false, .. } => (p.unsubscribe_ask(), p.unsubscribe_ask_about()),
        Said::Failed { wanted: true, .. } => (p.unsubscribe_again(), p.unsubscribe_again_about()),
        Said::Stopped => (p.unsubscribe_stopped(), p.unsubscribe_stopped_about()),
        Said::Resumed => (p.unsubscribe_resumed(), p.unsubscribe_resumed_about()),
        Said::Unknown => (p.unsubscribe_unknown(), p.unsubscribe_unknown_about()),
    };
    let failed = match said {
        Said::Failed { limited: true, .. } => Some(p.unsubscribe_limited()),
        Said::Failed { .. } => Some(p.unsubscribe_failed()),
        _ => None,
    };
    html! {
        <div class={Page}>
            <header class={Header}>
                <h1 class={ReadingTitle {}}>{title}</h1>
                <p class={Muted}>{text}</p>
                if said != Said::Unknown {
                    <p class={Muted}>{p.unsubscribe_keeps()}</p>
                }
            </header>
            if let Some(failed) = failed {
                <div class={Callout::DANGER} role="alert" tabindex="-1" autofocus>{failed}</div>
            }
            match said {
                Said::Asks | Said::Failed { wanted: false, .. } => {
                    <form method="post" action={stop}>
                        <button class={primary()} type="submit">{p.unsubscribe_stop()}</button>
                    </form>
                }
                Said::Failed { wanted: true, .. } | Said::Stopped => {
                    <form method="post" action={resume}>
                        <button class={outline()} type="submit">{p.unsubscribe_resume()}</button>
                    </form>
                }
                Said::Resumed => {
                    <form method="post" action={stop}>
                        <button class={outline()} type="submit">{p.unsubscribe_stop()}</button>
                    </form>
                }
                Said::Unknown => {
                    <p>
                        <a class={outline()} href={Contact}>{p.unsubscribe_contact()}</a>
                    </p>
                }
            }
        </div>
    }
}
