//! Makes the sizes of one picture of the Catalog or of one photo of a seller's listing, or draws
//! a picture that shows what happened to an order anew. It does so in a process of its own, so
//! that whatever a picture does to the library that decodes it ends with this process. It asks
//! nobody for anything: the picture comes on its input and what it was made into goes to its
//! output.
//!
//! The first line of the input is JSON: whether the picture is `encoded` as Catalog keeps it
//! already, the `corner` radius of its card as a part of its width or null, and the hashes of
//! the pictures its Item has `held`. The picture follows. The first line of the output is JSON
//! too, and is `{"error"}` in the words of the incumbent, `{"held"}` with the hash of a source
//! that is not made again, or what the bytes after it are.
//!
//! For a listing's photo the first line is `{"listing"}` with the most pixels it may have. The
//! output then begins with the largest copy that is kept, and its sizes follow. With `{"jpeg"}` and
//! the same number that copy comes back as a JPEG, whose width, height and length the line says.
//!
//! With `{"evidence"}` and the type of a picture, and with the most `pixels` and `bytes` it may
//! have, the picture comes back in the same type with nothing of the file it came in. The line says
//! its width, height and length, or is `{"refused"}` with the incumbent's word for why not.
#[cfg(unix)]
mod evidence;
#[cfg(unix)]
mod limits;
#[cfg(unix)]
mod listing;
#[cfg(unix)]
mod picture;
#[cfg(unix)]
mod vips;

#[cfg(unix)]
fn main() -> std::process::ExitCode {
    use std::process::ExitCode;
    let Some(library) = std::env::args().nth(1) else {
        return ExitCode::from(2);
    };
    if !limits::set() {
        return ExitCode::from(2);
    }
    match picture::serve(&library, std::io::stdin().lock(), std::io::stdout().lock()) {
        Ok(()) => ExitCode::SUCCESS,
        Err(_) => ExitCode::FAILURE,
    }
}

#[cfg(not(unix))]
fn main() {
    std::process::exit(2);
}
