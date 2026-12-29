//! The file of eBay's LMS_REVISE_FIXED_PRICE_ITEM feed and the file it answers with
//! (`domain/feed-file.ts`).
use crate::{
    labels::{Choice, usable_label, usable_listing},
    xml::{self, Element},
};
use chase_sets_projection_runner::js;
use flate2::{Decompress, FlushDecompress, Status, bufread::GzDecoder};
use std::{collections::BTreeMap, fmt::Write, io::Read};

/// The version of eBay's schema the file is written against.
pub const SCHEMA: &str = "1235";
/// The most bytes a result file may have, as it comes and unpacked.
pub const MOST: usize = 8 * 1024 * 1024;
/// The most of eBay's words a seller is shown, in UTF-16 units.
const SAID: usize = 300;
const RESPONSE: &str = "ReviseFixedPriceItemResponse";

/// One request per listing with nothing but its number and its label. None where either
/// could say more than that.
pub fn document(choices: &[Choice]) -> Option<String> {
    let mut requests = String::new();
    for Choice {
        listing_id, label, ..
    } in choices
    {
        if !usable_listing(listing_id) || !usable_label(label) {
            return None;
        }
        write!(
            requests,
            r#"  <ReviseFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
    <ErrorLanguage>en_US</ErrorLanguage>
    <WarningLevel>High</WarningLevel>
    <Version>{SCHEMA}</Version>
    <MessageID>{listing_id}</MessageID>
    <Item>
      <ItemID>{listing_id}</ItemID>
      <SKU>{label}</SKU>
    </Item>
  </ReviseFixedPriceItemRequest>
"#
        )
        .ok()?;
    }
    Some(format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<BulkDataExchangeRequests>
{requests}</BulkDataExchangeRequests>
"#
    ))
}

/// What eBay says of one listing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Answer {
    Accepted,
    /// With its words for why, where it gives any.
    Refused(Option<String>),
}

/// eBay's answer for each of these listings. One it does not clearly answer for is left
/// out. None for a file that cannot be read.
pub fn answers(file: &[u8], listings: &[&str]) -> Option<BTreeMap<String, Answer>> {
    let root = xml::parse(&unpack(file)?)?;
    let responses: Vec<&Element> = if root.name == RESPONSE {
        vec![&root]
    } else {
        let children = root.children.iter();
        children.filter(|child| child.name == RESPONSE).collect()
    };
    let mut answers = BTreeMap::new();
    let mut unclear = Vec::new();
    for response in &responses {
        let mut named: Vec<&str> = ["CorrelationID", "ItemID"]
            .into_iter()
            .filter_map(|name| response.child(name))
            .collect();
        named.dedup();
        let listing = match (named.as_slice(), listings) {
            ([one], _) => Some(*one),
            // The only answer to the only request needs no name.
            ([], [only]) if responses.len() == 1 => Some(*only),
            _ => None,
        };
        let asked = listing.filter(|id| listings.contains(id) && !answers.contains_key(*id));
        let Some(listing) = asked else {
            unclear.extend(named);
            continue;
        };
        let answer = match response.child("Ack") {
            Some("Success" | "Warning") => Answer::Accepted,
            Some("Failure") => Answer::Refused(why(response)),
            _ => continue,
        };
        answers.insert(listing.to_owned(), answer);
    }
    for listing in unclear {
        answers.remove(listing);
    }
    Some(answers)
}

fn why(response: &Element) -> Option<String> {
    let errors = || {
        let children = response.children.iter();
        children.filter(|child| child.name == "Errors")
    };
    let error = errors()
        .find(|error| error.child("SeverityCode") == Some("Error"))
        .or_else(|| errors().next())?;
    let said = error.child("LongMessage");
    plain(said.or_else(|| error.child("ShortMessage"))?)
}

/// eBay's words for the seller, without the markup they can carry. They are kept up to
/// `SAID` UTF-16 units, and half a character at the end is left out.
fn plain(text: &str) -> Option<String> {
    let text = xml::decode(text);
    let mut words = String::with_capacity(text.len());
    let mut rest = text.as_str();
    while let Some((before, mark)) = rest.split_once('<') {
        let Some((_, after)) = mark.split_once('>') else {
            break;
        };
        words.push_str(before);
        words.push(' ');
        rest = after;
    }
    words.push_str(rest);
    let blank = |c: char| js::is_whitespace(c) || c < ' ' || c == '\u{7f}';
    let words: Vec<&str> = words.split(blank).filter(|word| !word.is_empty()).collect();
    let units: Vec<u16> = words.join(" ").encode_utf16().take(SAID).collect();
    (!units.is_empty()).then(|| {
        // PostgreSQL refuses half a character in JSON.
        char::decode_utf16(units).filter_map(Result::ok).collect()
    })
}

/// eBay sends the file as it is, gzipped or zipped.
fn unpack(file: &[u8]) -> Option<String> {
    let content = match file {
        [0x1f, 0x8b, ..] => gunzip(file)?,
        [0x50, 0x4b, 0x03, 0x04, ..] => unzip(file)?,
        [_, _, _, _, ..] => file.to_vec(),
        _ => return None,
    };
    String::from_utf8(content)
        .ok()
        .filter(|content| content.len() <= MOST)
}

/// Every member of the file, of which most have one. Zeros after the last are padding.
fn gunzip(mut file: &[u8]) -> Option<Vec<u8>> {
    let mut content = Vec::new();
    while file.first().is_some_and(|byte| *byte != 0) {
        let room = (MOST + 1 - content.len()) as u64;
        let mut member = GzDecoder::new(&mut file).take(room);
        member.read_to_end(&mut content).ok()?;
        if content.len() > MOST {
            return None;
        }
    }
    Some(content)
}

/// The one file of a zip. Its sizes stand in the directory at the end; the header in front
/// of the file may leave them out.
fn unzip(file: &[u8]) -> Option<Vec<u8>> {
    let short = |at: usize| {
        let bytes = file.get(at..at + 2)?;
        Some(usize::from(u16::from_le_bytes(bytes.try_into().ok()?)))
    };
    let long = |at: usize| {
        let bytes = file.get(at..at + 4)?;
        usize::try_from(u32::from_le_bytes(bytes.try_into().ok()?)).ok()
    };
    let end = file.windows(4).rposition(|mark| mark == b"PK\x05\x06")?;
    let entry = long(end + 16)?;
    if short(end + 10)? != 1 || file.get(entry..entry + 4)? != b"PK\x01\x02" {
        return None;
    }
    let (method, size, header) = (short(entry + 10)?, long(entry + 20)?, long(entry + 42)?);
    let start = header + 30 + short(header + 26)? + short(header + 28)?;
    let packed = &file[start.min(file.len())..(start + size).min(file.len())];
    match method {
        0 => Some(packed.to_vec()),
        8 => inflate(packed),
        _ => None,
    }
}

fn inflate(packed: &[u8]) -> Option<Vec<u8>> {
    let mut content = Vec::new();
    let mut inflating = Decompress::new(false);
    loop {
        let before = (inflating.total_in(), inflating.total_out());
        let read = usize::try_from(before.0).ok()?;
        content.reserve(64 * 1024);
        let status = inflating
            .decompress_vec(&packed[read..], &mut content, FlushDecompress::None)
            .ok()?;
        if content.len() > MOST {
            return None;
        }
        if status == Status::StreamEnd {
            return Some(content);
        }
        // It was cut off.
        if (inflating.total_in(), inflating.total_out()) == before {
            return None;
        }
    }
}
