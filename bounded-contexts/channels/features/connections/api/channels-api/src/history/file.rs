//! What a file of orders says: `parseHistoryFile` of `tcgplayer-orders/domain/history-file.ts`.

use chase_sets_channels_connection_runner::is_instant;
use chase_sets_projection_runner::{js, time};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    mem::take,
};

/// What the route takes of a request.
pub const MOST_BYTES: usize = 262_144;
/// The most lines a file has below its heading.
const LINES: usize = 500;
const ORDERS: usize = 100;
/// `tcgplayerOrderLimits.lines`
const ORDER_LINES: usize = 500;
const MOST_CENTS: i64 = 999_999_999_999;
const MOST_ITEMS: i64 = 1_000_000;

/// Every file has these, and one of the two amounts.
pub const REQUIRED: [&str; 5] = ["Order Number", "Order Time", "Status", "SKU ID", "Quantity"];
pub const GROSS: &str = "Gross Item Proceeds USD";
pub const UNIT: &str = "Unit Price USD";
pub const OPTIONAL: [&str; 11] = [
    "Currency",
    "Summary Order Time",
    "Order Channel",
    "Order Fulfillment",
    "Product ID",
    "Product Name",
    "Refund Status",
    "Refund Type",
    "Refund Created At",
    "Refund Amount USD",
    "Refund Origin",
];
const REFUND: &str = "Refund Amount USD";

/// What is wrong with a file, and where. A row counts the heading as 1.
#[derive(Debug, PartialEq)]
pub struct Problem {
    pub reason: &'static str,
    pub row: Option<usize>,
    pub column: Option<String>,
}

impl Problem {
    fn file(reason: &'static str) -> Self {
        Self {
            reason,
            row: None,
            column: None,
        }
    }

    /// No more of a column's name than an answer has room for.
    fn column(reason: &'static str, name: &str) -> Self {
        let mut units = 0;
        let fits = name.chars().take_while(|character| {
            units += character.len_utf16();
            units <= 80
        });
        Self {
            column: Some(fits.collect()),
            ..Self::file(reason)
        }
    }

    fn row(reason: &'static str, row: usize) -> Self {
        Self {
            row: Some(row),
            ..Self::file(reason)
        }
    }

    fn at(reason: &'static str, row: usize, name: &str) -> Self {
        Self {
            row: Some(row),
            ..Self::column(reason, name)
        }
    }
}

/// `HistoricalOrder`, with the row it is first told in.
#[derive(Debug)]
pub struct Order {
    pub number: String,
    pub sold_at: String,
    status: &'static str,
    lines: Vec<Value>,
    refund: Option<i64>,
    row: usize,
}

impl Order {
    /// The order as it is stored, its members in the order the TypeScript writes them.
    pub fn told(&self) -> Value {
        json!({
            "orderNumber": self.number,
            "soldAt": self.sold_at,
            "status": self.status,
            "lines": self.lines,
            "gross": null,
            "fees": null,
            "shipping": null,
            "refund": self.refund,
        })
    }
}

/// `tokenizeLogicalRecords`
fn records(text: &str) -> Result<Vec<Vec<String>>, Problem> {
    let unreadable = || Problem::file("unreadable");
    let (mut records, mut record, mut field) = (vec![], vec![], String::new());
    let (mut is_quoted, mut is_closed) = (false, false);
    let mut characters = text.chars().peekable();
    loop {
        let next = characters.next();
        if is_quoted {
            match next.ok_or_else(unreadable)? {
                '"' if characters.next_if_eq(&'"').is_some() => field.push('"'),
                '"' => (is_quoted, is_closed) = (false, true),
                character => field.push(character),
            }
            continue;
        }
        match next {
            Some(',') => {
                record.push(take(&mut field));
                is_closed = false;
                continue;
            }
            Some('\r') => {
                characters.next_if_eq(&'\n');
            }
            Some('\n') => {}
            None if field.is_empty() && record.is_empty() && !is_closed => return Ok(records),
            None => {}
            Some(_) if is_closed => return Err(unreadable()),
            Some('"') if field.is_empty() => {
                is_quoted = true;
                continue;
            }
            Some('"') => return Err(unreadable()),
            Some(character) => {
                field.push(character);
                continue;
            }
        }
        record.push(take(&mut field));
        records.push(take(&mut record));
        is_closed = false;
        if records.len() - 1 > LINES {
            return Err(Problem::file("too-many-lines"));
        }
    }
}

fn is_digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|byte| byte.is_ascii_digit())
}

/// `ORDER_NUMBER`
fn is_order_number(text: &str) -> bool {
    text.len() <= 128
        && text.starts_with(|first: char| first.is_ascii_alphanumeric())
        && text
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || b"._:-".contains(&byte))
}

/// `NUMERIC_ID`
fn is_item_id(text: &str) -> bool {
    text.len() <= 20 && is_digits(text) && !text.starts_with('0')
}

/// `instant`: with its zone, on a day the calendar has.
fn is_sold_at(text: &str) -> bool {
    let number = |from: usize, to: usize| text[from..to].parse::<i64>().unwrap_or(0);
    is_instant(text)
        && number(0, 4) > 0
        && number(8, 10) <= time::days_in_month(number(0, 4), number(5, 7))
}

/// `state`
fn status(text: &str) -> Option<&'static str> {
    Some(match text.to_lowercase().as_str() {
        "cancelled" | "canceled" => "cancelled",
        "shipped" | "shipped - in transit" => "shipped",
        "delivered" | "shipped - delivered" => "delivered",
        "completed" | "completed - paid" => "completed",
        "ready to ship" => "ready",
        "processing" => "processing",
        _ => return None,
    })
}

/// `cents`
fn cents(text: &str) -> Option<i64> {
    let (whole, part) = match text.split_once('.') {
        Some((whole, part)) => (whole, Some(part)),
        None => (text, None),
    };
    let is_whole = is_digits(whole) && whole.len() <= 10;
    let is_part = part.is_none_or(|part| is_digits(part) && part.len() <= 2);
    if !is_whole || !is_part {
        return None;
    }
    format!("{whole}{:0<2}", part.unwrap_or_default())
        .parse()
        .ok()
}

fn quantity(text: &str) -> Option<i64> {
    let number = is_digits(text).then(|| text.trim_start_matches('0'))?;
    let number = number.parse().ok()?;
    (1..=MOST_ITEMS).contains(&number).then_some(number)
}

/// `Number.toFixed(2)` of cents.
fn amount(cents: i64) -> String {
    format!("{}.{:02}", cents / 100, cents % 100)
}

/// The columns a file may have, or which one is wrong.
fn check(headings: &[&str]) -> Result<(), Problem> {
    let priced = if headings.contains(&UNIT) {
        UNIT
    } else {
        GROSS
    };
    let columns = [&REQUIRED[..], &[priced]].concat();
    if let Some(name) = columns.iter().find(|name| !headings.contains(name)) {
        return Err(Problem::column("missing-column", name));
    }
    let mut seen = HashSet::new();
    if let Some(name) = headings.iter().find(|name| !seen.insert(**name)) {
        return Err(Problem::column("repeated-column", name));
    }
    let is_unknown = |name: &&&str| !columns.contains(name) && !OPTIONAL.contains(name);
    match headings.iter().find(is_unknown) {
        Some(name) => Err(Problem::column("unknown-column", name)),
        None => Ok(()),
    }
}

/// `parseHistoryFile`: the whole orders a file tells, by their numbers.
pub fn parse(bytes: &[u8]) -> Result<Vec<Order>, Problem> {
    let text = String::from_utf8_lossy(bytes);
    // Reading a request's text drops one byte order mark, and reading the file another.
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    let records = records(text.strip_prefix('\u{feff}').unwrap_or(text))?;
    let [headings, rows @ ..] = &records[..] else {
        return Err(Problem::file("empty"));
    };
    if rows.is_empty() {
        return Err(Problem::file("empty"));
    }
    let headings: Vec<&str> = headings.iter().map(|name| js::trim(name)).collect();
    check(&headings)?;
    let priced = if headings.contains(&UNIT) {
        UNIT
    } else {
        GROSS
    };

    let mut orders: Vec<Order> = vec![];
    let mut places = HashMap::new();
    let mut refunds = HashSet::new();
    for (index, record) in rows.iter().enumerate() {
        let row = index + 2;
        if record.len() != headings.len() {
            return Err(Problem::row("row-length", row));
        }
        let get = |name: &str| {
            let at = headings.iter().position(|heading| *heading == name);
            at.map_or("", |at| js::trim(&record[at]))
        };
        let number = get("Order Number");
        let sold_at = get("Order Time").replacen(' ', "T", 1);
        let status = status(get("Status")).ok_or_else(|| Problem::row("status", row))?;
        if !is_order_number(number) {
            return Err(Problem::row("order-number", row));
        }
        if !is_sold_at(&sold_at) {
            return Err(Problem::row("order-time", row));
        }
        let quantity = quantity(get("Quantity")).ok_or_else(|| Problem::row("quantity", row))?;
        if !matches!(get("Currency"), "" | "USD") {
            return Err(Problem::row("currency", row));
        }
        for name in ["SKU ID", "Product ID"] {
            if !get(name).is_empty() && !is_item_id(get(name)) {
                return Err(Problem::at("item-id", row, name));
            }
        }
        let total = cents(get(priced)).ok_or_else(|| Problem::at("amount", row, priced))?;
        let place = *places.entry(number.to_owned()).or_insert_with(|| {
            orders.push(Order {
                number: number.to_owned(),
                sold_at: sold_at.clone(),
                status,
                lines: vec![],
                refund: None,
                row,
            });
            orders.len() - 1
        });
        let order = &mut orders[place];
        if order.status != status || order.sold_at != sold_at {
            return Err(Problem::row("order-mismatch", row));
        }
        // What does not divide goes to as many items as it has cents.
        let (base, extra) = if priced == UNIT {
            (total, 0)
        } else {
            (total / quantity, total % quantity)
        };
        let id = |name: &str| Some(get(name)).filter(|id| !id.is_empty());
        for (count, price) in [(quantity - extra, base), (extra, base + 1)] {
            if count > 0 {
                order.lines.push(json!({
                    "productId": id("Product ID"),
                    "skuId": id("SKU ID"),
                    "quantity": count,
                    "unitPriceAmount": amount(price),
                }));
            }
        }
        let refund = get(REFUND);
        if !refund.is_empty() {
            let said = ["Refund Created At", "Refund Type", REFUND, "Refund Origin"]
                .map(|name| get(name).to_owned());
            // The rows of an order each repeat its refund.
            if refunds.insert((place, said)) {
                let cents = cents(refund.strip_prefix('-').unwrap_or(refund));
                let cents = cents.ok_or_else(|| Problem::at("amount", row, REFUND))?;
                *order.refund.get_or_insert(0) += cents;
            }
        }
    }
    if orders.len() > ORDERS {
        return Err(Problem::file("too-many-orders"));
    }
    // What else `assertHistoricalOrder` asks for, the rows were asked for already.
    let is_too_much = |order: &&Order| {
        order.lines.len() > ORDER_LINES || order.refund.is_some_and(|cents| cents > MOST_CENTS)
    };
    if let Some(order) = orders.iter().find(is_too_much) {
        return Err(Problem::row("order", order.row));
    }
    orders.sort_unstable_by(|a, b| a.number.cmp(&b.number));
    Ok(orders)
}

#[cfg(test)]
mod tests {
    use super::*;

    const HEADINGS: &str = "Order Number,Order Time,Status,SKU ID,Quantity,Gross Item Proceeds USD";
    const ROW: &str = "24A,2026-07-01 10:00:00Z,Shipped,87,3,4.01";

    fn told(file: &str) -> Value {
        let orders = parse(file.as_bytes()).expect(file);
        orders.iter().map(Order::told).collect()
    }

    fn wrong(file: &str) -> (&'static str, Option<usize>, Option<String>) {
        let problem = parse(file.as_bytes()).expect_err(file);
        (problem.reason, problem.row, problem.column)
    }

    /// One order, with these texts instead of what its row says.
    fn with(change: &[(&str, &str)]) -> String {
        let mut names: Vec<&str> = HEADINGS.split(',').collect();
        let mut fields: Vec<&str> = ROW.split(',').collect();
        for (name, field) in change {
            match names.iter().position(|known| known == name) {
                Some(at) => fields[at] = field,
                None => {
                    names.push(name);
                    fields.push(field);
                }
            }
        }
        format!("{}\n{}", names.join(","), fields.join(","))
    }

    #[test]
    fn an_order_is_told_as_the_typescript_writes_it() {
        let file = format!(
            "\u{feff}\u{feff}{HEADINGS}\r\n{ROW}\r24B,2026-07-02T10:00:00+02:00,\"Ready to Ship\", ,1,\" 5 \"\n"
        );
        assert_eq!(
            js::stringify(&told(&file)),
            concat!(
                r#"[{"orderNumber":"24A","soldAt":"2026-07-01T10:00:00Z","status":"shipped","lines":["#,
                r#"{"productId":null,"skuId":"87","quantity":1,"unitPriceAmount":"1.33"},"#,
                r#"{"productId":null,"skuId":"87","quantity":2,"unitPriceAmount":"1.34"}],"#,
                r#""gross":null,"fees":null,"shipping":null,"refund":null},"#,
                r#"{"orderNumber":"24B","soldAt":"2026-07-02T10:00:00+02:00","status":"ready","lines":["#,
                r#"{"productId":null,"skuId":null,"quantity":1,"unitPriceAmount":"5.00"}],"#,
                r#""gross":null,"fees":null,"shipping":null,"refund":null}]"#,
            )
        );
    }

    #[test]
    fn a_price_is_told_as_it_is() {
        let file = with(&[]).replace(GROSS, UNIT);
        assert_eq!(told(&file)[0]["lines"][0]["unitPriceAmount"], "4.01");
        assert_eq!(told(&file)[0]["lines"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn a_refund_told_on_each_row_counts_once() {
        let headings = format!("{HEADINGS},{REFUND},Refund Type");
        let file =
            format!("{headings}\n{ROW},-1.5,a\n{ROW},-1.5,a\n{ROW},1.50,a\n{ROW},1.5,\n{ROW},,");
        // The same amount written another way is another refund.
        assert_eq!(told(&file)[0]["refund"], 450);
        assert_eq!(told(&file)[0]["lines"].as_array().unwrap().len(), 10);
    }

    #[test]
    fn a_file_that_is_no_table_is_refused() {
        for (file, reason) in [
            (String::new(), "empty"),
            (HEADINGS.into(), "empty"),
            (format!("{HEADINGS}\n"), "empty"),
            (format!("{HEADINGS}\n\"24A"), "unreadable"),
            (format!("{HEADINGS}\n2\"4A"), "unreadable"),
            (format!("{HEADINGS}\n\"24A\"b"), "unreadable"),
            (format!("{HEADINGS}{}", "\na".repeat(501)), "too-many-lines"),
        ] {
            assert_eq!(wrong(&file), (reason, None, None), "{file}");
        }
        let short = format!("{HEADINGS}{}", "\na".repeat(500));
        assert_eq!(wrong(&short), ("row-length", Some(2), None));
        assert_eq!(
            wrong(&format!("{HEADINGS}\n{ROW}\n\n")),
            ("row-length", Some(3), None)
        );
    }

    #[test]
    fn a_heading_that_is_wrong_is_named() {
        let long = "🐉".repeat(50);
        let odd = "a".repeat(79);
        for (headings, reason, column) in [
            ("Order Number,a,a".into(), "missing-column", "Order Time"),
            (HEADINGS.replace(GROSS, "x"), "missing-column", GROSS),
            (format!("{HEADINGS},x,Status"), "repeated-column", "Status"),
            (format!("{HEADINGS},{UNIT}"), "unknown-column", GROSS),
            (format!("{HEADINGS},{long}"), "unknown-column", &long[..160]),
            (format!("{HEADINGS},{odd}{long}"), "unknown-column", &odd),
            (format!("{HEADINGS},"), "unknown-column", ""),
        ] {
            let told = wrong(&format!("{headings}\n{ROW}"));
            assert_eq!(told, (reason, None, Some(column.into())), "{headings}");
        }
    }

    #[test]
    fn a_text_that_is_wrong_is_named() {
        let long = "1".repeat(129);
        for (name, field, reason) in [
            ("Status", "Lost", "status"),
            ("Order Number", "", "order-number"),
            ("Order Number", ".a", "order-number"),
            ("Order Number", "a b", "order-number"),
            ("Order Number", &long, "order-number"),
            ("Order Time", "2026-07-01T10:00:00", "order-time"),
            ("Order Time", "2026-02-29T10:00:00Z", "order-time"),
            ("Order Time", "0000-01-01T10:00:00Z", "order-time"),
            ("Order Time", "2026-07-01  10:00:00Z", "order-time"),
            ("Quantity", "0", "quantity"),
            ("Quantity", "1000001", "quantity"),
            ("Quantity", "1.0", "quantity"),
            ("Quantity", "", "quantity"),
            ("Currency", "EUR", "currency"),
        ] {
            let told = wrong(&with(&[(name, field)]));
            assert_eq!(told, (reason, Some(2), None), "{name} {field}");
        }
        for (name, field, reason) in [
            ("SKU ID", "0", "item-id"),
            ("SKU ID", "123456789012345678901", "item-id"),
            ("Product ID", "a", "item-id"),
            (GROSS, "", "amount"),
            (GROSS, "1.", "amount"),
            (GROSS, "1.001", "amount"),
            (GROSS, "-1", "amount"),
            (GROSS, "12345678901", "amount"),
            (REFUND, "--1", "amount"),
        ] {
            let told = wrong(&with(&[(name, field)]));
            assert_eq!(told, (reason, Some(2), Some(name.into())), "{name} {field}");
        }
        for (name, field) in [
            ("Status", "SHIPPED - in transit"),
            ("Order Time", "0001-02-28T24:00:00.000-23:59"),
            ("Quantity", "0001000000"),
            ("Currency", "USD"),
            ("SKU ID", "12345678901234567890"),
            (GROSS, "0000000000.5"),
        ] {
            told(&with(&[(name, field)]));
        }
    }

    #[test]
    fn an_order_is_one_whole() {
        for row in [
            "24A,2026-07-01T10:00:00Z,Delivered,87,1,1",
            "24A,2026-07-01T10:00:01Z,Shipped,87,1,1",
        ] {
            let file = format!("{HEADINGS}\n{ROW}\n{row}");
            assert_eq!(wrong(&file), ("order-mismatch", Some(3), None));
        }
        let many = |count: usize| {
            let rows = (0..count).map(|n| format!("\n{n}{ROW}"));
            format!("{HEADINGS}{}", rows.collect::<String>())
        };
        assert_eq!(told(&many(100)).as_array().unwrap().len(), 100);
        assert_eq!(wrong(&many(101)), ("too-many-orders", None, None));
        // Two lines each, so one row more is one line too many.
        let lines =
            |count: usize| format!("{HEADINGS}\nB{ROW}{}", format!("\n{ROW}").repeat(count));
        told(&lines(250));
        assert_eq!(wrong(&lines(251)), ("order", Some(3), None));
        let refunds = |count: usize| {
            let rows = (0..count).map(|n| format!("\n{ROW},9999999999.99,{n}"));
            format!(
                "{HEADINGS},{REFUND},Refund Type{}",
                rows.collect::<String>()
            )
        };
        told(&refunds(1));
        assert_eq!(wrong(&refunds(2)), ("order", Some(2), None));
    }
}
