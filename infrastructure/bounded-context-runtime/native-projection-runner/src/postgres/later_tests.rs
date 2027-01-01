use super::*;
use tokio_postgres::types::Json;

const TYPES: [Type; 3] = [Type::TEXT, Type::INT8, Type::JSONB];

#[test]
fn a_value_goes_out_as_it_would_have_by_itself() {
    let json = Json(serde_json::json!({"a": 1}));
    let text: Option<&str> = None;
    let values: [&(dyn ToSql + Sync); 3] = [&text, &7i64, &json];
    let encoded = encoded(&TYPES, &values).unwrap();
    for ((ty, value), encoded) in TYPES.iter().zip(values).zip(&encoded) {
        let (mut own, mut later) = (bytes::BytesMut::new(), bytes::BytesMut::new());
        let nulls = [
            value.to_sql_checked(ty, &mut own).unwrap(),
            encoded.to_sql_checked(ty, &mut later).unwrap(),
        ];
        let nulls = nulls.map(|null| matches!(null, IsNull::Yes));
        assert_eq!((nulls[0], own), (nulls[1], later), "{ty}");
    }
}

#[test]
fn a_value_that_does_not_fit_is_refused_when_it_is_written() {
    assert_eq!(encoded(&TYPES[..1], &[&7i64]).err(), Some(Error::Database));
    assert_eq!(encoded(&TYPES[..1], &[]).err(), Some(Error::State));
}

#[test]
fn a_value_is_not_shown() {
    let encoded = encoded(&TYPES[..1], &[&"private"]).unwrap();
    assert_eq!(format!("{encoded:?}"), "[Encoded(..)]");
}
