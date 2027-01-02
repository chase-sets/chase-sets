//! Has pictures made by `chase-sets-catalog-picture-maker`, a program of its own, so that whatever a
//! picture does to the library that decodes it ends with that process. Its protocol is told where the
//! program is.
//!
//! One picture of this process is worked on at a time, whichever context asks, as in the TypeScript API's
//! `image-work-line.ts`: a large one takes most of the memory a process has beside its own.

use serde_json::Value;
use std::{path::PathBuf, process::Stdio, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    process::Command,
    sync::Mutex,
    time::timeout,
};

/// The most that is made of one picture.
const MOST: u64 = 32 << 20;

/// Whose turn it is, in the order they asked.
static TURN: Mutex<()> = Mutex::const_new(());

/// The program, and the libvips that sharp ships with.
#[derive(Debug, Clone)]
pub struct Maker {
    program: PathBuf,
    library: PathBuf,
}

/// Why nothing was made. Another try may do better.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Miss {
    /// The program did not start, or did not say what it made.
    Unmade,
    /// It did not end in time.
    Slow,
}

impl Maker {
    /// None for a path that is not whole.
    pub fn new(program: PathBuf, library: PathBuf) -> Option<Self> {
        let is_usable = program.is_absolute() && library.is_absolute();
        is_usable.then_some(Self { program, library })
    }

    /// What the program says of this picture, which has to end `within` this time of its turn.
    pub async fn ask(&self, asked: &Value, body: &[u8], within: Duration) -> Result<Vec<u8>, Miss> {
        let _turn = TURN.lock().await;
        let made = timeout(within, self.process(asked, body)).await;
        made.map_err(|_| Miss::Slow)?.ok_or(Miss::Unmade)
    }

    /// The program is given nothing but the picture, and ends with this future.
    async fn process(&self, asked: &Value, body: &[u8]) -> Option<Vec<u8>> {
        let mut child = Command::new(&self.program)
            .arg(&self.library)
            .env_clear()
            .current_dir("/")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .ok()?;
        let (mut input, output) = child.stdin.take().zip(child.stdout.take())?;
        let asked = format!("{asked}\n");
        let give = async move {
            // It may refuse the picture before it has all of it.
            let _ = input.write_all(asked.as_bytes()).await;
            let _ = input.write_all(body).await;
            let _ = input.shutdown().await;
        };
        let take = async move {
            let mut made = Vec::new();
            let read = output.take(MOST + 1).read_to_end(&mut made).await;
            read.ok().map(|_| made)
        };
        let ((), made) = tokio::join!(give, take);
        let made = made.filter(|made| made.len() as u64 <= MOST)?;
        let ended = child.wait().await.ok()?;
        ended.success().then_some(made)
    }
}

/// The line the program begins with, and the bytes after it.
pub fn said(made: &[u8]) -> Option<(Value, &[u8])> {
    let at = made.iter().position(|byte| *byte == b'\n')?;
    let line = serde_json::from_slice(&made[..at]).ok()?;
    Some((line, &made[at + 1..]))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_maker_is_named_by_whole_paths() {
        let here = std::env::temp_dir();
        assert!(Maker::new(here.clone(), here.clone()).is_some());
        assert!(Maker::new("maker".into(), here.clone()).is_none());
        assert!(Maker::new(here, "libvips.so".into()).is_none());
    }

    #[test]
    fn what_was_made_comes_after_one_line() {
        let (line, rest) = said(b"{\"jpeg\":[1,2,3]}\n\n\xffb").unwrap();
        assert_eq!(
            (line, rest),
            (json!({ "jpeg": [1, 2, 3] }), &b"\n\xffb"[..])
        );
        assert_eq!(said(b"{}"), None);
        assert_eq!(said(b"{\n{}\n"), None);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn a_program_is_given_the_picture_and_answers_in_time_in_its_turn() {
        let of = |program: &str, library: &str| Maker::new(program.into(), library.into()).unwrap();
        // Nothing here takes this long, also where many tests run beside it.
        let long = Duration::from_secs(20);
        let asked = json!({ "encoded": true });
        // It says again what it is given.
        let echo = of("/bin/cat", "/dev/stdin");
        let told = echo.ask(&asked, b"picture", long).await.unwrap();
        assert_eq!(said(&told), Some((asked.clone(), &b"picture"[..])));
        for none in [of("/bin/cat", "/nothing/here"), of("/nothing/here", "/")] {
            let none = none.ask(&asked, b"picture", long).await;
            assert_eq!(none, Err(Miss::Unmade));
        }
        // One that says nothing is stopped by the time, and one that says too much by its length.
        let script = std::env::temp_dir().join(format!("says-nothing-{}", std::process::id()));
        std::fs::write(&script, "exec /bin/sleep 60\n").unwrap();
        let silent = of("/bin/sh", script.to_str().unwrap());
        let slow = silent.ask(&asked, b"", Duration::from_millis(50)).await;
        std::fs::remove_file(&script).unwrap();
        assert_eq!(slow, Err(Miss::Slow));
        let endless = of("/bin/cat", "/dev/zero");
        assert_eq!(endless.ask(&asked, b"", long).await, Err(Miss::Unmade));
        let turn = TURN.lock().await;
        let waits = timeout(
            Duration::from_millis(200),
            echo.ask(&asked, b"", Duration::ZERO),
        )
        .await;
        assert!(waits.is_err());
        drop(turn);
        assert!(echo.ask(&asked, b"", long).await.is_ok());
    }
}
