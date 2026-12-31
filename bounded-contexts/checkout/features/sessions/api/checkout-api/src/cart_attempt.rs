//! One change of a cart, however many lines it is about: `cart-attempt.ts`. What the cart gains and
//! the result of the attempt are stored together or not at all, so whoever asks again under the same
//! id is told the first result.

use crate::{
    NAME, Row,
    attempts::{Asked, MOST_COMMANDS, is_attempt, is_target, receipt},
    cart::{self, STREAM},
    cart_commands::{Add, Command, MOST_GUEST_LINES, Stop, TOO_MANY, Way, Write},
    cart_state::{LINE_TAKEN, Line, NO_LINE, NOT_YOURS, NewLine, Refused, State, required},
};
use chase_sets_api_mounts::{
    Answer, Commits, Failed,
    product_selection::{Misshapen, product},
    rows::{Bind, all},
};
use chase_sets_event_store::{
    Append, Context, Expected, NewEvent, Pool, StoreError, append_all, create_id, now, read_stream,
};
use chase_sets_projection_runner::js;
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};

/// `CHECKOUT_CART_ATTEMPT_MAX_REDECISIONS`
pub(crate) const DECIDED_AGAIN: usize = 2;
const NO_ATTEMPT: &str = "A caller-created cart attempt is required.";
const INACTIVE: &str = "Cart lines may only reference active catalog items.";
const ANOTHER_PRODUCT: &str = "Cart line product id does not match the selected options.";
/// The longest message a result keeps.
const LONGEST: usize = 512;

pub(crate) const ITEM: &str = "\
SELECT item.catalog_item_id, item.language_code, item.title, item.subtitle, item.status, item.product_schema,
       picture.image_url,
       picture.asset_srcset AS image_srcset,
       picture.fallback_url AS image_loading_url,
       picture.fallback_alt AS image_loading_alt,
       picture.fallback_srcset AS image_loading_srcset
FROM checkout_catalog_items AS item
LEFT JOIN checkout_catalog_item_pictures AS picture ON picture.catalog_item_id = item.catalog_item_id
WHERE item.catalog_item_id = $1";

/// Who changes which cart, and where what it stores is told.
pub struct Buyer<'a> {
    pub db: &'a Pool,
    pub commits: &'a Commits,
    pub context: &'a Context,
    pub owner: &'a str,
    pub is_guest: bool,
}

impl Buyer<'_> {
    /// `runCartAttempt`
    pub async fn change(&self, way: Way, body: &Value, line: &str) -> Result<Answer, Failed> {
        match self.attempt(way, body, line).await {
            Ok(result) => Ok(way.told(result)),
            Err(stop) => stop.told(),
        }
    }

    /// `executeCartAttempt`
    async fn attempt(&self, way: Way, body: &Value, line: &str) -> Result<Value, Stop> {
        let write = way.write(body, line)?;
        let id = body.get("attemptId").and_then(Value::as_str);
        let id = id.filter(|id| is_attempt(id) && is_target(&write.target));
        let Some(id) = id else {
            let code = "checkout_attempt_required";
            return Err(Stop::Refused(code, NO_ATTEMPT.into()));
        };
        if !(1..=MOST_COMMANDS).contains(&write.commands.len()) {
            return Err(Stop::Refused("cart_attempt_too_large", TOO_MANY.into()));
        }
        self.done(&write, &hash(body), id).await
    }

    /// The same for commands that are known already, under an id that is.
    pub(crate) async fn done(&self, write: &Write, hash: &str, id: &str) -> Result<Value, Stop> {
        let asked = Asked::named(self.owner, write.kind, &write.target, hash, id);
        if let Some(told) = asked.known(self.db).await? {
            return Ok(told);
        }
        for _ in 0..=DECIDED_AGAIN {
            let mut result = asked.answer("committed");
            let (carts, vector) = self.decide(write).await?;
            result["vector"] = vector;
            let changes: Vec<Change<'_>> = carts.iter().map(Cart::change).collect();
            if let Some(told) = self.stored(&asked, &changes, result).await? {
                return Ok(told);
            }
        }
        let mut result = asked.answer("failed-safe");
        result["reason"] = "cart-changed".into();
        let told = self.stored(&asked, &[], result).await?;
        told.ok_or_else(|| Failed::from(StoreError::Conflict).into())
    }

    /// Stores what these streams gain with the result, and tells it. Where another request under the
    /// same id was first, its result is told instead. None where a stream changed meanwhile.
    pub(crate) async fn stored(
        &self,
        asked: &Asked<'_>,
        changes: &[Change<'_>],
        mut result: Value,
    ) -> Result<Option<Value>, Failed> {
        let completed = [asked.completed(&result)];
        let attempt = asked.stream();
        // What was read and stays as it is must still be what it was.
        let changes = changes
            .iter()
            .filter(|change| change.version > 0 || !change.events.is_empty());
        let mut appends: Vec<Append<'_>> = changes
            .map(|change| Append {
                stream: change.stream,
                expected: Expected::Version(change.version),
                context: self.context,
                events: change.events,
            })
            .collect();
        appends.push(Append {
            stream: &attempt,
            expected: Expected::Version(0),
            context: self.context,
            events: &completed,
        });
        let stored = {
            let mut db = self.db.session().await?;
            append_all(&mut db, &appends).await
        };
        match stored {
            Ok(stored) => {
                for events in &stored {
                    self.commits.record(NAME, events);
                }
                if let Some(event) = stored.last().and_then(|events| events.first()) {
                    result["commitReceipt"] = receipt(event);
                }
                Ok(Some(result))
            }
            Err(StoreError::Conflict) => asked.known(self.db).await,
            Err(error) => Err(error.into()),
        }
    }

    /// `decideBatch`: each command on what the ones before it made of the carts. One that is refused
    /// changes nothing, and the others go on.
    async fn decide(&self, write: &Write) -> Result<(Vec<Cart>, Value), Stop> {
        let mut carts = Carts {
            db: self.db,
            owner: self.owner,
            read: Vec::new(),
            holders: None,
            claimed: None,
        };
        carts.at(self.owner).await?;
        let mut told = Vec::new();
        for command in &write.commands {
            let done = match command {
                Command::Add(add) => self.add(&mut carts, add).await?,
                Command::Remove { line } => carts.remove(line).await?,
                Command::CheckOut => carts.check_out(),
                Command::Count { line, quantity } => {
                    let at = carts.holding(line).await?;
                    let event = carts.read[at].state.count(self.owner, line, *quantity);
                    carts.apply(at, line, "quantity-updated", event)
                }
                Command::Choose {
                    line,
                    wanted,
                    availability,
                } => {
                    let at = carts.holding(line).await?;
                    let state = &carts.read[at].state;
                    let event = state.choose(self.owner, line, wanted, availability);
                    carts.apply(at, line, "fulfillment-updated", event)
                }
            };
            if done.as_ref().is_err_and(|refused| refused == NOT_YOURS) {
                return Err(Stop::invalid(NOT_YOURS.into()));
            }
            told.push((command, done));
        }
        let vector = told.into_iter().enumerate();
        let vector =
            vector.map(|(index, (command, done))| outcome(index, command, done, &carts.read));
        let vector = Value::Array(vector.collect());
        Ok((carts.read, vector))
    }

    /// A line of the own cart that is the same counts up. What the Catalog has for the card is looked
    /// up, never taken from the request.
    async fn add(&self, carts: &mut Carts<'_>, add: &Add) -> Result<Outcome, Stop> {
        let items = all(self.db, ITEM, &[Bind::Text(&add.item)]).await?;
        let new = match items.first() {
            None => Err("Catalog item not found.".to_owned()),
            Some(item) => new_line(item, add).map_err(|Misshapen| misshapen())?,
        };
        let new = match new {
            Ok(new) => new,
            Err(refused) => return Ok(Err(refused)),
        };
        let state = &carts.read[OWN].state;
        if let Some(line) = state.lines.iter().find(|line| is_same(line, &new)) {
            let id = line.id.clone();
            let event = state.count(self.owner, &id, line.quantity + new.quantity);
            return Ok(carts.apply(OWN, &id, "merged", event));
        }
        if self.is_guest && state.lines.len() >= MOST_GUEST_LINES {
            return Err(Stop::full());
        }
        let id = new.id.clone();
        let event = state.add(self.owner, new);
        Ok(carts.apply(OWN, &id, "added", event))
    }
}

/// What a stream gains with an attempt that found it at this version.
pub(crate) struct Change<'a> {
    pub stream: &'a str,
    pub version: i64,
    pub events: &'a [NewEvent],
}

/// The own cart is read first.
const OWN: usize = 0;

/// A cart as it was read, and as the commands so far leave it.
pub(crate) struct Cart {
    owner: String,
    pub stream: String,
    pub version: i64,
    pub state: State,
    events: Vec<NewEvent>,
}

/// What a command came to: the line, what is told of it, and the cart whose version it has.
struct Done {
    line: Option<String>,
    status: &'static str,
    cart: Option<usize>,
}

type Outcome = Result<Done, Refused>;

struct Carts<'a> {
    db: &'a Pool,
    owner: &'a str,
    read: Vec<Cart>,
    /// The cart each line is in, as the owner sees them. It only says where to look.
    holders: Option<HashMap<String, String>>,
    /// The carts the table of claims has for the owner.
    claimed: Option<Vec<String>>,
}

impl Carts<'_> {
    async fn at(&mut self, owner: &str) -> Result<usize, Failed> {
        if let Some(at) = self.read.iter().position(|cart| cart.owner == owner) {
            return Ok(at);
        }
        self.read.push(Cart::read(self.db, owner).await?);
        Ok(self.read.len() - 1)
    }

    /// `resolveLineSourceOwnerKey`
    async fn holding(&mut self, line: &str) -> Result<usize, Failed> {
        if self.holders.is_none() {
            self.holders = Some(cart::holders(self.db, self.owner).await?);
        }
        let holders = self.holders.as_ref();
        let holder = holders.and_then(|holders| holders.get(line)).cloned();
        self.at(holder.as_deref().unwrap_or(self.owner)).await
    }

    fn apply(
        &mut self,
        at: usize,
        line: &str,
        status: &'static str,
        event: Result<NewEvent, Refused>,
    ) -> Outcome {
        self.read[at].take(event?);
        Ok(Done {
            line: Some(line.to_owned()),
            status,
            cart: Some(at),
        })
    }

    /// Out of every cart of the owner. One that is in none is removed already.
    async fn remove(&mut self, line: &str) -> Result<Outcome, Failed> {
        if self.claimed.is_none() {
            self.claimed = Some(cart::claimed(self.db, self.owner).await?);
        }
        let claimed = self.claimed.clone().unwrap_or_default();
        let mut first = None;
        for owner in std::iter::once(self.owner.to_owned()).chain(claimed) {
            let at = self.at(&owner).await?;
            match self.read[at].state.remove(self.owner, line) {
                Ok(event) => {
                    self.read[at].take(event);
                    first = first.or(Some(at));
                }
                Err(refused) if refused == NO_LINE => {}
                Err(refused) => return Ok(Err(refused)),
            }
        }
        Ok(Ok(Done {
            line: Some(line.to_owned()),
            status: "removed",
            cart: first,
        }))
    }

    /// The own cart, with all that is in it.
    fn check_out(&mut self) -> Outcome {
        let event = self.read[OWN].state.check_out(&now())?;
        self.read[OWN].take(event);
        Ok(Done {
            line: None,
            status: "checked-out",
            cart: Some(OWN),
        })
    }
}

impl Cart {
    /// What a cart is after all its events.
    pub async fn read(db: &Pool, owner: &str) -> Result<Self, Failed> {
        let stream = format!("{STREAM}{owner}");
        let history = {
            let mut db = db.session().await?;
            read_stream(&mut db, &stream, usize::MAX).await?
        };
        let state = State::of(&history);
        Ok(Self {
            owner: owner.to_owned(),
            stream,
            version: history.last().map_or(0, |event| event.version),
            state: state.ok_or_else(|| Failed("a cart's history cannot be read".into()))?,
            events: Vec::new(),
        })
    }

    fn change(&self) -> Change<'_> {
        Change {
            stream: &self.stream,
            version: self.version,
            events: &self.events,
        }
    }

    fn take(&mut self, event: NewEvent) {
        let data = event.payload.as_object();
        data.and_then(|data| self.state.take(event.kind, data))
            .expect("an event this just made");
        self.events.push(event);
    }
}

/// A product of the Catalog with the options somebody chose, and the words it has for it.
pub(crate) struct Product {
    pub id: String,
    pub title: String,
    pub subtitle: Option<String>,
    pub options: Vec<(String, String)>,
    pub summary: Option<String>,
}

impl Product {
    /// `named` is what a request calls it. The refusals are of an item that is not active, and of
    /// another name than the options give.
    pub fn of(
        item: &Row,
        id: &str,
        named: &str,
        options: &[(String, String)],
        [inactive, another]: [&str; 2],
    ) -> Result<Result<Self, Refused>, Misshapen> {
        let refused = |why: &str| Ok(Err(why.to_owned()));
        if said(item, "status").as_deref() != Some("active") {
            return refused(inactive);
        }
        let schema = item.get("product_schema");
        let schema = schema.filter(|schema| schema.is_object() || schema.is_array());
        let mut chosen: Vec<Value> = Vec::new();
        for (dimension, option) in options {
            let dimension = required(dimension, "Selected options must include a dimension.");
            let option = required(option, "Selected options must include an option.");
            match (dimension, option) {
                (Ok(dimension), Ok(option)) => {
                    chosen.push(json!({ "dimensionId": dimension, "optionId": option }));
                }
                (Err(refused), _) | (_, Err(refused)) => return Ok(Err(refused)),
            }
        }
        let mut dimensions = HashSet::new();
        if !chosen
            .iter()
            .all(|one| dimensions.insert(one["dimensionId"].as_str()))
        {
            return refused("Selected options may include each dimension at most once.");
        }
        let product = match product(id, schema, &chosen)? {
            Ok(product) => product,
            Err(refused) => return Ok(Err(refused)),
        };
        if js::trim(named) != product.id {
            return refused(another);
        }
        let summary = summary(schema, &product.selection)?;
        let options = product.selection.iter().map(|chosen| {
            let text = |name: &str| chosen[name].as_str().map(str::to_owned).ok_or(Misshapen);
            Ok((text("dimensionId")?, text("optionId")?))
        });
        Ok(Ok(Self {
            id: product.id,
            title: said(item, "title").ok_or(Misshapen)?,
            subtitle: said(item, "subtitle"),
            options: options.collect::<Result<_, _>>()?,
            summary,
        }))
    }
}

fn said(item: &Row, column: &str) -> Option<String> {
    item.get(column).and_then(Value::as_str).map(str::to_owned)
}

/// The product of a request, with the words and the picture the Catalog has for it.
fn new_line(item: &Row, add: &Add) -> Result<Result<NewLine, Refused>, Misshapen> {
    let refusals = [INACTIVE, ANOTHER_PRODUCT];
    let product = Product::of(item, &add.item, &add.product, &add.options, refusals)?;
    let product = match product {
        Ok(product) => product,
        Err(refused) => return Ok(Err(refused)),
    };
    Ok(Ok(NewLine {
        id: create_id("cli"),
        item: add.item.clone(),
        product: product.id,
        language: said(item, "language_code"),
        title: product.title,
        subtitle: product.subtitle,
        picture: [
            "image_url",
            "image_srcset",
            "image_loading_url",
            "image_loading_alt",
            "image_loading_srcset",
        ]
        .map(|column| said(item, column)),
        options: product.options,
        summary: product.summary,
        quantity: add.quantity,
        wanted: add.wanted.clone(),
    }))
}

/// `summarizeCheckoutProductSelection`
fn summary(schema: Option<&Value>, chosen: &[Value]) -> Result<Option<String>, Misshapen> {
    let named = |list: &Value, field: &str, id: &Value| {
        let list = list.as_array().ok_or(Misshapen)?;
        Ok::<_, Misshapen>(list.iter().find(|entry| entry[field] == *id).cloned())
    };
    let mut labels = Vec::new();
    for chosen in chosen {
        let Some(schema) = schema else { continue };
        let Some(dimension) = named(&schema["dimensions"], "dimensionId", &chosen["dimensionId"])?
        else {
            continue;
        };
        let options = &dimension["allowedOptions"];
        if let Some(option) = named(options, "optionId", &chosen["optionId"])? {
            let label = js::trim(option["label"].as_str().ok_or(Misshapen)?);
            labels.extend((!label.is_empty()).then(|| label.to_owned()));
        }
    }
    Ok((!labels.is_empty()).then(|| labels.join(" / ")))
}

fn is_same(line: &Line, new: &NewLine) -> bool {
    let listing = new.wanted.listing.as_deref();
    line.item == new.item
        && line.product == new.product
        && line.is_locked == (new.wanted.is_locked || listing.is_some())
        && line.listing.as_deref() == listing
        && line.preference == new.wanted.preference
}

/// Stored product data has not the shape a line needs, which its buyer is told nothing of.
pub(crate) fn misshapen() -> Failed {
    Failed("an item's options could not be read".into())
}

/// `CheckoutCartLineOutcome`
fn outcome(index: usize, command: &Command, done: Outcome, carts: &[Cart]) -> Value {
    let version = |at: usize| carts[at].version + carts[at].events.len() as i64;
    let (outcome, line, status, message, version) = match &done {
        Ok(done) => (
            "succeeded",
            done.line.as_deref(),
            Some(done.status),
            None,
            done.cart.map_or(0, version),
        ),
        Err(refused) => {
            let is_gone = [NO_LINE, LINE_TAKEN].contains(&refused.as_str());
            let outcome = if is_gone { "conflict" } else { "error" };
            (outcome, command.line(), None, Some(short(refused)), 0)
        }
    };
    json!({
        "index": index,
        "command": command.name(),
        "outcome": outcome,
        "lineId": line,
        "status": status,
        "message": message,
        "version": version,
    })
}

/// `message.slice(0, 512)`
pub(crate) fn short(message: &str) -> &str {
    let mut length = 0;
    let end = message.char_indices().find(|(_, char)| {
        length += char.len_utf16();
        length > LONGEST
    });
    end.map_or(message, |(end, _)| &message[..end])
}

/// `computeCheckoutCommandAttemptRequestHash`
pub(crate) fn hash(body: &Value) -> String {
    let mut text = String::new();
    canonical(body, Some("attemptId"), &mut text);
    crate::attempts::digest(&["checkout-command-attempt-request/v1", &text])
}

/// `canonicalJson`: the keys in the order of their UTF-16 units, without the one that is left out.
pub(crate) fn canonical(value: &Value, without: Option<&str>, out: &mut String) {
    match value {
        Value::Array(items) => {
            out.push('[');
            for (at, item) in items.iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                canonical(item, None, out);
            }
            out.push(']');
        }
        Value::Object(fields) => {
            let fields = fields.iter();
            let mut fields: Vec<_> = fields
                .filter(|(key, _)| Some(key.as_str()) != without)
                .collect();
            fields.sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
            out.push('{');
            for (at, (key, item)) in fields.into_iter().enumerate() {
                if at > 0 {
                    out.push(',');
                }
                out.push_str(&js::stringify(&Value::from(key.as_str())));
                out.push(':');
                canonical(item, None, out);
            }
            out.push('}');
        }
        // `JSON.stringify(-0)`
        Value::Number(number) if number.as_f64() == Some(0.0) => out.push('0'),
        scalar => out.push_str(&js::stringify(scalar)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::cart_state::Wanted;

    #[test]
    fn a_request_is_hashed_as_the_typescript_hashes_it() {
        let told = |body: &str| {
            let mut out = String::new();
            canonical(
                &serde_json::from_str(body).unwrap(),
                Some("attemptId"),
                &mut out,
            );
            out
        };
        assert_eq!(
            told(
                r#"{"b":[1.0,-0,1e21,0.1,"\u2028é\u0001"],"attemptId":"x","a":{"attemptId":1,"\uD83D\uDE00":null,"\uFFFD":true}}"#
            ),
            "{\"a\":{\"attemptId\":1,\"\u{1F600}\":null,\"\u{FFFD}\":true},\"b\":[1,0,1e+21,0.1,\"\u{2028}é\\u0001\"]}"
        );
        assert_eq!(told("{}"), "{}");
        // Node: createHash("sha256").update("checkout-command-attempt-request/v1\n{}").digest("hex")
        assert_eq!(hash(&json!({ "attemptId": "x" })), EMPTY);
    }

    const EMPTY: &str = "80b632f508327a345fa9aa57ed6fe9757f3fa5c99399fe19a6cfc3b3f565d82c";

    fn item() -> Row {
        let item = json!({
            "language_code": "en", "title": "Weedle", "subtitle": null, "status": "active",
            "image_url": "https://pictures.test/1.webp",
            "product_schema": {
                "canonicalDimensionOrder": [{ "dimensionId": "condition" }],
                "dimensions": [{ "dimensionId": "condition", "dimensionName": "Condition", "required": true,
                    "allowedOptions": [{ "optionId": "nm", "label": " Near Mint " }, { "optionId": "lp", "label": "" }] }],
            },
        });
        item.as_object().unwrap().clone()
    }

    fn wants(option: &str) -> Add {
        Add {
            item: "cat_1".into(),
            product: format!(" cat_1::condition:{option}"),
            options: vec![(" condition".into(), option.into())],
            quantity: 1.0,
            wanted: Wanted::default(),
        }
    }

    #[test]
    fn a_line_has_the_words_of_the_catalog_or_is_refused() {
        let line = new_line(&item(), &wants("nm")).unwrap().unwrap();
        assert!(line.id.starts_with("cli_"));
        assert_eq!(line.product, "cat_1::condition:nm");
        assert_eq!(line.summary.as_deref(), Some("Near Mint"));
        assert_eq!(line.options, [("condition".to_owned(), "nm".to_owned())]);
        assert!(line.picture[0].is_some() && line.picture[1].is_none());
        let unnamed = new_line(&item(), &wants("lp")).unwrap().unwrap();
        assert_eq!(unnamed.summary, None);

        let refused = |item: &Row, add: &Add| new_line(item, add).unwrap().unwrap_err();
        let another = Add {
            product: "cat_1::condition:lp".into(),
            ..wants("nm")
        };
        assert_eq!(
            refused(&item(), &another),
            "Cart line product id does not match the selected options."
        );
        for (options, why) in [
            (vec![], "Selected options must include Condition."),
            (
                vec![(" ".to_owned(), "nm".to_owned())],
                "Selected options must include a dimension.",
            ),
            (
                vec![("condition".to_owned(), String::new())],
                "Selected options must include an option.",
            ),
        ] {
            let add = Add {
                options,
                ..wants("nm")
            };
            assert_eq!(refused(&item(), &add), why);
        }
        let mut draft = item();
        draft.insert("status".into(), "draft".into());
        assert_eq!(
            refused(&draft, &wants("nm")),
            "Cart lines may only reference active catalog items."
        );
        let mut odd = item();
        odd["product_schema"]["dimensions"][0]["allowedOptions"][0]["label"] = 1.into();
        assert!(new_line(&odd, &wants("nm")).is_err());
    }

    #[test]
    fn a_line_is_the_same_only_with_the_same_wishes() {
        let mut new = new_line(&item(), &wants("nm")).unwrap().unwrap();
        let line = Line {
            id: "cli_1".into(),
            item: "cat_1".into(),
            product: new.product.clone(),
            quantity: 1.0,
            ..Line::default()
        };
        assert!(is_same(&line, &new));
        new.wanted.preference = Some("acc_2".into());
        assert!(!is_same(&line, &new));
        new.wanted = Wanted {
            is_locked: true,
            ..Wanted::default()
        };
        assert!(!is_same(&line, &new));
    }

    #[test]
    fn a_message_is_cut_where_the_typescript_cuts_it() {
        assert_eq!(short("a"), "a");
        assert_eq!(short(&"a".repeat(513)).len(), 512);
        assert_eq!(short(&"é".repeat(600)).chars().count(), 512);
        assert_eq!(short(&"\u{1F600}".repeat(300)).chars().count(), 256);
    }
}
