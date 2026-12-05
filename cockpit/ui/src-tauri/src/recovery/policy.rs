//! What to do when the main window's page dies: pure, so that it can be tested. `windows.rs` feeds
//! it what happens and does what it says.

use std::collections::VecDeque;
use std::time::{Duration, Instant};

/// How long each recovery in a row waits first. The failure after the last of them gives up.
const BACK_OFF: [Duration; 5] = [
    Duration::ZERO,
    Duration::from_secs(1),
    Duration::from_secs(2),
    Duration::from_secs(4),
    Duration::from_secs(8),
];
/// Failures this close together are in a row.
const IN_A_ROW: Duration = Duration::from_secs(120);
/// How long a page may take to appear after a reload, or in a new window.
const LOAD_LIMIT: Duration = Duration::from_secs(20);
/// Being told again this soon that the page does not respond means that it has not come round.
/// WebView2 repeats it every few seconds; a page that is merely busy is left alone.
const STILL_STUCK: Duration = Duration::from_secs(30);

/// What happened.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Event {
    /// The page's own process ended; the web view can load it again.
    PageEnded,
    /// The page's process does not respond.
    PageStuck,
    /// The web view is unusable: its browser process ended, or it could not be made.
    ViewLost,
    /// A page has loaded.
    Loaded,
    /// The operator has asked for the window, and this is whether its web view is unusable.
    Wanted { lost: bool },
}

/// What to do.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    Reload,
    /// Replace the window by one with a new web view.
    Recreate,
    /// Tell the operator, and wait to be asked.
    GiveUp,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Remedy {
    Reload,
    Recreate,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Up { stuck: Option<Instant> },
    Waiting { until: Instant, remedy: Remedy },
    Loading { until: Instant },
    GivenUp,
}

#[derive(Debug)]
pub struct Policy {
    state: State,
    failures: VecDeque<Instant>,
}

impl Policy {
    /// The app's first page is loading, or has loaded.
    pub fn new() -> Self {
        Self {
            state: State::Up { stuck: None },
            failures: VecDeque::new(),
        }
    }

    /// `event` is about the newest page. One from a page that has been replaced must not be passed.
    pub fn on_event(&mut self, event: Event, now: Instant) -> Option<Action> {
        match (event, self.state) {
            (Event::Wanted { .. }, State::GivenUp) => {
                self.failures.clear();
                self.fail(Remedy::Recreate, now)
            }
            (Event::Wanted { .. }, State::Waiting { remedy, .. }) => {
                self.state = State::Waiting { until: now, remedy };
                None
            }
            (Event::Wanted { lost: true }, State::Up { .. }) => self.fail(Remedy::Recreate, now),
            (Event::Loaded, State::Loading { .. }) => {
                self.state = State::Up { stuck: None };
                None
            }
            (Event::PageEnded, State::Up { .. } | State::Loading { .. }) => {
                self.fail(Remedy::Reload, now)
            }
            (Event::ViewLost, State::Up { .. } | State::Loading { .. }) => {
                self.fail(Remedy::Recreate, now)
            }
            // Reloading is no longer enough. It is the same failure: the wait stays as it was.
            (Event::ViewLost, State::Waiting { until, .. }) => {
                self.state = State::Waiting {
                    until,
                    remedy: Remedy::Recreate,
                };
                None
            }
            // Loading it again is of no use: the process that would do it is the stuck one.
            (Event::PageStuck, State::Up { stuck: Some(since) })
                if now.saturating_duration_since(since) < STILL_STUCK =>
            {
                self.fail(Remedy::Recreate, now)
            }
            (Event::PageStuck, State::Up { .. }) => {
                self.state = State::Up { stuck: Some(now) };
                None
            }
            _ => None,
        }
    }

    /// When `on_time` has to be called, if nothing else happens before.
    pub fn deadline(&self) -> Option<Instant> {
        match self.state {
            State::Waiting { until, .. } | State::Loading { until } => Some(until),
            State::Up { .. } | State::GivenUp => None,
        }
    }

    pub fn on_time(&mut self, now: Instant) -> Option<Action> {
        match self.state {
            State::Waiting { until, remedy } if now >= until => {
                self.state = State::Loading {
                    until: now + LOAD_LIMIT,
                };
                Some(match remedy {
                    Remedy::Reload => Action::Reload,
                    Remedy::Recreate => Action::Recreate,
                })
            }
            // Whatever was tried, no page came of it.
            State::Loading { until } if now >= until => self.fail(Remedy::Recreate, now),
            _ => None,
        }
    }

    fn fail(&mut self, remedy: Remedy, now: Instant) -> Option<Action> {
        self.failures
            .retain(|at| now.saturating_duration_since(*at) < IN_A_ROW);
        self.failures.push_back(now);
        match BACK_OFF.get(self.failures.len() - 1) {
            Some(wait) => {
                self.state = State::Waiting {
                    until: now + *wait,
                    remedy,
                };
                None
            }
            None => {
                self.state = State::GivenUp;
                Some(Action::GiveUp)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MS: Duration = Duration::from_millis(1);

    /// A policy and its clock.
    struct Run {
        policy: Policy,
        now: Instant,
    }

    impl Run {
        fn new() -> Self {
            Self {
                policy: Policy::new(),
                now: Instant::now(),
            }
        }

        fn event(&mut self, event: Event) -> Option<Action> {
            self.policy.on_event(event, self.now)
        }

        /// How long until the policy next wants to act, and what it then does.
        fn next(&mut self) -> Option<(Duration, Option<Action>)> {
            let at = self.policy.deadline()?;
            let waited = at.saturating_duration_since(self.now);
            if !waited.is_zero() {
                assert_eq!(self.policy.on_time(at - MS), None, "too early");
            }
            self.now = at.max(self.now);
            Some((waited, self.policy.on_time(self.now)))
        }

        fn after(&mut self, wait: Duration) {
            self.now += wait;
        }
    }

    fn at_once(action: Action) -> Option<(Duration, Option<Action>)> {
        Some((Duration::ZERO, Some(action)))
    }

    #[test]
    fn an_ended_page_is_loaded_again_and_a_lost_view_is_replaced_at_once() {
        for (event, action) in [
            (Event::PageEnded, Action::Reload),
            (Event::ViewLost, Action::Recreate),
        ] {
            let mut run = Run::new();
            assert_eq!(run.policy.deadline(), None, "nothing is wrong");
            assert_eq!(run.event(event), None);
            assert_eq!(run.next(), at_once(action));
            assert_eq!(run.event(Event::Loaded), None);
            assert_eq!(run.policy.deadline(), None, "up again");
        }
    }

    #[test]
    fn failures_in_a_row_back_off_and_then_give_up() {
        for event in [Event::PageEnded, Event::ViewLost] {
            let mut run = Run::new();
            let mut waits = Vec::new();
            for _ in 0..BACK_OFF.len() {
                assert_eq!(run.event(event), None);
                waits.push(run.next().unwrap().0);
                // A page that comes up in between, and dies again, does not start over.
                run.event(Event::Loaded);
                run.after(Duration::from_secs(1));
            }
            assert_eq!(waits, BACK_OFF);
            assert_eq!(run.event(event), Some(Action::GiveUp));
            assert_eq!(run.policy.deadline(), None, "nothing more by itself");
            for late in [event, Event::Loaded, Event::PageStuck] {
                assert_eq!(run.event(late), None);
                assert_eq!(run.policy.deadline(), None);
            }
        }
    }

    #[test]
    fn failures_far_apart_never_give_up() {
        let mut run = Run::new();
        for _ in 0..50 {
            assert_eq!(run.event(Event::ViewLost), None);
            assert_eq!(run.next(), at_once(Action::Recreate));
            run.event(Event::Loaded);
            run.after(IN_A_ROW);
        }
    }

    #[test]
    fn one_death_that_is_reported_several_times_is_one_failure() {
        let mut run = Run::new();
        run.event(Event::PageEnded);
        run.event(Event::PageEnded);
        run.event(Event::ViewLost);
        run.event(Event::ViewLost);
        assert_eq!(run.policy.failures.len(), 1);
        assert_eq!(run.next(), at_once(Action::Recreate), "the stronger remedy");
        run.event(Event::Loaded);
        run.event(Event::ViewLost);
        assert_eq!(run.policy.failures.len(), 2, "another death");
    }

    #[test]
    fn a_remedy_that_brings_no_page_is_a_failure() {
        let mut run = Run::new();
        run.event(Event::PageEnded);
        assert_eq!(run.next(), at_once(Action::Reload));
        // Nothing loads: the reload is not tried again.
        assert_eq!(run.next(), Some((LOAD_LIMIT, None)));
        assert_eq!(run.next(), Some((BACK_OFF[1], Some(Action::Recreate))));
        // The new window could not be made, or died at once.
        assert_eq!(run.event(Event::ViewLost), None);
        assert_eq!(run.next(), Some((BACK_OFF[2], Some(Action::Recreate))));
    }

    #[test]
    fn a_page_that_does_not_respond_is_replaced_only_if_it_does_not_come_round() {
        let mut run = Run::new();
        assert_eq!(run.event(Event::PageStuck), None);
        assert_eq!(run.policy.deadline(), None, "it may just be busy");
        run.after(STILL_STUCK);
        assert_eq!(run.event(Event::PageStuck), None);
        assert_eq!(run.policy.deadline(), None, "that was another time");
        run.after(Duration::from_secs(5));
        assert_eq!(run.event(Event::PageStuck), None);
        assert_eq!(run.next(), at_once(Action::Recreate));
        assert_eq!(run.event(Event::PageStuck), None, "being dealt with");
    }

    #[test]
    fn asking_for_the_window_heals_it() {
        // All is well: nothing is touched.
        let mut run = Run::new();
        assert_eq!(run.event(Event::Wanted { lost: false }), None);
        assert_eq!(run.policy.deadline(), None);
        // Its web view is gone, and nothing had said so.
        assert_eq!(run.event(Event::Wanted { lost: true }), None);
        assert_eq!(run.next(), at_once(Action::Recreate));
        // It is already being made.
        let until = run.policy.deadline();
        run.event(Event::Wanted { lost: true });
        assert_eq!(run.policy.deadline(), until);
        // Between two attempts: the next one is made now.
        run.event(Event::ViewLost);
        run.event(Event::Wanted { lost: true });
        assert_eq!(run.next(), at_once(Action::Recreate));
    }

    #[test]
    fn after_giving_up_asking_for_the_window_starts_over() {
        let mut run = Run::new();
        for lost in [true, false] {
            while run.event(Event::ViewLost) != Some(Action::GiveUp) {
                run.next();
            }
            assert_eq!(run.event(Event::Wanted { lost }), None);
            assert_eq!(run.next(), at_once(Action::Recreate));
            assert_eq!(run.policy.failures.len(), 1, "every attempt again");
        }
    }
}
