//! The sets of providers that send all of one in a few answers, which are read before anything is
//! recorded.
use super::*;
use crate::{lorcanajson, lorcast, mtgjson, ygojson, ygoprodeck};

const LORCANAJSON: &str = "LorcanaJSON";

/// What is asked of a provider for one set.
struct Asking<'a> {
    provider: &'a Providers,
    name: &'static str,
    until: Instant,
    left: usize,
}

impl Asking<'_> {
    async fn text(&mut self, claim: &Claim<'_, '_>, url: &str) -> Result<String, Halt> {
        // Only a worker that stops ends it: what was read is not kept.
        claim.check_since(std::time::Instant::now(), Duration::MAX)?;
        let read = self.provider.read(url, self.left, self.until, |_| false);
        let (_, body) = read
            .await
            .map_err(|unread| Halt::Fail(self.words(unread)))?;
        self.left -= body.len();
        let body = String::from_utf8_lossy(&body);
        Ok(body.strip_prefix('\u{feff}').unwrap_or(&body).to_owned())
    }

    /// Why an answer could not be read.
    fn words(&self, unread: Unread) -> String {
        let name = self.name;
        match unread {
            Unread::Unasked => format!("{name} is not asked at an address of its own."),
            Unread::Unreached(_) => "fetch failed".into(),
            Unread::Refused(status, _) => format!("{name} request failed with HTTP {status}."),
            Unread::Cut(..) => "terminated".into(),
            Unread::Endless => format!("The {name} set is longer than {} MiB.", LONGEST >> 20),
            Unread::Late => {
                if name == LORCANAJSON {
                    return lorcanajson::LATE.into();
                }
                let most = READING.as_millis();
                format!("{name} request did not finish within {most} ms.")
            }
        }
    }
}

impl Imports {
    /// Records a set of `name`: how many observations, and those that belong to a sync run.
    pub(super) async fn files(
        &self,
        claim: &mut Claim<'_, '_>,
        turn: &Turn<'_>,
        chosen: &Stored,
    ) -> Result<(usize, Vec<Matchable>), Halt> {
        let (unit, values) = (&turn.version.unit, &turn.target.values);
        let estimate = match turn.version.provider.as_str() {
            "lorcast" => lorcast::Plan::read(unit, values).map(|plan| Some(plan.estimate())),
            "lorcanajson" => {
                lorcanajson::Plan::read(unit, values).map(|plan| Some(plan.estimate()))
            }
            _ => Ok(None),
        };
        if let Some(estimate) = estimate.map_err(Halt::Fail)? {
            turn.plans(estimate);
        }
        let contract = chosen.contract().map_err(Halt::Fail)?;
        // The claim is held for the whole time the provider is asked.
        claim.renew().await?;
        let (provider, name) = match turn.version.provider.as_str() {
            "mtgjson" => (&self.settings.mtgjson, "MTGJSON"),
            "ygojson" => (&self.settings.ygojson, "YGOJSON"),
            "lorcast" => (&self.settings.lorcast, "Lorcast"),
            "lorcanajson" => (&self.settings.lorcanajson, LORCANAJSON),
            _ => (&self.settings.ygoprodeck, "YGOPRODeck"),
        };
        let reading = match name {
            LORCANAJSON => lorcanajson::READING,
            _ => READING,
        };
        let mut asking = Asking {
            provider,
            name,
            until: Instant::now() + reading,
            left: LONGEST,
        };
        let mut recording = Recording::new(claim, turn, &contract)?;
        match name {
            "MTGJSON" => recording.mtgjson(claim, &mut asking).await?,
            "YGOJSON" => recording.ygojson(claim, &mut asking).await?,
            "Lorcast" => recording.lorcast(claim, &mut asking).await?,
            LORCANAJSON => recording.lorcanajson(claim, &mut asking).await?,
            _ => recording.ygoprodeck(claim, &mut asking).await?,
        }
        recording.flush(claim).await?;
        Ok((recording.observed, recording.rows))
    }
}

impl Recording<'_> {
    /// Adds what was read of one card or set.
    pub(super) async fn take(
        &mut self,
        claim: &mut Claim<'_, '_>,
        payloads: Result<Vec<Value>, String>,
    ) -> Result<(), Halt> {
        for payload in self.or_stop(claim, payloads).await? {
            self.turn.was_sent(&payload);
            let of = self.contract.observation(&payload);
            let of = self.or_stop(claim, of).await?;
            self.add(claim, vec![of]).await?;
        }
        Ok(())
    }

    async fn mtgjson(
        &mut self,
        claim: &mut Claim<'_, '_>,
        asking: &mut Asking<'_>,
    ) -> Result<(), Halt> {
        let (unit, values) = (&self.turn.version.unit, &self.turn.target.values);
        let plan = mtgjson::Plan::read(unit, values).map_err(Halt::Fail)?;
        let body = asking.text(claim, &plan.url()).await?;
        let file = mtgjson::File::read(&plan, &body).map_err(Halt::Fail)?;
        if !plan.has_cards {
            return self.take(claim, Ok(vec![file.reference()])).await;
        }
        for card in &file.cards {
            self.take(claim, file.payloads(card)).await?;
        }
        Ok(())
    }

    async fn lorcast(
        &mut self,
        claim: &mut Claim<'_, '_>,
        asking: &mut Asking<'_>,
    ) -> Result<(), Halt> {
        let (unit, values) = (&self.turn.version.unit, &self.turn.target.values);
        let plan = lorcast::Plan::read(unit, values).map_err(Halt::Fail)?;
        let body = asking.text(claim, &plan.url()).await?;
        if !plan.has_cards {
            return self.take(claim, plan.set(&body).map(|set| vec![set])).await;
        }
        let cards = plan.cards(&body).map_err(Halt::Fail)?;
        for card in &cards {
            let payload = plan.card(card, cards.len());
            self.take(claim, payload.map(|payload| vec![payload]))
                .await?;
        }
        Ok(())
    }

    async fn lorcanajson(
        &mut self,
        claim: &mut Claim<'_, '_>,
        asking: &mut Asking<'_>,
    ) -> Result<(), Halt> {
        let (unit, values) = (&self.turn.version.unit, &self.turn.target.values);
        let plan = lorcanajson::Plan::read(unit, values).map_err(Halt::Fail)?;
        let body = asking.text(claim, &plan.url()).await?;
        let file = plan.file(&body).map_err(Halt::Fail)?;
        if !plan.has_cards {
            return self.take(claim, Ok(vec![file.reference()])).await;
        }
        for card in &file.cards {
            self.take(claim, file.payloads(card)).await?;
        }
        Ok(())
    }

    async fn ygojson(
        &mut self,
        claim: &mut Claim<'_, '_>,
        asking: &mut Asking<'_>,
    ) -> Result<(), Halt> {
        let (unit, values) = (&self.turn.version.unit, &self.turn.target.values);
        let plan = ygojson::Plan::read(unit, values).map_err(Halt::Fail)?;
        let body = asking.text(claim, &plan.url()).await?;
        self.take(claim, plan.payload(&body).map(|payload| vec![payload]))
            .await
    }

    async fn ygoprodeck(
        &mut self,
        claim: &mut Claim<'_, '_>,
        asking: &mut Asking<'_>,
    ) -> Result<(), Halt> {
        use ygoprodeck::{Card, Plan, cards_url, found, page, reference, sets_url};
        let (unit, values) = (&self.turn.version.unit, &self.turn.target.values);
        let plan = Plan::read(unit, values).map_err(Halt::Fail)?;
        let listed = match &plan {
            Plan::Reference(wanted) | Plan::Coded(wanted) => {
                let sets = asking.text(claim, &sets_url()).await?;
                found(&sets, wanted).map_err(Halt::Fail)?
            }
            _ => None,
        };
        let (member, wanted) = match plan {
            Plan::Reference(_) => {
                let words =
                    "YGOPRODeck set reference payload was not found for the requested scope.";
                let set = listed.ok_or_else(|| Halt::Fail(words.into()))?;
                return self.take(claim, Ok(vec![reference(set)])).await;
            }
            Plan::Named(name) => ("cardset", name),
            Plan::Coded(code) => {
                let name = listed
                    .as_ref()
                    .and_then(|set| set.get("set_name")?.as_str());
                let name = name.filter(|name| !name.is_empty()).ok_or_else(|| {
                    Halt::Fail(format!(
                        "YGOPRODeck set code '{code}' did not resolve to a set name."
                    ))
                })?;
                ("cardset", name.to_owned())
            }
            Plan::Card(id) => ("id", id),
        };
        let url = cards_url(member, &wanted);
        let (mut cards, mut next) = (Vec::new(), Some(url.clone()));
        while let Some(url) = next {
            let body = asking.text(claim, &url).await?;
            let (more, further) = page(&body).map_err(Halt::Fail)?;
            cards.extend(more);
            next = further;
        }
        if member == "cardset" {
            for card in cards {
                let payloads = Card::read(&card).and_then(|card| card.in_set(&wanted, &url));
                self.take(claim, payloads).await?;
            }
            return Ok(());
        }
        let cards: Result<Vec<_>, _> = cards.iter().map(|card| Card::read(card)).collect();
        let cards = cards.map_err(Halt::Fail)?;
        let card = cards.iter().find(|card| card.has_id(&wanted));
        let words = "YGOPRODeck card payload was not found for the requested scope.";
        let card = card.ok_or_else(|| Halt::Fail(words.into()))?;
        self.take(claim, card.alone(&url).map(|payload| vec![payload]))
            .await
    }
}
