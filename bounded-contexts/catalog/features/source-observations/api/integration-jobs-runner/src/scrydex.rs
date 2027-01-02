//! What Scrydex is asked for, and the records its sets, cards and sealed products become. Each
//! request costs a credit of the account. `providers/scrydex/adapter.ts`.
use crate::{
    address::{form, segment},
    job::{BULK, Estimate},
    mapping::said,
};
use chase_sets_catalog_sync_scope_planner::gates::Usage;
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::collections::{BTreeMap, HashSet};

mod sealed;

/// All that is asked of Scrydex for an import is below one of them.
pub const HOST: &str = "https://api.scrydex.com/";

const SET: &str = "id,name,code,total,release_date,language,language_code";
const CARD: &str = "id,name,number,printed_number,rarity,rarity_code,type,images,language,language_code,expansion,printings,variants";
const LORCANA_CARD: &str = "id,name,number,printed_number,rarity,rarity_code,supertype,ink_types,ink_type,images,language,language_code,expansion,printings,variants,tcgplayer_id";
const SEALED: &str = "id,name,type,images,language,language_code,expansion";
/// How many cards, and how many sets or sealed products, a page has at most.
const CARDS_A_PAGE: u64 = 250;
const OTHERS_A_PAGE: u64 = 100;
/// What an import may ask beyond its plan: a set that grew, and the list of sets where a set's own page is missing.
const SPARE: u64 = 5;
/// What may be asked where nobody knows how many pages there are.
const UNPLANNED: u64 = 20;
const AGAIN: &str = "Scrydex gave an address for the next page that was already asked for.";
const ELSEWHERE: &str = "Scrydex gave an address for the next page that is not its own.";
const UNPAGED: &str = "Scrydex pagination metadata is inconsistent or incomplete.";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Game {
    OnePiece,
    Lorcana,
}

impl Game {
    fn label(self) -> &'static str {
        match self {
            Self::OnePiece => "One Piece",
            Self::Lorcana => "Lorcana",
        }
    }

    fn base(self) -> &'static str {
        match self {
            Self::OnePiece => "https://api.scrydex.com/onepiece/v1/",
            Self::Lorcana => "https://api.scrydex.com/lorcana/v1/",
        }
    }

    /// What the kinds of its records begin with.
    fn kind(self) -> &'static str {
        match self {
            Self::OnePiece => "one-piece",
            Self::Lorcana => "lorcana",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Wanted {
    Set,
    Cards,
    Card,
    SealedProducts,
    SealedProduct,
}

/// The game and the form of what a unit is for.
pub fn known(unit: &str) -> Result<(Game, &'static str), String> {
    Ok(match unit {
        "scrydex:one-piece:single-card:source-observation-import" => (Game::OnePiece, "card"),
        "scrydex:one-piece:set:reference-data" => (Game::OnePiece, "set"),
        "scrydex:one-piece:sealed-product:source-observation-import" => {
            (Game::OnePiece, "sealed-product")
        }
        "scrydex:lorcana:single-card:source-observation-import" => (Game::Lorcana, "card"),
        "scrydex:lorcana:set:reference-data" => (Game::Lorcana, "set"),
        "scrydex:lorcana:sealed-product:source-observation-import" => {
            (Game::Lorcana, "sealed-product")
        }
        _ => {
            return Err(format!(
                "Scrydex adapter does not support Catalog integration unit '{unit}'."
            ));
        }
    })
}

/// `planImport` of what a target says.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Plan {
    game: Game,
    pub wanted: Wanted,
    /// The set, or the one card or product.
    id: String,
    language: String,
}

impl Plan {
    pub fn read(unit: &str, values: &BTreeMap<&str, String>) -> Result<Self, String> {
        let (game, form) = known(unit)?;
        let (one, all, member, or) = match form {
            "card" => (Wanted::Card, Wanted::Cards, "cardId", " or cardId"),
            "set" => (Wanted::Set, Wanted::Set, "", ""),
            _ => (
                Wanted::SealedProduct,
                Wanted::SealedProducts,
                "sealedProductId",
                " or sealedProductId",
            ),
        };
        let (wanted, member) = match values.contains_key(member) {
            true => (one, member),
            false => (all, "expansionId"),
        };
        let id = values.get(member).map(|id| js::trim(id));
        let id = id.filter(|id| !id.is_empty()).ok_or_else(|| {
            let (label, form) = (game.label(), form.replace("set", "set reference"));
            let lacks = match wanted {
                Wanted::Card | Wanted::SealedProduct => member.to_owned(),
                _ => format!("expansionId{or}"),
            };
            format!("Scrydex {label} {form} import planning requires {lacks}.")
        })?;
        Ok(Self {
            game,
            wanted,
            id: id.to_owned(),
            language: values
                .get("languageCode")
                .cloned()
                .unwrap_or_else(|| "en".into()),
        })
    }

    /// Whether what it asks for comes in pages, and not as one record.
    pub fn has_pages(&self) -> bool {
        matches!(self.wanted, Wanted::Cards | Wanted::SealedProducts)
    }

    /// What the import is expected to ask for, after the `usage` of the account was checked. A set that
    /// was `counted` has so much, and so much of it a page.
    pub fn estimate(&self, counted: Option<(u64, u64)>, usage: &Usage<'_>) -> Estimate {
        let (cards, most, reason) = match (self.wanted, self.game) {
            (Wanted::Cards, Game::OnePiece) => (
                CARD,
                CARDS_A_PAGE,
                "Card page count requires fresh exact-query Scrydex count evidence; set imports use q=printings:<set> to include reprints.",
            ),
            (Wanted::Cards, Game::Lorcana) => (
                LORCANA_CARD,
                CARDS_A_PAGE,
                "Card page count requires fresh exact-query Scrydex count evidence; Lorcana set imports use q=expansion.id:<set>.",
            ),
            (Wanted::SealedProducts, _) => (
                SEALED,
                OTHERS_A_PAGE,
                "Sealed-product page count requires fresh exact-query Scrydex count evidence.",
            ),
            _ => ("", 0, ""),
        };
        let fallback = match self.wanted {
            Wanted::Cards | Wanted::SealedProducts => None,
            Wanted::Set => {
                Some("Selected set-reference import uses the Scrydex expansion detail endpoint.")
            }
            Wanted::Card => Some("Operator selected one explicit Scrydex card id."),
            Wanted::SealedProduct => {
                Some("Operator selected one explicit Scrydex sealed product id.")
            }
        };
        let is_listed = self.has_pages();
        let requests = match is_listed {
            true => counted.map(|(total, size)| total.div_ceil(size.max(1)).max(1)),
            false => Some(1),
        };
        let fields = cards.split(',').filter(|field| !field.is_empty());
        Estimate {
            strategy: if is_listed { BULK } else { "single-record" },
            requests,
            reason: requests.is_none().then(|| reason.to_owned()),
            page_size: is_listed.then(|| counted.map_or(most, |(_, size)| size)),
            fields: fields.collect(),
            fallback,
            check: usage.check.to_owned(),
            credits: usage.credits.map(str::to_owned),
            degraded: usage.degraded.map(str::to_owned),
        }
    }

    /// What a later count or list finds of a whole set that was read, as its profile maps it:
    /// `scrydexCardOptionRecords`, and the same of sealed products.
    pub fn options(&self, items: &[Value]) -> Result<Vec<Value>, String> {
        let text =
            |of: &Map<String, Value>, member: &str| of.get(member).cloned().unwrap_or_default();
        let option = |sent: &Value| {
            if self.wanted == Wanted::SealedProducts {
                let of = sealed::product(sent);
                let id = of.get("id").cloned();
                let id = id.ok_or("Scrydex One Piece sealed-product option is missing id.")?;
                return Ok(json!({
                    "name": of.get("name").unwrap_or(&id),
                    "sealedProductId": id,
                    "expansionId": self.id,
                    "type": text(&of, "type"),
                    "language": text(&of, "language"),
                    "languageCode": text(&of, "language_code"),
                }));
            }
            let of = card(sent, self.game);
            let id = of.get("id").cloned();
            let id = id.ok_or("Scrydex One Piece card option is missing id.")?;
            let number = of.get("printed_number").or_else(|| of.get("number"));
            let name = [of.get("name"), number].into_iter().flatten();
            let name: Vec<&str> = name.filter_map(Value::as_str).collect();
            let kind = of.get("supertype").or_else(|| of.get("type"));
            Ok(json!({
                "cardId": id,
                "name": name.join(" #"),
                "expansionId": self.id,
                "number": text(&of, "number"),
                "printedNumber": text(&of, "printed_number"),
                "rarity": text(&of, "rarity"),
                "rarityCode": text(&of, "rarity_code"),
                "type": kind,
                "inkColor": null,
                "tcgplayerProductId": null,
                "language": text(&of, "language"),
                "languageCode": text(&of, "language_code"),
            }))
        };
        items.iter().map(option).collect()
    }

    /// The set an import of cards or sealed products asks for.
    pub fn id(&self) -> &str {
        &self.id
    }

    /// The one record it asks for.
    pub fn url(&self) -> String {
        let place = match self.wanted {
            Wanted::Set => "expansions",
            Wanted::Card | Wanted::Cards => "cards",
            Wanted::SealedProduct | Wanted::SealedProducts => "sealed",
        };
        format!("{}{place}/{}", self.game.base(), segment(&self.id))
    }

    /// The pages of a set's cards or sealed products.
    pub fn pages(&self) -> Pages {
        let Self { game, id, .. } = self;
        if self.wanted == Wanted::SealedProducts {
            return self.sealed(id);
        }
        let is_plain = |c: char| c.is_ascii_alphanumeric() || "_-".contains(c);
        let set = match id.chars().all(is_plain) {
            true => id.clone(),
            false => format!("\"{}\"", id.replace('"', "\\\"")),
        };
        let (member, fields) = match game {
            Game::OnePiece => ("printings", CARD),
            Game::Lorcana => ("expansion.id", LORCANA_CARD),
        };
        let query = [
            ("page_size", CARDS_A_PAGE.to_string()),
            ("q", format!("{member}:{set}")),
            ("select", fields.to_owned()),
        ];
        Pages::new(*game, "cards".to_owned(), &query)
    }

    /// The pages of the sealed products of the set `id`.
    pub fn sealed(&self, id: &str) -> Pages {
        let query = [
            ("page_size", OTHERS_A_PAGE.to_string()),
            ("select", SEALED.to_owned()),
        ];
        Pages::new(
            self.game,
            format!("expansions/{}/sealed", segment(id)),
            &query,
        )
    }

    /// The pages of every set, for one that Scrydex does not know by the id it was asked with.
    pub fn sets(&self) -> Pages {
        let query = [
            ("page_size", OTHERS_A_PAGE.to_string()),
            ("select", SET.to_owned()),
        ];
        Pages::new(self.game, "expansions".to_owned(), &query)
    }

    /// The set that is asked for among those of a page, by its id, its code or its name.
    pub fn named(&self, items: &[Value]) -> Option<Value> {
        let wanted = slug(&self.id);
        items.iter().map(expansion).find(|set| {
            let names = ["id", "code", "name"].iter();
            let names = names.filter_map(|member| said(set.get(member)));
            names.into_iter().any(|name| slug(&name) == wanted)
        })
    }

    /// The set of an answer to `url`. None where it does not say its id or its name.
    pub fn set(&self, body: &Value) -> Option<Value> {
        let set = expansion(single(body));
        let is_known = ["id", "name"].iter().all(|of| said(set.get(of)).is_some());
        is_known.then_some(set)
    }

    /// Why a set is not recorded that neither its own page nor the list has.
    pub fn nameless(&self) -> String {
        let label = self.game.label();
        format!("Scrydex {label} set reference payload is missing id or name.")
    }

    /// The record of a set.
    pub fn reference(&self, set: Value, url: &str) -> Value {
        let kind = format!("{}-set-reference", self.game.kind());
        json!({ "kind": kind, "expansion": set, "sourceUrl": url })
    }

    /// `scrydexCardRecords` of one card: a record for each printing in One Piece, and one in
    /// Lorcana.
    pub fn cards(&self, sent: &Value, url: &str) -> Result<Vec<Value>, String> {
        let mut card = card(sent, self.game);
        let is_english =
            said(card.get("language")).is_some_and(|of| of.to_lowercase() == "english");
        if self.game == Game::Lorcana && !card.contains_key("language_code") && is_english {
            let of_set = card["expansion"].get("language_code").cloned();
            let language = of_set.unwrap_or_else(|| self.language.clone().into());
            card.insert("language_code".into(), language);
        }
        if self.wanted == Wanted::Card && !card.contains_key("id") {
            card.insert("id".into(), self.id.clone().into());
        }
        if !card.contains_key("id") {
            let label = self.game.label();
            return Err(format!("Scrydex {label} card payload is missing id."));
        }
        if self.game == Game::Lorcana {
            return Ok(vec![
                json!({ "kind": "lorcana-card", "card": card, "sourceUrl": url }),
            ]);
        }
        let printings = printings(&card, sent).into_iter();
        Ok(printings
            .map(|printing| {
                let mut record = Map::new();
                record.insert("kind".into(), "one-piece-card".into());
                if let Some(key) = printing.key {
                    record.insert("cardVariantKey".into(), key.into());
                }
                if let Some(label) = printing.label {
                    record.insert("cardVariantLabel".into(), label.into());
                }
                let mut card = card.clone();
                match printing.pictures.is_empty() {
                    true => drop(card.shift_remove("imageUrls")),
                    false => drop(card.insert("imageUrls".into(), printing.pictures.into())),
                }
                record.insert("card".into(), card.into());
                record.insert("sourceUrl".into(), url.into());
                record.into()
            })
            .collect())
    }

    /// The record of a sealed product.
    pub fn product(&self, sent: &Value, url: &str) -> Result<Value, String> {
        let product = sealed::product(sent);
        // An import of one product records it even where the answer does not say its id.
        if self.wanted != Wanted::SealedProduct && !product.contains_key("id") {
            let label = self.game.label();
            return Err(format!(
                "Scrydex {label} sealed-product payload is missing id."
            ));
        }
        let form = sealed::form(product.get("name").and_then(Value::as_str).unwrap_or(""));
        Ok(json!({
            "kind": format!("{}-sealed-product", self.game.kind()),
            "sealedProduct": product,
            "sealedProductForm": form,
            "sourceUrl": url,
        }))
    }
}

/// `scrydexRequestBound`: how often Scrydex may be asked for one import, and the pages it was asked for.
#[derive(Debug)]
pub struct Bound {
    most: u64,
    asked: u64,
    pages: HashSet<String>,
}

impl Bound {
    /// For an import that was `planned` with so many requests.
    pub fn new(planned: Option<u64>) -> Self {
        let planned = planned.filter(|planned| *planned > 0);
        Self {
            most: planned.map_or(UNPLANNED, |planned| planned.saturating_add(SPARE)),
            asked: 0,
            pages: HashSet::new(),
        }
    }

    /// Counts one more request, or says why it is not made.
    pub fn take(&mut self, url: &str) -> Result<(), String> {
        let most = self.most;
        if self.asked >= most {
            return Err(format!(
                "Scrydex has more pages than were planned. It was asked {most} times and is not asked again."
            ));
        }
        self.asked += 1;
        self.pages.extend(Self::page(url));
        Ok(())
    }

    fn has(&self, url: &str) -> bool {
        Self::page(url).is_some_and(|page| self.pages.contains(&page))
    }

    /// The address with its parameters in one order.
    fn page(url: &str) -> Option<String> {
        let mut url = url::Url::parse(url).ok()?;
        url.set_fragment(None);
        let mut query: Vec<_> = url.query_pairs().into_owned().collect();
        query.sort_by(|(a, _), (b, _)| a.encode_utf16().cmp(b.encode_utf16()));
        url.query_pairs_mut().clear().extend_pairs(query);
        Some(url.into())
    }
}

/// `fetchScrydexPagedJson`: the address of each page, by what the one before it said.
#[derive(Debug, Clone)]
pub struct Pages {
    base: &'static str,
    path: String,
    query: Vec<(&'static str, String)>,
    size: usize,
    page: u64,
    next: Option<String>,
    counted: Option<(u64, u64)>,
    /// How many pages were read, and how many of them said how much there is.
    read: [usize; 2],
}

impl Pages {
    fn new(game: Game, path: String, query: &[(&'static str, String)]) -> Self {
        let size = query.first().and_then(|(_, size)| size.parse().ok());
        let mut pages = Self {
            base: game.base(),
            path,
            query: query.to_vec(),
            size: size.unwrap_or(0),
            page: 1,
            next: None,
            counted: None,
            read: [0; 2],
        };
        pages.next = Some(pages.numbered());
        pages
    }

    /// The page to ask for, if there is another one.
    pub fn next(&self) -> Option<&str> {
        self.next.as_deref()
    }

    /// How much there is and how much of it a page has, if every page said so.
    pub fn total(&self) -> Option<(u64, u64)> {
        let [read, counted] = self.read;
        self.counted.filter(|_| read == counted)
    }

    fn numbered(&self) -> String {
        let mut url = format!("{}{}?page={}", self.base, self.path, self.page);
        for (member, value) in &self.query {
            url.push_str(&format!("&{member}={}", form(value)));
        }
        url
    }

    /// Takes the answer to `next`: what is on that page.
    pub fn take<'a>(&mut self, body: &'a Value, bound: &Bound) -> Result<&'a [Value], String> {
        let found = items(body);
        self.read[0] += 1;
        self.next = None;
        if total(body).is_some() || self.counted.is_some() {
            let counted = counted(body, self.page).ok_or(UNPAGED)?;
            if *self.counted.get_or_insert(counted) != counted {
                return Err(UNPAGED.into());
            }
            self.read[1] += 1;
            self.page += 1;
            if self.page <= counted.0.div_ceil(counted.1) {
                self.next = Some(self.numbered());
            }
            return Ok(found);
        }
        let either = |of: &Value, members: [&str; 2]| {
            let value = of.get(members[0]).filter(|value| !value.is_null());
            value.or_else(|| of.get(members[1])).cloned()
        };
        if let Some(next) = said(either(body, ["next_page", "nextPage"]).as_ref()) {
            self.page += 1;
            let next = self.own(&next).ok_or(ELSEWHERE)?;
            if bound.has(&next) {
                return Err(AGAIN.into());
            }
            self.next = Some(next);
            return Ok(found);
        }
        let inside = |of: &str, member: &str| body.get(of)?.get(member).cloned();
        let pages = ["total_pages", "totalPages", "pages"].iter();
        let pages = pages.map(|member| body.get(member).cloned());
        let pages = pages.chain(["meta", "pagination"].map(|of| inside(of, "total_pages")));
        let last = pages.flatten().find_map(|value| positive(&value));
        if last.is_some_and(|last| (self.page as f64) < last) {
            self.page += 1;
            self.next = Some(self.numbered());
            return Ok(found);
        }
        let more = [
            either(body, ["has_more", "hasMore"]),
            inside("meta", "has_more"),
            inside("pagination", "has_more"),
        ];
        let more = more.iter().flatten().find_map(Value::as_bool);
        if more == Some(true) && found.len() >= self.size {
            self.page += 1;
            self.next = Some(self.numbered());
        }
        Ok(found)
    }

    /// `absoluteScrydexUrl`: an address that a page gives, where it is one of Scrydex's own.
    fn own(&self, next: &str) -> Option<String> {
        let base = url::Url::parse(self.base).ok()?;
        let next = base.join(next).ok()?;
        let is_own = next.origin() == base.origin()
            && next.username().is_empty()
            && next.password().is_none();
        is_own.then(|| next.into())
    }
}

fn total(body: &Value) -> Option<&Value> {
    let total = body.get("total_count").filter(|total| !total.is_null());
    total.or_else(|| body.get("totalCount"))
}

/// `validateScrydexPaginationPage`: how much there is, and how much of it a page has.
fn counted(body: &Value, page: u64) -> Option<(u64, u64)> {
    let size = body.get("page_size").filter(|size| !size.is_null());
    let size = whole(size.or_else(|| body.get("pageSize"))?)?;
    let total = whole(total(body)?)?;
    let found = u64::try_from(body.get("data")?.as_array()?.len()).ok()?;
    let is_said = |member: &str, wanted: u64| body.get(member).and_then(whole) == Some(wanted);
    let is_whole = size > 0
        && is_said("page", page)
        && (body.get("count").is_none() || is_said("count", found))
        && found == size.min(total.saturating_sub((page - 1).saturating_mul(size)));
    is_whole.then_some((total, size))
}

/// A whole number that JavaScript holds exactly, and is not below zero.
fn whole(value: &Value) -> Option<u64> {
    const MOST: f64 = 9_007_199_254_740_991.0;
    let number = value.as_f64()?;
    ((0.0..=MOST).contains(&number) && number.fract() == 0.0).then_some(number as u64)
}

/// `positiveInteger`
fn positive(value: &Value) -> Option<f64> {
    let number = match value {
        Value::Number(number) => number.as_f64()?,
        Value::String(text) => js::trim(text).parse().ok()?,
        _ => return None,
    };
    (number.is_finite() && number.fract() == 0.0 && number > 0.0).then_some(number)
}

/// `extractScrydexItems`
fn items(body: &Value) -> &[Value] {
    let members = ["data", "items", "results"].iter();
    let listed = body.as_array().or_else(|| {
        let mut lists = members.filter_map(|member| body.get(member)?.as_array());
        lists.next()
    });
    listed.map_or(&[], Vec::as_slice)
}

/// The first record below one of `members`, in it or in its list.
fn inner<'a>(of: &'a Value, members: &[&str]) -> Option<&'a Value> {
    members.iter().find_map(|member| match of.get(member)? {
        Value::Array(items) => items.iter().find(|item| item.is_object()),
        item => Some(item).filter(|item| item.is_object()),
    })
}

/// `extractScrydexSingleRecord`
fn single(body: &Value) -> &Value {
    inner(body, &["data", "item", "result", "record", "expansion"]).unwrap_or(body)
}

/// `stringArrayValue`
fn texts(value: Option<&Value>) -> Vec<String> {
    let items = value.and_then(Value::as_array);
    let items = items.into_iter().flatten();
    items.filter_map(|item| said(Some(item))).collect()
}

/// The members of a record that say something, as texts.
fn kept(from: &Value, members: &[&str]) -> Map<String, Value> {
    let members = members.iter();
    members
        .filter_map(|member| Some(((*member).to_owned(), said(from.get(member))?.into())))
        .collect()
}

/// A number as it was sent, or a text.
fn numbered(value: Option<&Value>) -> Option<Value> {
    let value = value?;
    match value.is_number() {
        true => Some(value.clone()),
        false => said(Some(value)).map(Value::from),
    }
}

/// `sanitizeScrydexExpansion`
fn expansion(sent: &Value) -> Value {
    let mut set = kept(sent, &["id", "name", "code"]);
    if let Some(total) = numbered(sent.get("total")) {
        set.insert("total".into(), total);
    }
    set.extend(kept(sent, &["release_date", "language", "language_code"]));
    set.into()
}

/// `sanitizeScrydexCard`
fn card(sent: &Value, game: Game) -> Map<String, Value> {
    let mut card = kept(
        sent,
        &[
            "id",
            "name",
            "number",
            "printed_number",
            "rarity",
            "rarity_code",
        ],
    );
    let mut put = |member: &str, value: Option<Value>| {
        let value = value.filter(|value| value.as_array().is_none_or(|items| !items.is_empty()));
        if let Some(value) = value {
            card.insert(member.to_owned(), value);
        }
    };
    let text = |member: &str| said(sent.get(member)).map(Value::from);
    match game {
        Game::OnePiece => put("type", text("type")),
        Game::Lorcana => {
            put("supertype", text("supertype"));
            put("ink_types", Some(texts(sent.get("ink_types")).into()));
            put("ink_type", text("ink_type"));
        }
    }
    let sold = sent.get("tcgplayer_id").filter(|id| !id.is_null());
    put(
        "tcgplayer_id",
        numbered(sold.or_else(|| sent.get("tcgplayerId"))),
    );
    put("imageUrls", Some(pictures(sent.get("images")).into()));
    put("language", text("language"));
    put("language_code", text("language_code"));
    put("expansion", Some(expansion(&sent["expansion"])));
    put("printings", Some(texts(sent.get("printings")).into()));
    let variants = sent.get("variants").and_then(Value::as_array);
    let variants = variants.into_iter().flatten().filter_map(|variant| {
        let mut kept = kept(variant, &["name"]);
        let printings = texts(variant.get("printings"));
        if !printings.is_empty() {
            kept.insert("printings".into(), printings.into());
        }
        (!kept.is_empty()).then_some(Value::Object(kept))
    });
    put("variants", Some(variants.collect()));
    card
}

/// `scrydexImageUrls`
fn pictures(images: Option<&Value>) -> Vec<String> {
    let secure = |value: Option<&Value>| {
        let url = said(value)?;
        let parsed = url::Url::parse(&url).ok()?;
        (parsed.scheme() == "https").then_some(url)
    };
    let mut pictures: Vec<String> = Vec::new();
    let images = images.and_then(Value::as_array);
    for image in images.into_iter().flatten() {
        let sizes = ["large", "medium", "small", "url"];
        let found = match secure(Some(image)) {
            Some(url) => vec![url],
            None => sizes
                .iter()
                .filter_map(|of| secure(image.get(of)))
                .collect(),
        };
        for url in found {
            if !pictures.contains(&url) {
                pictures.push(url);
            }
        }
    }
    pictures
}

struct Printing {
    /// None for the ordinary one, which keeps the card's own key.
    key: Option<String>,
    label: Option<String>,
    pictures: Vec<String>,
}

/// `scrydexOnePiecePrintings`: those a card has in its own set, the ordinary one first.
fn printings(card: &Map<String, Value>, sent: &Value) -> Vec<Printing> {
    let own = ["id", "code"].iter();
    let own = own.filter_map(|of| Some(card["expansion"].get(of)?.as_str()?.to_lowercase()));
    let own: Vec<_> = own.collect();
    // The last of a name counts, at the place of the first.
    let mut home: Vec<(String, Vec<String>)> = Vec::new();
    let variants = sent.get("variants").and_then(Value::as_array);
    for variant in variants.into_iter().flatten() {
        let Some(name) = said(variant.get("name")) else {
            continue;
        };
        let first = texts(variant.get("printings")).into_iter().next();
        if first.is_none_or(|set| !own.contains(&set.to_lowercase())) {
            continue;
        }
        let pictures = pictures(variant.get("images"));
        match home.iter_mut().find(|(known, _)| *known == name) {
            Some((_, held)) => *held = pictures,
            None => home.push((name, pictures)),
        }
    }
    let pictures = texts(card.get("imageUrls"));
    let of = |name: &str| home.iter().position(|(known, _)| known == name);
    let Some(ordinary) = of("normal")
        .or_else(|| of("foil"))
        .or((!home.is_empty()).then_some(0))
    else {
        return vec![Printing {
            key: None,
            label: None,
            pictures,
        }];
    };
    let (name, own) = home.remove(ordinary);
    // The card's own picture shows the ordinary printing, so no other one borrows it.
    let first = Printing {
        key: None,
        label: Some(label(&name)),
        pictures: if pictures.is_empty() { own } else { pictures },
    };
    let others = home.into_iter().map(|(name, pictures)| Printing {
        label: Some(label(&name)),
        key: Some(name),
        pictures,
    });
    std::iter::once(first).chain(others).collect()
}

/// `printingLabel`: `mangaAltArt` is "Manga Alternate Art".
fn label(name: &str) -> String {
    if name == "normal" {
        return "Nonfoil".into();
    }
    let mut spaced = String::new();
    let mut before = ' ';
    for c in name.chars() {
        if c.is_ascii_uppercase() && (before.is_ascii_lowercase() || before.is_ascii_digit()) {
            spaced.push(' ');
        }
        spaced.push(c);
        before = c;
    }
    let words = spaced.split(' ').map(|word| {
        if word.to_lowercase() == "alt" {
            return "Alternate".to_owned();
        }
        let mut rest = word.chars();
        let first = rest.next().map(|c| match c.len_utf16() {
            1 => c.to_uppercase().collect(),
            // JavaScript asks for half of it, which has no capital.
            _ => c.to_string(),
        });
        first.unwrap_or_default() + rest.as_str()
    });
    words.collect::<Vec<_>>().join(" ")
}

/// `normalizePlanSegment`
fn slug(text: &str) -> String {
    let mut slug = String::new();
    for c in js::trim(text).to_lowercase().chars() {
        match c {
            'a'..='z' | '0'..='9' => slug.push(c),
            _ if slug.ends_with('-') => {}
            _ => slug.push('-'),
        }
    }
    slug.trim_matches('-').to_owned()
}

#[cfg(test)]
mod tests;
