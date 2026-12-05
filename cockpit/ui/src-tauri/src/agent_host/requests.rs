//! The permission and question requests a chat puts to the operator. Rust owns what becomes of
//! each: it is pending until it is answered or withdrawn, and only the first of those counts. An
//! answer that comes after (a second click, a card answered in another window, a request the
//! agent took back) is stale, and the card says so.

use indexmap::IndexMap;
use serde::Serialize;
use serde_json::Value;

use super::protocol::HostEvent;

/// How many settled requests a channel remembers, to tell a stale answer from an unknown one.
const SETTLED_MAX: usize = 256;

// `Pending` is what [`Requests::state`] says of a request still out; only the tests ask.
#[cfg_attr(not(test), allow(dead_code))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RequestState {
    Pending,
    Answered,
    Withdrawn,
}

/// The request is no longer pending: answered already, or withdrawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Stale;

#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum RequestKind {
    Permission,
    Question,
}

/// A card for the operator: what the helper's `permission` or `question` event carried, without
/// its channel.
#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PendingRequest {
    pub request_id: String,
    pub kind: RequestKind,
    pub tool_use_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(skip_serializing_if = "Value::is_null")]
    pub input: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suggestions: Option<Vec<Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub suppress_always_allow_rule: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_to_no: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub questions: Option<Vec<Value>>,
}

impl PendingRequest {
    /// The request a `permission` or `question` event makes, and the channel it is for.
    pub fn from_event(event: HostEvent) -> Option<(String, PendingRequest)> {
        match event {
            HostEvent::Permission {
                channel_id,
                request_id,
                tool_name,
                input,
                title,
                reason,
                blocked_path,
                suggestions,
                suppress_always_allow_rule,
                default_to_no,
                tool_use_id,
            } => Some((
                channel_id,
                PendingRequest {
                    request_id,
                    kind: RequestKind::Permission,
                    tool_use_id,
                    tool_name: Some(tool_name),
                    input,
                    title,
                    reason,
                    blocked_path,
                    suggestions,
                    suppress_always_allow_rule,
                    default_to_no,
                    questions: None,
                },
            )),
            HostEvent::Question {
                channel_id,
                request_id,
                tool_use_id,
                questions,
            } => Some((
                channel_id,
                PendingRequest {
                    request_id,
                    kind: RequestKind::Question,
                    tool_use_id,
                    tool_name: None,
                    input: Value::Null,
                    title: None,
                    reason: None,
                    blocked_path: None,
                    suggestions: None,
                    suppress_always_allow_rule: None,
                    default_to_no: None,
                    questions: Some(questions),
                },
            )),
            _ => None,
        }
    }
}

/// One channel's requests: those pending, in the order they came, and what became of the last
/// few that are not.
#[derive(Debug, Default)]
pub struct Requests {
    pending: IndexMap<String, PendingRequest>,
    settled: IndexMap<String, RequestState>,
}

impl Requests {
    pub fn add(&mut self, request: PendingRequest) {
        self.settled.shift_remove(&request.request_id);
        self.pending.insert(request.request_id.clone(), request);
    }

    #[cfg_attr(not(test), allow(dead_code))]
    pub fn state(&self, request_id: &str) -> Option<RequestState> {
        if self.pending.contains_key(request_id) {
            return Some(RequestState::Pending);
        }
        self.settled.get(request_id).copied()
    }

    /// The first answer to a pending request wins; any other is stale.
    pub fn answer(&mut self, request_id: &str) -> Result<(), Stale> {
        self.settle(request_id, RequestState::Answered)
            .then_some(())
            .ok_or(Stale)
    }

    /// Whether it was pending, and so whether the operator has to be told.
    pub fn withdraw(&mut self, request_id: &str) -> bool {
        self.settle(request_id, RequestState::Withdrawn)
    }

    /// Withdraws every pending request; their ids, in the order they came.
    pub fn withdraw_all(&mut self) -> Vec<String> {
        let ids: Vec<String> = self.pending.keys().cloned().collect();
        for id in &ids {
            self.settle(id, RequestState::Withdrawn);
        }
        ids
    }

    pub fn pending(&self) -> impl Iterator<Item = &PendingRequest> {
        self.pending.values()
    }

    pub fn is_empty(&self) -> bool {
        self.pending.is_empty()
    }

    fn settle(&mut self, request_id: &str, to: RequestState) -> bool {
        if self.pending.shift_remove(request_id).is_none() {
            return false;
        }
        self.settled.insert(request_id.to_owned(), to);
        while self.settled.len() > SETTLED_MAX {
            self.settled.shift_remove_index(0);
        }
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn permission(id: &str) -> PendingRequest {
        let event = HostEvent::Permission {
            channel_id: "c".into(),
            request_id: id.into(),
            tool_name: "Bash".into(),
            input: json!({"command": "ls"}),
            title: None,
            reason: Some("This command requires approval".into()),
            blocked_path: None,
            suggestions: Some(vec![json!({"type": "addRules"})]),
            suppress_always_allow_rule: None,
            default_to_no: None,
            tool_use_id: "t1".into(),
        };
        PendingRequest::from_event(event).unwrap().1
    }

    #[test]
    fn default_to_no_passes_through_to_the_card() {
        let line = json!({"type": "permission", "channelId": "c", "requestId": "r1", "toolName": "Bash",
            "input": {}, "toolUseId": "t1", "defaultToNo": true});
        let event: HostEvent = serde_json::from_value(line).unwrap();
        let (_, request) = PendingRequest::from_event(event).unwrap();
        assert_eq!(request.default_to_no, Some(true));
        assert_eq!(serde_json::to_value(&request).unwrap()["defaultToNo"], true);
    }

    #[test]
    fn answer_after_withdraw_returns_stale() {
        let mut requests = Requests::default();
        requests.add(permission("r1"));
        assert_eq!(requests.state("r1"), Some(RequestState::Pending));
        assert!(requests.withdraw("r1"));
        assert_eq!(requests.state("r1"), Some(RequestState::Withdrawn));
        assert_eq!(requests.answer("r1"), Err(Stale));
        // Withdrawing it again tells nobody anything.
        assert!(!requests.withdraw("r1"));
        assert_eq!(requests.state("r1"), Some(RequestState::Withdrawn));
    }

    #[test]
    fn second_answer_returns_stale() {
        let mut requests = Requests::default();
        requests.add(permission("r1"));
        assert_eq!(requests.answer("r1"), Ok(()));
        assert_eq!(requests.state("r1"), Some(RequestState::Answered));
        assert_eq!(requests.answer("r1"), Err(Stale));
        // A request the agent takes back after it was answered stays answered.
        assert!(!requests.withdraw("r1"));
        assert_eq!(requests.state("r1"), Some(RequestState::Answered));
        // One never asked is stale too.
        assert_eq!(requests.answer("never"), Err(Stale));
        assert_eq!(requests.state("never"), None);
    }

    #[test]
    fn withdraw_all_takes_every_pending_one_in_order() {
        let mut requests = Requests::default();
        for id in ["r1", "r2", "r3"] {
            requests.add(permission(id));
        }
        requests.answer("r2").unwrap();
        assert_eq!(requests.withdraw_all(), ["r1", "r3"]);
        assert!(requests.is_empty());
        assert_eq!(requests.state("r2"), Some(RequestState::Answered));
        assert_eq!(requests.state("r3"), Some(RequestState::Withdrawn));
    }

    #[test]
    fn settled_requests_are_remembered_within_a_bound() {
        let mut requests = Requests::default();
        for n in 0..SETTLED_MAX + 10 {
            let id = format!("r{n}");
            requests.add(permission(&id));
            requests.answer(&id).unwrap();
        }
        assert_eq!(requests.settled.len(), SETTLED_MAX);
        assert_eq!(requests.state("r0"), None);
        let last = format!("r{}", SETTLED_MAX + 9);
        assert_eq!(requests.state(&last), Some(RequestState::Answered));
    }

    #[test]
    fn a_card_carries_what_the_helper_sent_in_the_wire_names() {
        assert_eq!(
            serde_json::to_value(permission("r1")).unwrap(),
            json!({"requestId": "r1", "kind": "permission", "toolUseId": "t1", "toolName": "Bash",
                   "input": {"command": "ls"}, "reason": "This command requires approval",
                   "suggestions": [{"type": "addRules"}]})
        );
        let question = HostEvent::Question {
            channel_id: "c".into(),
            request_id: "r2".into(),
            tool_use_id: "t2".into(),
            questions: vec![json!({"question": "Which?"})],
        };
        let (channel, question) = PendingRequest::from_event(question).unwrap();
        assert_eq!(channel, "c");
        assert_eq!(
            serde_json::to_value(question).unwrap(),
            json!({"requestId": "r2", "kind": "question", "toolUseId": "t2",
                   "questions": [{"question": "Which?"}]})
        );
    }
}
