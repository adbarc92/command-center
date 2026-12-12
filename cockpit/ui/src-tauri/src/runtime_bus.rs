//! Thin internal event bus for Rust-side runtime lifecycle events.
//!
//! Producers (such as [`crate::agent_host::Channels`]) publish [`RuntimeEvent`]s after releasing
//! their own locks, and [`RuntimeBus::publish`] clones the subscriber list before invoking
//! callbacks so subscribers can inspect runtime state or re-subscribe without deadlocking.

use std::sync::{Arc, RwLock};

use crate::agent_host::channels::ChatStatus;

/// A runtime lifecycle event published across Rust subsystems.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum RuntimeEvent {
    ChatOpened {
        channel_id: String,
        session_id: String,
    },
    ChatStatusChanged {
        channel_id: String,
        session_id: String,
        status: ChatStatus,
    },
    ChatClosed {
        channel_id: String,
        session_id: String,
    },
    TurnCompleted {
        channel_id: String,
        session_id: String,
    },
    /// PLAN USAGE (C7b): a chat on the operator's own login was told that a plan window changed
    /// state. It carries no usage figures.
    PlanRateLimit {
        /// `five_hour`, `seven_day` and so on; none when the agent did not say.
        window: Option<String>,
        /// The window now refuses requests.
        rejected: bool,
        /// When the window resets, in Unix seconds.
        resets_at_s: Option<u64>,
    },
}

type Subscriber = Arc<dyn Fn(&RuntimeEvent) + Send + Sync + 'static>;

/// Thread-safe publish/subscribe bus managed by Tauri (`Arc<RuntimeBus>`).
#[derive(Default)]
pub struct RuntimeBus {
    subscribers: RwLock<Vec<Subscriber>>,
}

impl RuntimeBus {
    pub fn new() -> Arc<Self> {
        Arc::new(Self::default())
    }

    /// Register a callback invoked synchronously for every subsequent [`Self::publish`].
    pub fn subscribe(&self, handler: impl Fn(&RuntimeEvent) + Send + Sync + 'static) {
        let mut subscribers = self.subscribers.write().unwrap_or_else(|e| e.into_inner());
        subscribers.push(Arc::new(handler));
    }

    /// Publish `event` to every registered subscriber without holding the bus lock during
    /// subscriber execution.
    pub fn publish(&self, event: &RuntimeEvent) {
        let subscribers: Vec<Subscriber> = self
            .subscribers
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        for subscriber in subscribers {
            subscriber(event);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::Mutex;

    #[test]
    fn publishes_events_to_all_subscribers_in_order() {
        let bus = RuntimeBus::new();
        let seen_a = Arc::new(Mutex::new(Vec::new()));
        let seen_b = Arc::new(Mutex::new(Vec::new()));
        {
            let a = Arc::clone(&seen_a);
            bus.subscribe(move |e| a.lock().unwrap().push(e.clone()));
        }
        {
            let b = Arc::clone(&seen_b);
            bus.subscribe(move |e| b.lock().unwrap().push(e.clone()));
        }

        let opened = RuntimeEvent::ChatOpened {
            channel_id: "c1".into(),
            session_id: "s1".into(),
        };
        let status = RuntimeEvent::ChatStatusChanged {
            channel_id: "c1".into(),
            session_id: "s1".into(),
            status: ChatStatus::Running,
        };
        let completed = RuntimeEvent::TurnCompleted {
            channel_id: "c1".into(),
            session_id: "s1".into(),
        };
        let closed = RuntimeEvent::ChatClosed {
            channel_id: "c1".into(),
            session_id: "s1".into(),
        };
        for ev in [&opened, &status, &completed, &closed] {
            bus.publish(ev);
        }

        let expected = vec![opened, status, completed, closed];
        assert_eq!(*seen_a.lock().unwrap(), expected);
        assert_eq!(*seen_b.lock().unwrap(), expected);
    }

    #[test]
    fn subscriber_may_subscribe_reentrantly_without_deadlocking() {
        let bus = RuntimeBus::new();
        let bus_clone = Arc::clone(&bus);
        let nested = Arc::new(Mutex::new(Vec::new()));
        let nested_seen = Arc::clone(&nested);
        bus.subscribe(move |ev| {
            if matches!(ev, RuntimeEvent::ChatOpened { .. }) {
                let target = Arc::clone(&nested_seen);
                bus_clone.subscribe(move |e| target.lock().unwrap().push(e.clone()));
            }
        });

        bus.publish(&RuntimeEvent::ChatOpened {
            channel_id: "c1".into(),
            session_id: "s1".into(),
        });
        let closed = RuntimeEvent::ChatClosed {
            channel_id: "c1".into(),
            session_id: "s1".into(),
        };
        bus.publish(&closed);
        assert_eq!(*nested.lock().unwrap(), vec![closed]);
    }
}
