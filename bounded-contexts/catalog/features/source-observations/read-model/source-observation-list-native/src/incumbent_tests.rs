//! Pins the TypeScript picture-host policy mirrored by `detail`.

const PICTURE_HOSTS: &str = include_str!("../../../../api/providers/picture-hosts.ts");

fn hash(text: &str) -> u64 {
    text.bytes().fold(0xcbf2_9ce4_8422_2325, |hash, byte| {
        (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3)
    })
}

#[test]
fn picture_host_policy_is_pinned() {
    let from = "const PICTURE_HOSTS";
    let to = "/** Asks for a picture";
    let source = PICTURE_HOSTS.replace('\r', "");
    let (_, rest) = source.split_once(from).unwrap();
    let part = &rest[..rest.find(to).unwrap()];
    assert_eq!(hash(part), 0x430c_7988_4c65_59ea);
    assert!(source.contains("function isKnownPictureUrl"));
    assert!(source.contains("function knownPictureUrl"));
}
