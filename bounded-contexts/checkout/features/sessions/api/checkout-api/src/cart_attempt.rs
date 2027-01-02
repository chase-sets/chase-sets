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
    Append, Context, Expected, NewEvent, Pool, StoreError, append_all, create_id, read_stream,
};
use chase_sets_projection_runner::js;
use serde_json::{Map, Value, json};
use std::{
    collections::{HashMap, HashSet},
    mem,
};

/// `CHECKOUT_CART_ATTEMPT_MAX_REDECISIONS`
pub(crate) const DECIDED_AGAIN: usize = 2;
const NO_ATTEMPT: &str = "A caller-created cart attempt is required.";
const INACTIVE: &str = "Cart lines may only reference active catalog items.";
const ANOTHER_PRODUCT: &str = "Cart line product id does not match the selected options.";
/// The longest message a result keeps.
const LONGEST: usize = 512;
/// The most lines of carts that are kept from one attempt to the next. More are read anew for each. Those kept are in
/// no count of what a request holds, and by an estimate this many take 1 MB.
const MOST_KEPT: usize = 1_000;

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

    async fn attempt(&self, way: Way, body: &Value, line: &str) -> Result<Value, Stop> {
        let write = way.write(body, line)?;
        let id = body.get("attemptId").and_then(Value::as_str);
        let id = id.unwrap_or_default();
        Ok(self.execute(&write, id, &hash(body)).await?.result)
    }

    /// `executeCartAttempt`: `hash` is that of all that was asked.
    pub(crate) async fn execute(
        &self,
        write: &Write,
        id: &str,
        hash: &str,
    ) -> Result<Settled, Stop> {
        self.execute_on(write, id, hash, &mut Known::default())
            .await
    }

    /// One of several attempts in a row. `known` has the carts as the attempt before left them, and then as this
    /// one does. One that has changed since is found when the result is stored, and all are read anew.
    pub(crate) async fn execute_on(
        &self,
        write: &Write,
        id: &str,
        hash: &str,
        known: &mut Known,
    ) -> Result<Settled, Stop> {
        let mut carts = mem::take(&mut known.0);
        if !(is_attempt(id) && is_target(&write.target)) {
            let code = "checkout_attempt_required";
            return Err(Stop::Refused(code, NO_ATTEMPT.into()));
        }
        if !(1..=MOST_COMMANDS).contains(&write.commands.len()) {
            return Err(Stop::Refused("cart_attempt_too_large", TOO_MANY.into()));
        }
        let asked = Asked::named(self.owner, write.kind, &write.target, hash, id);
        if let Some(told) = self.replayed(&asked).await? {
            return Ok(told);
        }
        // What was read before this began is no try of its own.
        let tries = DECIDED_AGAIN + 1 + usize::from(!carts.is_empty());
        for _ in 0..tries {
            let mut result = asked.answer("committed");
            let (read, vector) = self.decide(write, mem::take(&mut carts)).await?;
            result["vector"] = vector;
            let changes: Vec<Change<'_>> = read.iter().map(Cart::change).collect();
            if let Some(told) = self.stored(&asked, &changes, result).await? {
                if !told.is_replayed {
                    *known = Known::of(read);
                }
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
    ) -> Result<Option<Settled>, Failed> {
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
                Ok(Some(Settled {
                    result,
                    is_replayed: false,
                }))
            }
            Err(StoreError::Conflict) => self.replayed(asked).await,
            Err(error) => Err(error.into()),
        }
    }

    /// What was told of the attempt before, if anything was.
    async fn replayed(&self, asked: &Asked<'_>) -> Result<Option<Settled>, Failed> {
        let known = asked.known(self.db).await?;
        Ok(known.map(|result| Settled {
            result,
            is_replayed: true,
        }))
    }

    /// `decideWholeLines`: decided once more for as long as a line has one of its changes and not the other.
    async fn decide(
        &self,
        write: &Write,
        mut known: Vec<Cart>,
    ) -> Result<(Vec<Cart>, Value), Stop> {
        let mut refused = HashMap::new();
        loop {
            let known = mem::take(&mut known);
            let (carts, told) = self.decide_once(write, known, &refused).await?;
            if let Some(more) = torn(&write.commands, &told) {
                refused = more;
                continue;
            }
            let vector = write.commands.iter().zip(told).enumerate();
            let vector =
                vector.map(|(index, (command, done))| outcome(index, command, done, &carts));
            let vector = Value::Array(vector.collect());
            return Ok((carts, vector));
        }
    }

    /// `decideBatch`: each command on what the ones before it made of the carts. One that is refused
    /// changes nothing, and the others go on. Those in `refused` are not tried. What is `known` is not read.
    async fn decide_once(
        &self,
        write: &Write,
        known: Vec<Cart>,
        refused: &HashMap<usize, Refused>,
    ) -> Result<(Vec<Cart>, Vec<Outcome>), Stop> {
        let mut carts = Carts {
            db: self.db,
            owner: self.owner,
            read: known,
            own: 0,
            holders: None,
            claimed: None,
        };
        // A line only moves from the other carts into the own one, so they are read first. The own one can have
        // no events yet, and then nothing guards what was read of it: a line that moves after this read
        // conflicts on the cart it was in.
        for command in &write.commands {
            if let Command::TakeOut { carts: others, .. } = command {
                let all = [carts.claimed().await?, others.as_slice()].concat();
                for other in all.iter().filter(|other| *other != self.owner) {
                    carts.at(other).await?;
                }
            }
        }
        carts.own = carts.at(self.owner).await?;
        let mut told = Vec::new();
        for (index, command) in write.commands.iter().enumerate() {
            if let Some(why) = refused.get(&index) {
                told.push(Err(why.clone()));
                continue;
            }
            let done = match command {
                Command::Add(add) => self.add(&mut carts, add).await?,
                Command::Remove { line } => carts.remove(line, None, &[]).await?,
                Command::TakeOut {
                    line,
                    copies,
                    carts: others,
                } => carts.remove(line, Some(*copies), others).await?,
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
            told.push(done);
        }
        Ok((carts.read, told))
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
        let own = carts.own;
        let state = &carts.read[own].state;
        if let Some(line) = state.lines.iter().find(|line| is_same(line, &new)) {
            let id = line.id.clone();
            let event = state.count(self.owner, &id, line.quantity + new.quantity);
            return Ok(carts.apply(own, &id, "merged", event));
        }
        if self.is_guest && state.lines.len() >= MOST_GUEST_LINES {
            return Err(Stop::full());
        }
        let id = new.id.clone();
        let event = state.add(self.owner, new);
        Ok(carts.apply(own, &id, "added", event))
    }
}

/// The quantity and the choice of a line are one change. Where one part of it was refused and another was not,
/// this is every such command to refuse: each for its own reason, or for the first one of its line.
fn torn(commands: &[Command], told: &[Outcome]) -> Option<HashMap<usize, Refused>> {
    let changes = commands.iter().zip(told).enumerate();
    let changes = changes.filter_map(|(index, (command, done))| match command {
        Command::Count { line, .. } | Command::Choose { line, .. } => {
            Some((index, line.as_str(), done.as_ref().err()))
        }
        Command::Add(_) | Command::Remove { .. } | Command::TakeOut { .. } => None,
    });
    let changes: Vec<_> = changes.collect();
    let mut first = HashMap::new();
    for (_, line, why) in &changes {
        if let Some(why) = why {
            first.entry(*line).or_insert(*why);
        }
    }
    let is_torn = |(_, line, why): &(usize, &str, Option<&Refused>)| {
        why.is_none() && first.contains_key(line)
    };
    changes.iter().any(is_torn).then(|| {
        let refused = changes.iter().filter_map(|(index, line, why)| {
            let why = why.or_else(|| first.get(line).copied())?;
            Some((*index, why.clone()))
        });
        refused.collect()
    })
}

/// What a stream gains with an attempt that found it at this version.
pub(crate) struct Change<'a> {
    pub stream: &'a str,
    pub version: i64,
    pub events: &'a [NewEvent],
}

/// What came of an attempt, and whether an earlier request had it stored: `CheckoutCartAttemptOutcome`.
pub(crate) struct Settled {
    pub result: Value,
    pub is_replayed: bool,
}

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

/// The carts one attempt leaves to the next of the same buyer, as far as taking lines out needs them: who has them
/// and how many copies of what. Storing a change proves each to be still what it was.
#[derive(Default)]
pub(crate) struct Known(Vec<Cart>);

impl Known {
    /// Once what the carts gained is stored. Nothing would notice a change of one that has no events, so that one
    /// is read again.
    fn of(mut carts: Vec<Cart>) -> Self {
        for cart in &mut carts {
            cart.version += cart.events.len() as i64;
            cart.events = Vec::new();
            for line in &mut cart.state.lines {
                line.said = Map::new();
            }
        }
        carts.retain(|cart| cart.version > 0);
        let lines: usize = carts.iter().map(|cart| cart.state.lines.len()).sum();
        if lines > MOST_KEPT {
            carts.clear();
        }
        Self(carts)
    }
}

struct Carts<'a> {
    db: &'a Pool,
    owner: &'a str,
    read: Vec<Cart>,
    /// The owner's own among them.
    own: usize,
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

    /// The carts the owner may have claimed.
    async fn claimed(&mut self) -> Result<&[String], Failed> {
        if self.claimed.is_none() {
            self.claimed = Some(cart::claimed(self.db, self.owner).await?);
        }
        Ok(self.claimed.as_deref().unwrap_or_default())
    }

    /// Out of every cart of the owner, and out of these others: as many copies, or the whole line where none are
    /// named or it has no more. One that is in no cart is removed already.
    async fn remove(
        &mut self,
        line: &str,
        copies: Option<f64>,
        others: &[String],
    ) -> Result<Outcome, Failed> {
        let mut carts = vec![self.owner.to_owned()];
        for cart in self.claimed().await?.iter().chain(others) {
            if !carts.contains(cart) {
                carts.push(cart.clone());
            }
        }
        let mut changes = Vec::new();
        for cart in &carts {
            let at = self.at(cart).await?;
            let is_other = others.contains(cart);
            match self.read[at].without(self.owner, line, copies, is_other) {
                Ok(event) => changes.push((at, event)),
                Err(refused) if refused == NO_LINE => {}
                Err(refused) => return Ok(Err(refused)),
            }
        }
        let first = changes.first().map(|(at, _)| *at);
        for (at, event) in changes {
            self.read[at].take(event);
        }
        Ok(Ok(Done {
            line: Some(line.to_owned()),
            status: "removed",
            cart: first,
        }))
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

    /// Takes copies of a line out. One of the other carts that nobody has claimed is still its own owner's.
    fn without(
        &self,
        owner: &str,
        line: &str,
        copies: Option<f64>,
        is_other: bool,
    ) -> Result<NewEvent, Refused> {
        let is_claimed = self.state.claimed_by.as_deref() == Some(owner);
        let acting = match is_other && !is_claimed {
            true => &self.owner,
            false => owner,
        };
        let held = self.state.lines.iter().find(|held| held.id == line);
        let kept = held
            .zip(copies)
            .map(|(held, copies)| held.quantity - copies);
        match kept.filter(|kept| *kept > 0.0) {
            Some(kept) => self.state.count(acting, line, kept),
            None => self.state.remove(acting, line),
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
    fn a_line_is_changed_as_a_whole_or_not_at_all() {
        let count = |line: &str| Command::Count {
            line: line.into(),
            quantity: 2.0,
        };
        let choose = |line: &str| Command::Choose {
            line: line.into(),
            wanted: Wanted::default(),
            availability: "available",
        };
        let remove = |line: &str| Command::Remove { line: line.into() };
        let torn = |of: Vec<(Command, Option<&str>)>| {
            let (commands, told): (Vec<_>, Vec<_>) = of
                .into_iter()
                .map(|(command, why)| {
                    let done = Done {
                        line: None,
                        status: "",
                        cart: None,
                    };
                    (command, why.map_or(Ok(done), |why| Err(why.to_owned())))
                })
                .unzip();
            let mut refused: Vec<_> = super::torn(&commands, &told)?.into_iter().collect();
            refused.sort();
            Some(refused)
        };
        let why = |all: &[(usize, &str)]| {
            Some(
                all.iter()
                    .map(|(at, why)| (*at, (*why).to_owned()))
                    .collect::<Vec<_>>(),
            )
        };
        // Nothing refused, a line refused as a whole, and what is no change of a line.
        assert_eq!(torn(vec![(count("1"), None), (choose("1"), None)]), None);
        assert_eq!(
            torn(vec![(count("1"), Some("a")), (choose("1"), Some("b"))]),
            None
        );
        assert_eq!(
            torn(vec![(count("1"), Some("a")), (choose("2"), None)]),
            None
        );
        assert_eq!(
            torn(vec![(count("1"), Some("a")), (remove("1"), None)]),
            None
        );
        assert_eq!(
            torn(vec![(count("1"), None), (remove("1"), Some("a"))]),
            None
        );
        // The others of the line for its first reason, each refused one for its own, whichever came first.
        let mixed = vec![
            (choose("1"), None),
            (count("2"), Some("of 2")),
            (count("1"), Some("a")),
            (count("3"), None),
            (choose("1"), Some("b")),
            (count("1"), None),
        ];
        let all = [(0, "a"), (1, "of 2"), (2, "a"), (4, "b"), (5, "a")];
        assert_eq!(torn(mixed), why(&all));
    }

    #[test]
    fn the_next_attempt_finds_the_carts_as_this_one_left_them() {
        let add = |id: &str| {
            let kind = "checkout.cart.line-added";
            let mut state = State::default();
            let data = json!({ "buyerAccountId": "acc_1", "lineId": id, "quantity": 3, "itemTitle": "Weedle" });
            state.take(kind, data.as_object().unwrap()).unwrap();
            state.lines.remove(0)
        };
        let cart = |version: i64, lines: usize| Cart {
            owner: "acc_1".into(),
            stream: "checkout.cart-acc_1".into(),
            version,
            state: State {
                filled_by: Some("acc_1".into()),
                claimed_by: None,
                lines: (0..lines).map(|n| add(&format!("cli_{n}"))).collect(),
            },
            events: Vec::new(),
        };
        let mut read = cart(7, 2);
        for copies in [1.0, 2.0] {
            let out = read.without("acc_1", "cli_0", Some(copies), false);
            read.take(out.unwrap());
        }
        let Known(kept) = Known::of(vec![cart(0, 0), read]);
        let [kept] = kept.try_into().ok().unwrap();
        assert_eq!((kept.version, kept.events.len()), (9, 0));
        let held: Vec<_> = kept
            .state
            .lines
            .iter()
            .map(|line| (&*line.id, line.quantity))
            .collect();
        assert_eq!(held, [("cli_1", 3.0)]);
        assert!(kept.state.lines[0].said.is_empty());
        let gone = kept.without("acc_1", "cli_0", None, false);
        assert_eq!(gone.err().as_deref(), Some(NO_LINE));
        assert!(kept.without("acc_2", "cli_1", None, false).is_err());

        let all = |lines| Known::of(vec![cart(1, lines), cart(1, 1)]).0.len();
        assert_eq!((all(MOST_KEPT - 1), all(MOST_KEPT)), (2, 0));
    }

    #[test]
    fn a_message_is_cut_where_the_typescript_cuts_it() {
        assert_eq!(short("a"), "a");
        assert_eq!(short(&"a".repeat(513)).len(), 512);
        assert_eq!(short(&"é".repeat(600)).chars().count(), 512);
        assert_eq!(short(&"\u{1F600}".repeat(300)).chars().count(), 256);
    }
}
