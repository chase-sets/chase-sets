//! A set whose provider sends all of it in one file, as MTGJSON does.
use super::*;
use crate::mtgjson::{File, Plan};

impl Imports {
    /// Records a set of MTGJSON or its cards: how many observations, and those that belong to a
    /// sync run.
    pub(super) async fn mtgjson(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        chosen: &Stored,
    ) -> Result<(usize, Vec<Matchable>), Halt> {
        let plan = Plan::read(&turn.version.unit, &turn.target.values).map_err(Halt::Fail)?;
        let contract = chosen.contract().map_err(Halt::Fail)?;
        // The claim is held for the whole time the provider is asked.
        claim.renew().await?;
        let (url, until) = (plan.url(), Instant::now() + READING);
        let read = self.settings.mtgjson.read(&url, LONGEST, until, |_| false);
        let (_, body) = read.await.map_err(|unread| Halt::Fail(words(unread)))?;
        let body = String::from_utf8_lossy(&body);
        let body = body.strip_prefix('\u{feff}').unwrap_or(&body);
        let file = File::read(&plan, body).map_err(Halt::Fail)?;

        let mut recording = Recording::new(claim, turn, &contract)?;
        if !plan.has_cards {
            let of = contract
                .observation(&file.reference())
                .map_err(Halt::Fail)?;
            recording.add(claim, vec![of]).await?;
        }
        for card in file.cards.iter().filter(|_| plan.has_cards) {
            for payload in recording.or_stop(claim, file.payloads(card)).await? {
                let of = recording
                    .or_stop(claim, contract.observation(&payload))
                    .await?;
                recording.add(claim, vec![of]).await?;
            }
        }
        recording.flush(claim).await?;
        Ok((recording.observed, recording.rows))
    }
}

/// Why a file could not be read.
fn words(unread: Unread) -> String {
    match unread {
        Unread::Unasked => "MTGJSON is not asked for a set that is not written as one.".into(),
        Unread::Unreached(_) => "fetch failed".into(),
        Unread::Refused(status, _) => format!("MTGJSON request failed with HTTP {status}."),
        Unread::Cut(..) => "terminated".into(),
        Unread::Endless => format!("The MTGJSON set is longer than {} MiB.", LONGEST >> 20),
        Unread::Late => {
            let most = READING.as_millis();
            format!("MTGJSON request did not finish within {most} ms.")
        }
    }
}
