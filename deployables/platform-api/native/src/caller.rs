//! A caller's connection, which ends once the caller closes its side of it.
//!
//! Corten takes a closed side for a caller that still reads, so a quiet relayed stream would keep
//! its place among that caller's streams for up to a minute after the caller had gone. Node's server
//! ends the request at once, and so does the proxy in front of either.

use std::{
    convert::Infallible,
    future::{Ready, ready},
    io,
    pin::Pin,
    task::{Context, Poll},
};
use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};

<<<<<<< trial/api-files-queue
/// How many bytes the kernel keeps for a caller who does not take them. It doubles this for its own use.
/// Left alone it goes up to 4 MiB for one connection, which count towards the container's memory, so a few
/// dozen callers who stop reading a large answer would end the whole host.
#[cfg(unix)]
const UNTAKEN: usize = 64 * 1024;

/// Bounds what the kernel keeps for each connection of a listener, which inherits it.
#[cfg(unix)]
pub fn bound(listener: &impl std::os::fd::AsFd) -> io::Result<()> {
    Ok(rustix::net::sockopt::set_socket_send_buffer_size(
        listener, UNTAKEN,
    )?)
=======
/// How many bytes the system keeps of what one side of a connection has not taken yet, in either direction.
/// Linux doubles it for its own use. Left alone it keeps up to some MiB, and they are of the container's
/// memory. The caller is another pod of the cluster, so little is enough to keep it busy.
pub const KEPT: usize = 16 * 1024;

/// Bounds what the system keeps for each connection of a listener, which inherits it.
#[cfg(unix)]
pub fn bound(listener: &impl std::os::fd::AsFd) -> io::Result<()> {
    use rustix::net::sockopt::{set_socket_recv_buffer_size, set_socket_send_buffer_size};
    set_socket_send_buffer_size(listener, KEPT)?;
    set_socket_recv_buffer_size(listener, KEPT)?;
    Ok(())
>>>>>>> codex/native-answer-room
}

pub struct Caller<Io>(Io);

/// The step [`corten::serve_wrapped`] takes on each connection.
pub fn caller<Io>(io: Io) -> Ready<Result<Caller<Io>, Infallible>> {
    ready(Ok(Caller(io)))
}

impl<Io: AsyncRead + Unpin> AsyncRead for Caller<Io> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<io::Result<()>> {
        let (held, room) = (buf.filled().len(), buf.remaining());
        let read = Pin::new(&mut self.0).poll_read(cx, buf);
        if matches!(read, Poll::Ready(Ok(()))) && room > 0 && buf.filled().len() == held {
            return Poll::Ready(Err(io::ErrorKind::ConnectionReset.into()));
        }
        read
    }
}

impl<Io: AsyncWrite + Unpin> AsyncWrite for Caller<Io> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        bytes: &[u8],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write(cx, bytes)
    }

    fn poll_write_vectored(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        pieces: &[io::IoSlice<'_>],
    ) -> Poll<io::Result<usize>> {
        Pin::new(&mut self.0).poll_write_vectored(cx, pieces)
    }

    fn is_write_vectored(&self) -> bool {
        self.0.is_write_vectored()
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<io::Result<()>> {
        Pin::new(&mut self.0).poll_shutdown(cx)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, duplex};

    #[tokio::test]
    async fn a_closed_side_ends_the_connection_and_an_empty_buffer_does_not() {
        let (mut client, server) = duplex(64);
        let mut server = Caller(server);
        client.write_all(b"GET").await.unwrap();
        let mut read = [0; 8];
        assert_eq!(server.read(&mut read).await.unwrap(), 3);
        assert_eq!(server.read(&mut []).await.unwrap(), 0);
        server.write_all(b"200").await.unwrap();
        assert_eq!(client.read(&mut read).await.unwrap(), 3);
        client.shutdown().await.unwrap();
        assert_eq!(
            server.read(&mut read).await.unwrap_err().kind(),
            io::ErrorKind::ConnectionReset
        );
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn the_kernel_keeps_little_for_a_caller_who_takes_nothing() {
        use tokio::net::{TcpListener, TcpStream};
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        bound(&listener).unwrap();
        let _reads_nothing = TcpStream::connect(listener.local_addr().unwrap())
            .await
            .unwrap();
        let (taken, _) = listener.accept().await.unwrap();
        let kept = rustix::net::sockopt::socket_send_buffer_size(&taken).unwrap();
        assert_eq!(kept, 2 * UNTAKEN);
    }
}
