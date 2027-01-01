//! One subscription's projection without its type. Everything past the generic
//! entry points takes a `Member`, so the drain, the ledger, recovery and retry
//! are compiled once, here, instead of once per projection and verb in the
//! host that serves them all; only a projection's own handler and the thin entry
//! points are compiled per projection.
use super::{Error, Handler, Projection, Terminals, steps::Steps};
use crate::{Fact, Replay, pass::Transactions, recovery::Reset};
use std::{future::Future, pin::Pin};

/// A future built where it is returned. An async body is otherwise compiled in
/// every crate that awaits it, so each entry point's body is boxed here.
pub(super) type Boxed<'a, T> = Pin<Box<dyn Future<Output = Result<T, Error>> + 'a>>;

/// A projection's handlers behind a vtable.
trait Handles {
    fn apply<'a>(&'a self, handler: &'a mut Handler<'_>, event: &'a Fact) -> Boxed<'a, ()>;
    fn leaves(&self, event: &Fact, next: &Fact) -> bool;
    fn after_rollback<'a>(&'a self, steps: &'a mut Steps<'_>, event: &'a Fact) -> Boxed<'a, ()>;
    fn reset<'a>(&'a self, handler: &'a mut Handler<'_>) -> Boxed<'a, ()>;
}

impl<P: Projection> Handles for P {
    fn apply<'a>(&'a self, handler: &'a mut Handler<'_>, event: &'a Fact) -> Boxed<'a, ()> {
        Box::pin(Projection::apply(self, handler, event))
    }
    fn leaves(&self, event: &Fact, next: &Fact) -> bool {
        Projection::leaves(self, event, next)
    }
    fn after_rollback<'a>(&'a self, steps: &'a mut Steps<'_>, event: &'a Fact) -> Boxed<'a, ()> {
        Box::pin(Projection::after_rollback(self, steps, event))
    }
    fn reset<'a>(&'a self, handler: &'a mut Handler<'_>) -> Boxed<'a, ()> {
        Box::pin(Projection::reset(self, handler))
    }
}

/// A projection's constants and handlers, opaque outside this runner.
#[derive(Clone, Copy)]
pub struct Member<'a> {
    pub(crate) replay: Replay,
    pub(crate) reset: Option<Reset>,
    pub(crate) stream_prefixes: &'static [&'static str],
    pub(crate) unhandled: &'static [&'static str],
    pub(super) reaction: bool,
    pub(super) signals: bool,
    asks: bool,
    pub(super) only_reads: bool,
    pub(crate) independent: bool,
    pub(super) across_streams: bool,
    pub(super) terminals: Terminals,
    handlers: &'a dyn Handles,
}

impl<'a> Member<'a> {
    pub(super) fn of<P: Projection>(projection: &'a P) -> Self {
        Self {
            replay: P::REPLAY,
            reset: P::RESET,
            stream_prefixes: P::STREAM_PREFIXES,
            unhandled: P::UNHANDLED,
            reaction: P::REACTION,
            signals: P::SIGNALS,
            asks: P::ASKS,
            only_reads: P::ONLY_READS,
            independent: false,
            across_streams: P::LEAVES_ACROSS_STREAMS,
            terminals: P::TERMINALS,
            handlers: projection,
        }
    }

    /// Which events of a page this projection applies in one transaction.
    pub(crate) fn transactions(&self) -> Transactions {
        match (self.asks, self.only_reads) {
            (true, _) => Transactions::Event,
            (_, true) => Transactions::Output,
            _ => Transactions::Page,
        }
    }

    /// One of a group of several, whose sources may be independent of each other.
    pub(super) fn of_group<P: Projection>(projection: &'a P) -> Self {
        Self {
            independent: P::INDEPENDENT,
            ..Self::of(projection)
        }
    }

    pub(super) async fn apply(&self, handler: &mut Handler<'_>, event: &Fact) -> Result<(), Error> {
        self.handlers.apply(handler, event).await
    }

    /// Whether the event's handler may leave work to the next (`Projection::leaves`).
    /// One that appends has nothing it may skip, and a cascade is refused as it ends.
    pub(super) fn leaves(&self, event: &Fact, next: &Fact) -> bool {
        !self.reaction && !self.signals && self.handlers.leaves(event, next)
    }

    /// What the event's handler deferred (`Projection::after_rollback`).
    pub(super) async fn after_rollback(
        &self,
        steps: &mut Steps<'_>,
        event: &Fact,
    ) -> Result<(), Error> {
        self.handlers.after_rollback(steps, event).await
    }

    /// The group's own reset of its read model (`Projection::reset`).
    pub(super) async fn reset(&self, handler: &mut Handler<'_>) -> Result<(), Error> {
        self.handlers.reset(handler).await
    }
}
