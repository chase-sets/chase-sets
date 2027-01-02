//! A seller's source as it is read, refused or kept. The hashes are the incumbent's own of the same
//! texts.
use crate::{
    conflicts::{Conflict, Conflicts},
    csv::{MOST_BYTES, MOST_COLUMNS, Quote, Sheet, Unread},
    intake::{File, Given, MOST_ROWS, Refused, Sent, Snapshot, prepare},
    snapshot::Mode,
};

fn sent(source: &str, file: File) -> Sent {
    Sent {
        account: "acc_1".into(),
        source: Some(source.into()),
        mode: None,
        location: None,
        file,
    }
}

fn read(source: &str, text: &str) -> Result<Snapshot, Refused> {
    prepare(sent(source, file(text)))
}

fn file(text: &str) -> File {
    File::Text(Sheet::read(text.into()))
}

fn given(rows: &[(i64, &[(&str, &str)])]) -> Result<Snapshot, Refused> {
    let owned = |(name, text): &(&str, &str)| ((*name).to_owned(), (*text).to_owned());
    let rows = rows.iter().map(|(number, columns)| Given {
        number: *number,
        columns: columns.iter().map(owned).collect(),
    });
    prepare(sent("", File::Rows(rows.collect())))
}

fn kept(made: &Snapshot, index: usize) -> serde_json::Value {
    all_kept(made)[index].clone()
}

fn all_kept(made: &Snapshot) -> Vec<serde_json::Value> {
    let mut kept = Vec::new();
    made.pages(|page| {
        kept.extend(serde_json::from_str::<Vec<serde_json::Value>>(&page).unwrap());
        true
    });
    kept
}

/// Every row as an import job reads it again, against the hash of the whole.
fn assert_kept(made: &Snapshot) {
    let all = all_kept(made);
    assert_eq!(all.len(), made.rows().count());
    for (index, row) in made.rows().enumerate() {
        let kept = &all[index];
        let stored = serde_json::json!({
            "snapshot_version": 1,
            "row_number": row.number,
            "row_hash": row.fingerprint,
            "snapshot_row": kept["row"],
            "row_index": kept["index"],
            "row_proof": kept["proof"],
        });
        let serde_json::Value::Object(stored) = stored else {
            panic!();
        };
        assert_eq!(made.header.row(&stored), Ok(row), "{index}");
    }
}

#[test]
fn a_file_is_kept_as_an_import_reads_it_again() {
    let text = concat!(
        "\u{feff}Seller SKU,Condition,\"totalQuantity\",note\r\n\r\nA-1,Near Mint, 3 ,x\r\n",
        "\"a \"\"b\"\", c\",,1,\n , ,,\rA-3,Played,2,y",
    );
    let made = prepare(Sent {
        location: Some(" loc_1 ".into()),
        ..sent(" ", file(text))
    });
    let made = made.unwrap();
    assert_eq!(made.header.source, "native-csv");
    assert_eq!(made.header.mode, Mode::Add);
    assert_eq!(made.header.location.as_deref(), Some("loc_1"));
    assert_eq!(
        made.header.hash,
        "e00a0530430a34ce596cc6c5e49d61c44924d7b7a3d4c1531916ab0575a09c1c"
    );
    // Rows that say nothing are not counted.
    let rows: Vec<_> = made.rows().collect();
    let numbers: Vec<_> = rows.iter().map(|row| row.number).collect();
    assert_eq!(numbers, [2, 3, 4]);
    assert_eq!(made.numbers().collect::<Vec<_>>(), [2, 3, 4]);
    assert_eq!(rows[1].value("sellerSku"), Some("a \"b\", c"));
    assert_eq!(rows[2].value("note"), None);
    let proof = &kept(&made, 2)["proof"];
    assert_eq!(
        proof[0]["hash"],
        "d46d1239955f656421698cae0bc8bb0f8ff6d10352c77adc735cf0c421bd2d2c"
    );
    assert_kept(&made);
}

#[test]
fn a_live_export_replaces_stock_and_nothing_else_does_it_unasked() {
    let head = "TCGplayer Id,Product Name,Condition,Total Quantity,Add to Quantity\n";
    let live = format!("{head}5001,Pikachu,Near Mint,3,0\n5002,Eevee,Near Mint,2,1");
    let made = read("tcgplayer-csv", &live).unwrap();
    assert_eq!(made.header.mode, Mode::Replace);
    assert_eq!(
        made.header.hash,
        "6ed5c612cfbedeb1c45c737d848415c7e1312de7326d96643bc337d209c84851"
    );
    assert_kept(&made);
    let asked = |mode| {
        let mode: Option<&str> = Some(mode);
        prepare(Sent {
            mode: mode.map(str::to_owned),
            ..sent("tcgplayer-csv", file(&live))
        })
    };
    assert!(asked("replace").is_ok());
    assert_eq!(asked("add"), Err(Refused::Live));
    for mode in ["", "other"] {
        assert_eq!(asked(mode), Err(Refused::Invalid), "{mode:?}");
    }
}

#[test]
fn a_row_of_a_live_export_is_refused_in_the_words_of_its_source() {
    let row = |number, id: &str, note: &str| Given {
        number,
        columns: [("TCGplayer Id", id), ("Note", note)]
            .map(|(name, text)| (name.into(), text.into()))
            .into(),
    };
    let asked = |rows| prepare(sent("tcgplayer-csv", File::Rows(rows)));
    let words = "Invalid TCGplayer Live stock row 3: invalid-input.";
    let wrong = Err(Refused::Row(words.into()));
    assert_eq!(asked(vec![row(3, "x", ""), row(4, "y", "")]), wrong);
    // What no import can read counts first, also where it comes last.
    let torn = vec![row(3, "x", ""), row(4, "1", "\u{1}")];
    assert_eq!(asked(torn), Err(Refused::Invalid));
}

#[test]
fn a_graded_card_is_kept_by_its_grader_and_number() {
    let text = concat!(
        "Item number,Title,Available quantity,CD:Professional Grader - (ID: 27501),",
        "CDA:Certification Number - (ID: 27503)\n101,Pikachu,1,PSA,0012",
    );
    let made = read("ebay-csv", text).unwrap();
    assert_eq!(
        made.header.hash,
        "65b32898fc845e30d077d5782155ef10008190912b36b25d48200ae1fb624ba4"
    );
    assert_eq!(kept(&made, 0)["proof"], serde_json::json!([]));
    assert_kept(&made);
}

#[test]
fn a_file_that_cannot_be_read_is_told_by_its_row() {
    use Quote::{Before, Open, Within};
    use Unread::{Columns, Encoding, Headers, Quotes};
    for (text, why) in [
        ("a,b\n1,\u{fffd}", Encoding),
        ("a\0,b\n1,2", Encoding),
        ("\n\na,,b\n1,2,3", Headers(3)),
        ("Seller SKU,seller-sku\n1,2", Headers(1)),
        ("a,b\n1,2\n\n1", Columns(4)),
        ("a,b\n1,2,3\n1", Columns(2)),
        ("a,b\n1,\"2", Quotes(2, Open)),
        ("a,b\n1,x\"2\"", Quotes(2, Within)),
        ("a,b\n1,\"2\" \"3\"", Quotes(2, Before)),
        ("a,b\n1,\"2\"x", Quotes(2, Before)),
        ("a,b\n1,\"2\" \n1,2", Quotes(2, Before)),
        ("a,b\n1,\"2\"\"\n1,2", Quotes(2, Open)),
        // Quotes are told before all else, however late in the file.
        ("a,,b\n1\n\"", Quotes(3, Open)),
        ("a,,b\n1\n", Headers(1)),
    ] {
        assert_eq!(
            read("native-csv", text),
            Err(Refused::Unread(why)),
            "{text:?}"
        );
    }
    for text in ["", "\n , \n", "a,b", "a,b\r\n\r\n,\r\n"] {
        assert_eq!(read("native-csv", text), Err(Refused::Empty), "{text:?}");
    }
}

#[test]
fn rows_of_an_ebay_file_that_contradict_each_other_are_told() {
    let head = "Item number,Variation details,Available quantity,ebayGrader,ebayCertificate\n";
    let told = |rows: &str| match read("ebay-csv", &format!("{head}{rows}")) {
        Err(Refused::Conflicts(Conflicts { told, total })) => {
            assert_eq!(told.len(), total);
            told
        }
        Ok(_) => Vec::new(),
        Err(why) => panic!("{why:?}"),
    };
    use Conflict::{Listing, Notation, Parent, Quantity, Slab};
    // Places are those of the spreadsheet, where a blank row counts.
    for (rows, conflicts) in [
        ("101,,1,,\n102,,1,,", vec![]),
        ("101,,1,,\n\n101,,1,,", vec![Listing(2, 4)]),
        ("101,Size:L,1,,\n101,size = l,1,,", vec![Listing(2, 3)]),
        ("101,Size:L,1,,\n101,Size:M,1,,", vec![]),
        (
            "101,,1,,\n101,Size:L,1,,\n102,a=1;b,1,,",
            vec![Parent(2), Parent(4)],
        ),
        (
            "1.5E+11,,1,,\n102,,1,PSA,1e5",
            vec![Notation(2), Notation(3)],
        ),
        ("101,,2,PSA,12", vec![Quantity(2)]),
        ("101,,1,PSA,12\n102,,1,psa,#12", vec![Slab(2, 3)]),
        ("101,,1,PSA,12\n102,,1,CGC,12", vec![]),
    ] {
        assert_eq!(told(rows), conflicts, "{rows:?}");
    }
    let many = "101,,1,,\n".repeat(30);
    let Err(Refused::Conflicts(many)) = read("ebay-csv", &format!("{head}{many}")) else {
        panic!();
    };
    assert_eq!((many.told.len(), many.total), (20, 29));
    // What another source says twice is not of this kind.
    assert!(read("whatnot-csv", &format!("{head}101,,1,,\n101,,1,,")).is_ok());
}

#[test]
fn rows_that_no_import_can_keep_are_refused() {
    assert_eq!(read("other", "a\n1"), Err(Refused::Source));
    assert_eq!(given(&[]), Err(Refused::Empty));
    assert!(given(&[(1, &[]), (9, &[("sellerSku", "A")])]).is_ok());
    for rows in [
        &[(0, &[("sellerSku", "A")][..])][..],
        &[(-1, &[])],
        &[(3_000_000_000, &[])],
        &[(2, &[]), (2, &[])],
        &[(2, &[("other", "\u{1}")])],
        &[(2, &[("other", "\u{fffd}")])],
        &[(2, &[("sellerSku", "https://example.test")])],
    ] {
        assert_eq!(given(rows), Err(Refused::Invalid), "{rows:?}");
    }
    // What no import reads may say anything, and is not kept.
    let other = given(&[(2, &[("other", "https://example.test")])]).unwrap();
    assert_eq!(other.rows().next().unwrap().value("other"), None);
    assert_eq!(other.numbers().collect::<Vec<_>>(), [2]);
}

#[test]
fn a_file_has_so_many_rows_at_most() {
    let rows = |count: usize| "sellerSku\n".to_owned() + &"A\n".repeat(count);
    let refused = Err(Refused::Invalid);
    assert_eq!(read("saved-list", &rows(10_001)), refused);
    assert_eq!(read("native-csv", &rows(MOST_ROWS + 1)), refused);
    assert_eq!(
        read("saved-list", &rows(10_000)).unwrap().numbers().count(),
        10_000
    );
}

#[test]
fn a_file_that_needs_too_much_says_so_before_it_is_read() {
    const MOST: usize = 32 * 1024 * 1024;
    let needs = |source: &str, text: &str| sent(source, file(text)).needs();
    let rows = |count: usize| "sellerSku\n".to_owned() + &"A\n".repeat(count);
    assert!(needs("native-csv", &rows(1)) < 8 * 1024);
    assert!(needs("native-csv", &rows(MOST_ROWS)) < MOST);
    assert!(needs("ebay-csv", &rows(MOST_ROWS)) > MOST);
    assert!(needs("native-csv", &rows(MOST_ROWS + 1)) > MOST);
}

#[test]
fn a_row_that_is_too_long_is_refused_and_the_others_are_read() {
    let told = |made: &Snapshot| {
        let rows = made.rows().map(|row| {
            let of = |key| row.value(key).map(str::to_owned);
            (row.number, of("sellerSku"), of("importSkipReason"))
        });
        rows.collect::<Vec<_>>()
    };
    let (x, quotes) = ("x".repeat(MOST_BYTES - 2), "\"\"".repeat(MOST_BYTES / 2));
    let text = format!("sellerSku,note\r\nA,{x}\r\nB,x{x}\r\n\"{quotes}\",\r\n\" {x}\",\r\nC,");
    let made = read("native-csv", &text).unwrap();
    assert_kept(&made);
    let long = |number| {
        let why = format!(
            "Row {number} is larger than 256 KiB, the most one row may have. Shorten it, then import it again."
        );
        (number, None, Some(why))
    };
    let whole = |number, sku: &str| (number, Some(sku.to_owned()), None);
    let all = [whole(2, "A"), long(3), long(4), long(5), whole(6, "C")];
    assert_eq!(told(&made), all);
    // It counts as a row all the same, and one that says nothing does not.
    let blank = " ".repeat(MOST_BYTES);
    for (rows, why) in [
        (format!("x{x}x"), Unread::Columns(2)),
        (format!("\"{x}xx"), Unread::Quotes(2, Quote::Open)),
        (format!("{x}xx\",1"), Unread::Quotes(2, Quote::Within)),
        (format!("\"{x}x\"x,1"), Unread::Quotes(2, Quote::Before)),
    ] {
        let sent = read("native-csv", &format!("sellerSku,note\n{rows}"));
        assert_eq!(sent, Err(Refused::Unread(why)));
    }
    let text = format!("sellerSku,note\n{blank},\nA,");
    assert_eq!(told(&read("native-csv", &text).unwrap()), [whole(2, "A")]);
    // None of a Live export is any other file's.
    let live = "TCGplayer Id,Total Quantity,Add to Quantity\n5001,1,0\n";
    let made = read("tcgplayer-csv", &format!("{live}5002,{x}x,0")).unwrap();
    assert_eq!(
        (made.header.mode, told(&made)[1].clone()),
        (Mode::Replace, long(3))
    );
}

#[test]
fn rows_that_are_given_and_names_of_columns_have_the_same_limits() {
    let wide = |columns: usize| (0..columns).map(|at| (format!("c{at}"), String::new()));
    let given = |columns: Vec<(String, String)>| {
        let row = Given { number: 7, columns };
        let made = prepare(sent("", File::Rows(vec![row]))).unwrap();
        let row = made.rows().next().unwrap();
        row.value("importSkipReason").map(str::to_owned)
    };
    let noted = |size: usize| vec![("note".to_owned(), "x".repeat(size - 4))];
    assert_eq!(given(wide(MOST_COLUMNS).collect()), None);
    assert_eq!(given(noted(MOST_BYTES)), None);
    let why = given(wide(MOST_COLUMNS + 1).collect()).unwrap();
    assert!(why.starts_with("Row 7 has more than 2,000 columns"));
    let why = given(noted(MOST_BYTES + 1)).unwrap();
    assert!(why.starts_with("Row 7 is larger than 256 KiB"));
    let names = |columns| wide(columns).map(|(name, _)| name).collect::<Vec<_>>();
    let refused = Err(Refused::Unread(Unread::Large(2)));
    let many = names(MOST_COLUMNS).join(",");
    assert_eq!(read("native-csv", &many), Err(Refused::Empty));
    let many = names(MOST_COLUMNS + 1).join(",");
    assert_eq!(read("native-csv", &format!("\n{many}\n1")), refused);
    let long = "a".repeat(MOST_BYTES + 1);
    assert_eq!(read("native-csv", &format!("\n{long}\n1")), refused);
}

#[test]
fn a_large_file_is_handed_over_in_pages() {
    let text = "sellerSku,option:finish\n".to_owned()
        + &format!("A,{}\n", "x".repeat(1_000)).repeat(2_500);
    let made = read("native-csv", &text).unwrap();
    let mut pages = Vec::new();
    made.pages(|page| {
        pages.push(serde_json::from_str::<Vec<serde_json::Value>>(&page).unwrap());
        true
    });
    assert!(pages.len() > 3);
    let kept = pages.concat();
    assert_eq!(kept.len(), 2_500);
    assert!(kept.iter().enumerate().all(|(at, row)| row["index"] == at));
    let mut taken = 0;
    made.pages(|_| {
        taken += 1;
        false
    });
    assert_eq!(taken, 1);
}
