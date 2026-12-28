//! Discovery's search embeddings: the worker's scheduled job that sends each new or
//! changed item's text to Voyage and stores the vector it answers with.
#[cfg(feature = "native-postgres")]
pub mod postgres;
#[cfg(test)]
mod tests;

/// A vector as PostgreSQL reads one, each number written as JavaScript writes it
/// (`halfVectorLiteral`).
pub fn literal(vector: &[f64]) -> String {
    let mut text = String::with_capacity(vector.len() * 24 + 2);
    let mut number = ryu_js::Buffer::new();
    text.push('[');
    for (at, value) in vector.iter().enumerate() {
        if at > 0 {
            text.push(',');
        }
        text.push_str(number.format(*value));
    }
    text.push(']');
    text
}
