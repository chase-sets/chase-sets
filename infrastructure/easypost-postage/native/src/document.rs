//! The document of a label, from where EasyPost keeps them (`readLabelDocument`).

use crate::{EasyPost, Error, LIMIT};
use reqwest::{Response, Url};

/// The largest one that is read.
pub const LARGEST: usize = 5 * 1024 * 1024;

/// A document that EasyPost has begun to send.
pub struct Document {
    reply: Response,
    /// The most it is: what its sender says, or the most one may be.
    pub most: usize,
}

impl EasyPost {
    /// Begins to read a stored file. Nothing is bought, no key is sent, and it is read from nowhere but
    /// where EasyPost keeps its files.
    pub async fn document(&self, url: &str) -> Result<Document, Error> {
        let url = self.kept_at(url).ok_or(Error::Unreadable)?;
        let sent = self.client.get(url).timeout(LIMIT).send();
        let reply = sent.await.map_err(|_| Error::Unreachable)?;
        if !reply.status().is_success() {
            return Err(Error::Refused(reply.status().as_u16()));
        }
        let most = match reply.content_length() {
            Some(length) => usize::try_from(length).map_err(|_| Error::Unreadable)?,
            None => LARGEST,
        };
        if most > LARGEST {
            return Err(Error::Unreadable);
        }
        Ok(Document { reply, most })
    }

    /// `easyPostLabelDocumentLocation`. A stand-in for EasyPost on this machine keeps the files too.
    fn kept_at(&self, url: &str) -> Option<Url> {
        let url = location(url)?;
        let base = Url::parse(&self.base).ok()?;
        if base.scheme() == "https" {
            return Some(url);
        }
        base.join(url.path()).ok()
    }
}

/// The address of a file that EasyPost keeps, if it is one.
fn location(url: &str) -> Option<Url> {
    let url = Url::parse(url).ok()?;
    let is_plain = url.scheme() == "https"
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none();
    let host = url.host_str()?.strip_prefix("easypost-files.s3")?;
    let region = host.strip_suffix(".amazonaws.com")?;
    let is_region = |name: &str| {
        let is_in = |byte: u8| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-';
        !name.is_empty() && name.bytes().all(is_in)
    };
    let is_its_own = region.is_empty() || region.strip_prefix(['.', '-']).is_some_and(is_region);
    (is_plain && is_its_own).then_some(url)
}

impl Document {
    /// All of it. None of it is told when it does not come in time or is longer than its sender said.
    pub async fn read(mut self) -> Result<Vec<u8>, Error> {
        let mut bytes = Vec::with_capacity(self.most);
        while let Some(part) = self.reply.chunk().await.map_err(|_| Error::Unreachable)? {
            if bytes.len() + part.len() > self.most {
                return Err(Error::Unreadable);
            }
            bytes.extend_from_slice(&part);
        }
        Ok(bytes)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_document_is_read_from_the_file_host_alone() {
        for right in [
            "https://easypost-files.s3.amazonaws.com/files/a.png",
            "https://easypost-files.s3-us-west-2.amazonaws.com/files/a.png",
            "https://easypost-files.s3.us-west-2.amazonaws.com:443/files/a.pdf",
        ] {
            assert!(location(right).is_some(), "{right}");
        }
        for wrong in [
            "",
            "files/a.png",
            "http://easypost-files.s3.amazonaws.com/a",
            "https://easypost-files.s3.amazonaws.com:8443/a",
            "https://user@easypost-files.s3.amazonaws.com/a",
            "https://:word@easypost-files.s3.amazonaws.com/a",
            "https://easypost-files.s3.amazonaws.com.example.test/a",
            "https://easypost-files.s3.us-west-2.example.amazonaws.com/a",
            "https://easypost-files.s3x.amazonaws.com/a",
            "https://easypost-files.s3..amazonaws.com/a",
            "https://other.s3.amazonaws.com/easypost-files.s3.amazonaws.com",
            "https://169.254.169.254/a",
        ] {
            assert!(location(wrong).is_none(), "{wrong}");
        }
    }
}
