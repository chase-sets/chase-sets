//! The file eBay gets and the one it answers with, as `feed-file.test.ts` has them.
use crate::{
    file::{Answer, MOST, answers, document},
    labels::Choice,
};
use flate2::{
    Compression,
    write::{DeflateEncoder, GzEncoder},
};
use std::io::Write;

fn choice(listing: &str, label: &str) -> Choice {
    Choice {
        key: "key".into(),
        listing_id: listing.into(),
        title: Some("A title <b>".into()),
        quantity: Some(1),
        price_usd: Some("15.00".into()),
        item_id: "itm".into(),
        item_title: "Card".into(),
        item_subtitle: None,
        label: label.into(),
    }
}

fn response(parts: &str) -> String {
    format!(
        r#"<ReviseFixedPriceItemResponse xmlns="urn:ebay:apis:eBLBaseComponents"><Timestamp>2026-12-28T00:00:00.000Z</Timestamp>{parts}</ReviseFixedPriceItemResponse>"#
    )
}

fn result(responses: &[String]) -> Vec<u8> {
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<BulkDataExchangeResponses xmlns=\"urn:ebay:apis:eBLBaseComponents\">{}</BulkDataExchangeResponses>",
        responses.join("\n")
    )
    .into_bytes()
}

fn saved(id: &str) -> String {
    response(&format!(
        "<Ack>Success</Ack><CorrelationID>{id}</CorrelationID><ItemID>{id}</ItemID>"
    ))
}

fn refused(id: &str, errors: &str) -> String {
    response(&format!(
        "<Ack>Failure</Ack><CorrelationID>{id}</CorrelationID>{errors}"
    ))
}

fn error(severity: &str, words: &str) -> String {
    format!(
        "<Errors><ShortMessage>Short.</ShortMessage><LongMessage>{words}</LongMessage><ErrorCode>21916</ErrorCode><SeverityCode>{severity}</SeverityCode></Errors>"
    )
}

fn gzip(content: &[u8]) -> Vec<u8> {
    let mut packed = GzEncoder::new(Vec::new(), Compression::default());
    packed.write_all(content).unwrap();
    packed.finish().unwrap()
}

/// A zip with one file, whose own header leaves the sizes to the directory at the end.
fn zip(content: &[u8], method: u16, files: u16) -> Vec<u8> {
    let packed = if method == 8 {
        let mut packed = DeflateEncoder::new(Vec::new(), Compression::default());
        packed.write_all(content).unwrap();
        packed.finish().unwrap()
    } else {
        content.to_vec()
    };
    let name = b"result.xml";
    let put = |bytes: &mut [u8], at: usize, value: &[u8]| {
        bytes[at..at + value.len()].copy_from_slice(value);
    };
    let long = |length: usize| u32::try_from(length).unwrap().to_le_bytes();
    let short = |length: usize| u16::try_from(length).unwrap().to_le_bytes();
    let mut header = [0; 30];
    put(&mut header, 0, b"PK\x03\x04");
    put(&mut header, 8, &method.to_le_bytes());
    put(&mut header, 26, &short(name.len()));
    let mut entry = [0; 46];
    put(&mut entry, 0, b"PK\x01\x02");
    put(&mut entry, 10, &method.to_le_bytes());
    put(&mut entry, 20, &long(packed.len()));
    put(&mut entry, 28, &short(name.len()));
    let mut end = [0; 22];
    put(&mut end, 0, b"PK\x05\x06");
    put(&mut end, 10, &files.to_le_bytes());
    put(
        &mut end,
        16,
        &long(header.len() + name.len() + packed.len()),
    );
    [&header[..], name, &packed, &entry, name, &end].concat()
}

#[test]
fn a_file_names_each_listing_and_its_label_and_nothing_else() {
    let choices = [
        choice("110123456789", "itm01HALPHA"),
        choice("110987654321", "itm01HBETA"),
    ];
    let expected = r#"<?xml version="1.0" encoding="UTF-8"?>
<BulkDataExchangeRequests>
  <ReviseFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
    <ErrorLanguage>en_US</ErrorLanguage>
    <WarningLevel>High</WarningLevel>
    <Version>1235</Version>
    <MessageID>110123456789</MessageID>
    <Item>
      <ItemID>110123456789</ItemID>
      <SKU>itm01HALPHA</SKU>
    </Item>
  </ReviseFixedPriceItemRequest>
  <ReviseFixedPriceItemRequest xmlns="urn:ebay:apis:eBLBaseComponents">
    <ErrorLanguage>en_US</ErrorLanguage>
    <WarningLevel>High</WarningLevel>
    <Version>1235</Version>
    <MessageID>110987654321</MessageID>
    <Item>
      <ItemID>110987654321</ItemID>
      <SKU>itm01HBETA</SKU>
    </Item>
  </ReviseFixedPriceItemRequest>
</BulkDataExchangeRequests>
"#;
    assert_eq!(document(&choices).as_deref(), Some(expected));
}

#[test]
fn a_file_is_not_written_with_anything_that_could_add_to_the_request() {
    let long = "a".repeat(51);
    for label in ["", "a b", "a<b", "a&amp;b", "</SKU><SKU>", &long] {
        assert_eq!(document(&[choice("110123456789", label)]), None, "{label}");
    }
    let long = "1".repeat(20);
    for listing in ["", "12a", &long, "1</ItemID>"] {
        assert_eq!(document(&[choice(listing, "itm1")]), None, "{listing}");
    }
}

#[test]
fn an_answer_says_which_labels_ebay_saved_and_why_it_refused_the_others() {
    let words = "You can&apos;t revise &lt;b&gt;ended&lt;/b&gt; listings.";
    let long = "word&#32;".repeat(100);
    let file = result(&[
        saved("1"),
        response(&format!(
            "<Ack>Warning</Ack><CorrelationID>2</CorrelationID>{}",
            error("Warning", "Add a photo.")
        )),
        refused(
            "3",
            &(error("Warning", "Not this one.") + &error("Error", words)),
        ),
        refused("4", ""),
        refused("5", &error("Error", &long)),
        refused("6", &error("Warning", " ")),
    ]);
    let because = |why: &str| Answer::Refused(Some(why.into()));
    let expected = [
        ("1", Answer::Accepted),
        ("2", Answer::Accepted),
        ("3", because("You can't revise ended listings.")),
        ("4", Answer::Refused(None)),
        ("5", because(&"word ".repeat(60))),
        ("6", because("Short.")),
    ]
    .map(|(listing, answer)| (listing.to_owned(), answer));
    let asked = ["1", "2", "3", "4", "5", "6", "7"];
    // Several members of a gzip follow each other, and zeros after the last are padding.
    let (first, last) = file.split_at(200);
    let members = [gzip(first), gzip(last), vec![0; 3]].concat();
    for bytes in [
        gzip(&file),
        members,
        zip(&file, 8, 1),
        zip(&file, 0, 1),
        file,
    ] {
        let said: Vec<_> = answers(&bytes, &asked).unwrap().into_iter().collect();
        assert_eq!(said, expected);
    }
}

#[test]
fn an_answer_leaves_out_what_it_does_not_clearly_say() {
    let named = |file: Vec<u8>, asked: &[&str]| -> Vec<String> {
        answers(&file, asked).unwrap().into_keys().collect()
    };
    let nobody: [&str; 0] = [];
    assert_eq!(named(result(&[saved("9")]), &["1"]), nobody);
    // Two answers for one listing, and one that names two listings.
    let twice = result(&[saved("1"), saved("1"), saved("2")]);
    assert_eq!(named(twice, &["1", "2"]), ["2"]);
    let both = response("<Ack>Success</Ack><CorrelationID>1</CorrelationID><ItemID>2</ItemID>");
    assert_eq!(named(result(&[both, saved("3")]), &["1", "2", "3"]), ["3"]);
    let partly = response("<Ack>PartialFailure</Ack><CorrelationID>1</CorrelationID>");
    assert_eq!(named(result(&[partly]), &["1"]), nobody);
    // Without a name, only the one answer to the one request is certain.
    let unnamed = [response("<Ack>Success</Ack>")];
    assert_eq!(named(result(&unnamed), &["1"]), ["1"]);
    assert_eq!(named(result(&unnamed), &["1", "2"]), nobody);
    assert_eq!(named(unnamed[0].clone().into_bytes(), &["1"]), ["1"]);
    assert_eq!(named(result(&[]), &["1"]), nobody);
}

#[test]
fn an_answer_that_cannot_be_read_says_nothing() {
    let listing = result(&[saved("1")]);
    let deep = |levels: usize| "<a>".repeat(levels) + &"</a>".repeat(levels);
    let cut = |bytes: Vec<u8>, length: usize| bytes[..length].to_vec();
    for (name, file) in [
        ("empty", Vec::new()),
        ("words", b"Service unavailable".to_vec()),
        ("cut", cut(listing.clone(), listing.len() - 40)),
        ("a cut gzip", cut(gzip(&listing), 40)),
        ("a cut zip", cut(zip(&listing, 8, 1), 60)),
        ("a zip of two files", zip(&listing, 8, 2)),
        ("a zip packed in another way", zip(&listing, 9, 1)),
        ("crossed", b"<a><b></a></b>".to_vec()),
        ("two documents", b"<a/><a/>".to_vec()),
        (
            "a document type",
            [br#"<!DOCTYPE a [<!ENTITY x "y">]>"#.to_vec(), listing].concat(),
        ),
        ("text that is not UTF-8", b"<a>\xff</a>".to_vec()),
        ("too deep", deep(64).into_bytes()),
        ("far more than eBay would send", gzip(&vec![b' '; MOST + 1])),
        ("as much in a zip", zip(&vec![b' '; MOST + 1], 8, 1)),
    ] {
        assert_eq!(answers(&file, &["1"]), None, "{name}");
    }
    assert!(answers(deep(63).as_bytes(), &["1"]).is_some());
}

#[test]
fn an_answer_is_read_without_what_xml_may_have_between() {
    let told = |words: &str| {
        let file = result(&[refused("1", &error("Error", words))]);
        answers(&file, &["1"]).unwrap().remove("1")
    };
    for (words, said) in [
        ("<![CDATA[A <b>bold</b> &amp; word]]>", "A bold & word"),
        ("a<!-- b -->c<?d e?>f", "acf"),
        ("&#65;&#x42;&#0;&#xD800;&nbsp;&amp;lt;", "AB&nbsp;<"),
        ("&#1234567;&#12345678;x", "&#12345678;x"),
        ("tab&#9;and\n line &#127; end", "tab and line end"),
        ("1 &lt; 2", "1 < 2"),
    ] {
        assert_eq!(
            told(words),
            Some(Answer::Refused(Some(said.into()))),
            "{words}"
        );
    }
    let file = br#"<x:ReviseFixedPriceItemResponse a="1" b='2' ><x:Ack >Success</x:Ack ></x:ReviseFixedPriceItemResponse>"#;
    // A space after the name of an end is allowed, as it is after that of a start.
    assert_eq!(answers(file, &["1"]).unwrap()["1"], Answer::Accepted);
    // Of the 300 units kept, half a character at the end is left out.
    let (a, card) = (|count| "a".repeat(count), "\u{1f0cf}");
    for (words, said) in [
        (a(298) + card + "b", a(298) + card),
        (a(299) + card + "b", a(299)),
        (a(299) + "&#x1f0cf;b", a(299)),
        (card.repeat(200), card.repeat(150)),
        (a(301), a(300)),
    ] {
        assert_eq!(told(&words), Some(Answer::Refused(Some(said))), "{words}");
    }
}
