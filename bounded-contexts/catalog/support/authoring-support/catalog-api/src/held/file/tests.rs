use super::*;

const KIND: &str = "multipart/form-data; boundary=b";

fn of_csv(csv: &str) -> Result<File, Unread> {
    sets(csv.as_bytes(), Kept::here())
}

fn named(file: &File) -> Vec<(&str, &str, usize)> {
    let sets = file.sets.iter();
    sets.map(|held| (&*held.line, &*held.set, held.rows))
        .collect()
}

#[test]
fn a_set_is_told_once_however_its_name_is_written() {
    let file = of_csv(
        "Other,Product Line,Set Name\r\n1, Magic\u{a0},\" Time   Spiral \"\n2,MAGIC,time spiral\r3,\"a \"\"b\"\"\",\"x\ny,z\"\n",
    )
    .unwrap();
    assert_eq!(
        named(&file),
        [("Magic", "Time Spiral", 2), ("a \"b\"", "x y,z", 1)]
    );
    assert_eq!((file.rows, file.text), (3, 26));
}

#[test]
fn a_line_that_is_empty_or_short_is_a_row_too() {
    let file = of_csv("\u{feff}\u{feff}Set Name,Product Line\n\nA\nB,c,d,e").unwrap();
    assert_eq!(named(&file), [("", "", 1), ("", "A", 1), ("c", "B", 1)]);
    assert_eq!(of_csv("Set Name,Product Line").unwrap(), File::default());
}

#[test]
fn a_file_needs_both_columns_once() {
    for (csv, told) in [
        ("", NO_COLUMNS),
        ("\u{feff}", NO_COLUMNS),
        ("\n", COLUMNS),
        ("Product Line", COLUMNS),
        ("Product Line,Set Name,Set Name", COLUMNS),
        ("Product Line,set name", COLUMNS),
        ("\u{feff}\u{feff}\u{feff}Product Line,Set Name", COLUMNS),
    ] {
        assert_eq!(of_csv(csv), Err(told), "{csv:?}");
    }
}

#[test]
fn a_quote_begins_a_cell_and_ends_it() {
    for rows in [
        "a\"b\"",
        "\"a\"b",
        "\"a",
        "\"a\" ,b",
        "\"a\"\"",
        "a,b\n\"\"\"\n",
    ] {
        let csv = format!("Product Line,Set Name\n{rows}");
        assert_eq!(of_csv(&csv), Err(CSV), "{rows}");
    }
    assert_eq!(sets(b"\xff", Kept::here()), Err(TEXT));
}

#[test]
fn what_is_wrong_first_is_told_and_what_is_too_much_is_left() {
    let header = "Product Line,Set Name\n";
    let most = format!("{header}{}", "a,b\n".repeat(MOST_ROWS));
    assert_eq!(of_csv(&most).unwrap().rows, MOST_ROWS);
    assert_eq!(of_csv(&format!("{most}a,b\n\"")), Err(ROWS));
    assert_eq!(of_csv(&format!("{most}\"")), Err(CSV));
    let many: String = (0..=MOST_SETS.usual)
        .map(|at| format!("a,{at}\n"))
        .collect();
    assert_eq!(of_csv(&format!("{header}{many}")), Err(Unread::Left));
    let more = Kept {
        sets: MOST_SETS.usual + 1,
        text: MOST_TEXT.usual,
    };
    let file = sets(format!("{header}{many}").as_bytes(), more).unwrap();
    assert_eq!(file.sets.len(), more.sets);
    let long = "a".repeat(MOST_TEXT.usual / 2);
    assert_eq!(of_csv(&format!("{header}a,{long}\n")).unwrap().rows, 1);
    let two = format!("{header}a,{long}\nb,{long}\n");
    assert_eq!(of_csv(&two), Err(Unread::Left));
}

#[test]
fn a_boundary_is_the_first_that_is_whole() {
    let long = "a".repeat(71);
    for (kind, wanted) in [
        ("multipart/form-data; boundary=a", Some("a")),
        (
            "Multipart/Form-Data;BOUNDARY=\"a b;c\" ; x=1",
            Some("a b;c"),
        ),
        (
            "multipart/form-data; x=1; boundary=a ;boundary=b",
            Some("a"),
        ),
        ("multipart/form-data; boundary=a b; boundary=c", Some("c")),
        ("multipart/form-data; boundary=\"\"", Some("\"\"")),
        ("multipart/form-data; boundary=\"a", Some("\"a")),
        ("multipart/form-data; boundary=\"a\"b", Some("\"a\"b")),
        ("multipart/form-data; boundary=", None),
        ("multipart/form-data; xboundary=a", None),
        ("multipart/form-data", None),
        ("multipart/mixed; boundary=a", None),
        ("", None),
        (&format!("multipart/form-data; boundary={long}"), None),
        (&format!("multipart/form-data; boundary=\"{long}\""), None),
    ] {
        assert_eq!(boundary(kind), wanted, "{kind}");
    }
}

const NAMED: &str = "Content-Disposition: form-data; name=\"file\"; filename=\"a.csv\"";

fn part(header: &str, content: &str) -> String {
    format!("--b\r\n{header}\r\n\r\n{content}\r\n")
}

#[test]
fn a_form_has_one_file_and_nothing_else() {
    let whole = part(NAMED, "x\r\n--bc\r\n--b-");
    let at = |body: &str| content(KIND, body.as_bytes()).map(<[u8]>::to_vec);
    for end in ["--b--", "--b--\r\n"] {
        assert_eq!(at(&format!("{whole}{end}")).unwrap(), b"x\r\n--bc\r\n--b-");
    }
    assert_eq!(at(&format!("{}--b--", part(NAMED, ""))).unwrap(), b"");
    let other = NAMED.replace("file\"", "x\"");
    for (body, told) in [
        (String::new(), BROKEN),
        ("--b".into(), BROKEN),
        ("--b--\r\n".into(), BROKEN),
        (format!("\r\n{whole}--b--"), BROKEN),
        (whole.clone(), BROKEN),
        (format!("{whole}--b"), BROKEN),
        (format!("{whole}--b--\n"), BROKEN),
        (format!("{whole}--b--\r\n\r\n"), BROKEN),
        (format!("--b\r\n{NAMED}"), BROKEN),
        (format!("--b\r\n{}", "a".repeat(MOST_HEADER + 1)), FRAMING),
        (part(&"a".repeat(MOST_HEADER + 1), ""), FRAMING),
        (format!("{whole}{whole}--b--"), TWICE),
        (format!("{whole}--b\r\n--b--"), BROKEN),
        (format!("{whole}{}--b--", part(&other, "")), FIELD),
    ] {
        assert_eq!(at(&body), Err(told), "{}", &body[..body.len().min(200)]);
    }
    assert_eq!(content("text/csv", b""), Err(NO_FORM));
}

#[test]
fn a_part_says_that_it_is_the_file() {
    let of = |header: &str| is_a_file(header.as_bytes());
    for header in [
        NAMED.to_owned(),
        format!("{NAMED}\r\nCONTENT-TYPE : text/csv"),
        "content-disposition:FORM-DATA;FileName=\"a\";NAME=\"file\"".into(),
    ] {
        assert_eq!(of(&header), Ok(()), "{header}");
    }
    let named = |rest: &str| format!("Content-Disposition: form-data; {rest}");
    for (header, told) in [
        (String::new(), HEADER),
        ("a".into(), HEADER),
        (": a".into(), HEADER),
        ("a b: c".into(), HEADER),
        (format!("{NAMED}\r\n{NAMED}"), HEADER),
        (format!("{NAMED}\r\nContent-Length: 1"), HEADER_NAME),
        ("Content-Type: text/csv".into(), NO_DISPOSITION),
        ("Content-Disposition: ".into(), NO_DISPOSITION),
        ("Content-Disposition: attachment".into(), DISPOSITION),
        (named(""), DISPOSITION),
        (named("name=file"), DISPOSITION),
        (named("name=\"file\"; name=\"file\""), DISPOSITION),
        (named("name=\"file\"; filename=\"a;b\""), DISPOSITION),
        (named("name=\"file\"; filename=\"a\"\"\""), DISPOSITION),
        (named("name=\"file\"; filename*=\"a\""), DISPOSITION),
        (named("name=\"file\""), FIELD),
        (named("name=\"file\"; filename=\"\""), FIELD),
        (named("filename=\"a\""), FIELD),
        ("Content-Disposition: form-data".into(), FIELD),
        (named("name=\"intent\""), FIELD),
    ] {
        assert_eq!(of(&header), Err(told), "{header}");
    }
    assert_eq!(is_a_file(b"a: \xff"), Err(HEADER_TEXT));
}

#[test]
fn a_file_has_a_size_of_its_own_in_a_form() {
    let of = |bytes: usize, end: &str| {
        let body = format!("{}{end}", part(NAMED, &"a".repeat(bytes)));
        content(KIND, body.as_bytes()).map(<[u8]>::len)
    };
    assert_eq!(of(MOST_FILE, "--b--"), Ok(MOST_FILE));
    assert_eq!(of(MOST_FILE + 1, "--b--"), Err(LARGE));
    assert_eq!(of(MOST_FILE + 1, ""), Err(LARGE));
    assert_eq!(of(1, ""), Err(BROKEN));
}

#[test]
fn a_form_is_read_to_its_sets() {
    let body = format!(
        "{}--b--\r\n",
        part(NAMED, "Product Line,Set Name\r\nMagic,A")
    );
    let file = read(KIND, body.as_bytes(), Kept::here()).unwrap();
    assert_eq!(named(&file), [("Magic", "A", 1)]);
}
