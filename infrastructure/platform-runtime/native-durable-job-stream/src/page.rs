use crate::{EventPageSource, FrameSink, Replay, ReplayDecision};

pub struct ReplayEvent<'a> {
    pub sequence: u64,
    /// Server-owned event name, not request or event payload text.
    pub name: &'a str,
    /// Compact, single-line JSON encoded by the owning context.
    pub json: &'a str,
    pub terminal: bool,
}

#[derive(Debug, Eq, PartialEq)]
pub enum PageOutcome {
    /// No new event; the caller can check the current terminal state and wait.
    Idle,
    /// Continue catch-up immediately with the same budget.
    Continue,
    /// A terminal event, sync-required frame, or cancellation ended the response.
    Close,
}

impl Replay {
    /// Cancellation and an absent snapshot are distinct: only absence falls
    /// back to the saved event. Advance the cursor only after a successful write.
    pub(crate) async fn write_page<E: Send>(
        &mut self,
        events: &[ReplayEvent<'_>],
        source: &mut impl EventPageSource<Error = E>,
        sink: &mut impl FrameSink<E>,
    ) -> Result<PageOutcome, E> {
        let page_end = events.last().map(|event| event.sequence);
        let mut wrote_event = false;
        for event in events {
            if source.cancelled() {
                return Ok(PageOutcome::Close);
            }
            match self.decide(
                event.sequence,
                event.name,
                event.json,
                page_end,
                source.supports_snapshot(),
            ) {
                ReplayDecision::Skip => continue,
                ReplayDecision::TrySnapshot { resume_after } => {
                    let snapshot = source.load_snapshot().await?;
                    if source.cancelled() {
                        return Ok(PageOutcome::Close);
                    }
                    if let Some(snapshot) = snapshot {
                        let snapshot = snapshot.json;
                        let json = format!(
                            r#"{{"kind":"sync.required","reason":"replay-backpressure","snapshot":{snapshot}}}"#
                        );
                        sink.write(frame(resume_after, "sync.required", &json))
                            .await?;
                        return Ok(PageOutcome::Close);
                    }
                }
                ReplayDecision::Emit => {}
            }
            sink.write(frame(event.sequence, event.name, event.json))
                .await?;
            self.record_emitted(event.sequence, event.name, event.json);
            wrote_event = true;
            if event.terminal {
                return Ok(PageOutcome::Close);
            }
        }
        Ok(if wrote_event {
            PageOutcome::Continue
        } else {
            PageOutcome::Idle
        })
    }
}

fn frame(sequence: u64, name: &str, json: &str) -> String {
    format!("id: {sequence}\nevent: {name}\ndata: {json}\n\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{JobEvent, JobSnapshot};
    use std::task::{Context, Poll, Waker};
    use std::time::Duration;

    struct Snapshot {
        value: Option<&'static str>,
        reads: usize,
    }

    impl EventPageSource for Snapshot {
        type Error = &'static str;

        fn cancelled(&self) -> bool {
            false
        }
        fn supports_snapshot(&self) -> bool {
            true
        }
        fn checks_terminal_snapshot(&self) -> bool {
            false
        }
        async fn load_events(&mut self, _: u64) -> Result<Vec<JobEvent>, Self::Error> {
            panic!("page is already loaded");
        }
        async fn load_snapshot(&mut self) -> Result<Option<JobSnapshot>, Self::Error> {
            self.reads += 1;
            Ok(self.value.map(|json| JobSnapshot {
                json: json.to_owned(),
                terminal: false,
            }))
        }
        async fn wait(&mut self, _: u64, _: Duration) -> Result<(), Self::Error> {
            panic!("page does not wait");
        }
    }

    fn ready<T>(future: impl Future<Output = T>) -> T {
        match std::pin::pin!(future).poll(&mut Context::from_waker(Waker::noop())) {
            Poll::Ready(result) => result,
            Poll::Pending => panic!("fixture callbacks are immediately ready"),
        }
    }

    #[test]
    fn probes_before_terminal_emit_and_closes_without_later_events() {
        let page = [
            ReplayEvent {
                sequence: 2,
                name: "status",
                json: r#""running""#,
                terminal: false,
            },
            ReplayEvent {
                sequence: 3,
                name: "status",
                json: r#""completed""#,
                terminal: true,
            },
            ReplayEvent {
                sequence: 4,
                name: "status",
                json: r#""unreachable""#,
                terminal: false,
            },
        ];
        for snapshot in [None, Some(r#""current""#)] {
            let mut replay = Replay::new(1, Some(1), None);
            let mut frames = Vec::new();
            let mut source = Snapshot {
                value: snapshot,
                reads: 0,
            };
            let result = ready(replay.write_page(&page, &mut source, &mut |frame| {
                frames.push(frame);
                std::future::ready(Ok(()))
            }));
            assert_eq!(result, Ok(PageOutcome::Close));
            assert_eq!(source.reads, 1);
            assert_eq!(frames.len(), 2);
            assert_eq!(frames[0], "id: 2\nevent: status\ndata: \"running\"\n\n");
            if snapshot.is_some() {
                assert_eq!(
                    frames[1],
                    "id: 4\nevent: sync.required\ndata: {\"kind\":\"sync.required\",\"reason\":\"replay-backpressure\",\"snapshot\":\"current\"}\n\n"
                );
                assert_eq!(replay.after_sequence(), 2);
            } else {
                assert_eq!(frames[1], "id: 3\nevent: status\ndata: \"completed\"\n\n");
                assert_eq!(replay.after_sequence(), 3);
            }
        }
    }

    #[test]
    fn failed_sink_does_not_advance_the_resume_cursor() {
        let mut replay = Replay::new(1, Some(1), None);
        let event = ReplayEvent {
            sequence: 2,
            name: "status",
            json: "null",
            terminal: false,
        };
        let mut source = Snapshot {
            value: None,
            reads: 0,
        };
        let result = ready(replay.write_page(&[event], &mut source, &mut |_| {
            std::future::ready(Err("sink disconnected"))
        }));
        assert_eq!(result, Err("sink disconnected"));
        assert_eq!(source.reads, 0);
        assert_eq!(replay.after_sequence(), 1);
    }
}
