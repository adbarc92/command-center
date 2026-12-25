//! Remote Control action table: card classification, plain-text validation, mode ordering,
//! keyed-session limits, Rust-built SDK answers, and action-bound re-check digests.
//!
//! Spec: `docs/superpowers/specs/remote-control-design.md` ("Remote actions", "Re-checks",
//! "Keyed sessions (O9a)").
//!
//! Every rule in the action table is enforced here in Rust against Rust's own channel state,
//! never against anything the phone or webview claims. The phone NEVER supplies a raw
//! `PermissionResult`, `updatedInput`, or `updatedPermissions`.

use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use super::auth::sha256_bytes;
use crate::agent_host::channels::mode_rank;
use crate::agent_host::protocol::PermissionMode;
use crate::agent_host::requests::{PendingRequest, RequestKind};
use crate::task_brain::types::ApprovalKind;

/// Fixed denial text sent on keyed sessions (never carries operator text).
pub const FIXED_DENY_TEXT: &str = "Denied from a phone";

/// Card class as classified strictly by Rust from the stored [`PendingRequest`].
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum CardClass {
    Permission,
    Question,
    Plan,
}

/// Classify a pending request solely from what `Channels` holds (`toolName` and `kind`).
pub fn classify_card(req: &PendingRequest) -> CardClass {
    if req.kind == RequestKind::Question || req.tool_name.as_deref() == Some("AskUserQuestion") {
        CardClass::Question
    } else if req.tool_name.as_deref() == Some("ExitPlanMode") {
        CardClass::Plan
    } else {
        CardClass::Permission
    }
}

/// Whether sending text to a chat in `mode` requires a fresh passkey re-check.
pub fn needs_recheck_for_text(mode: PermissionMode) -> bool {
    matches!(mode, PermissionMode::AcceptEdits | PermissionMode::Auto)
}

/// Order: `plan < default < acceptEdits < auto`. Only a strictly lower mode is allowed remotely,
/// so `plan` can never be left from a phone except by approving a plan.
pub fn can_lower_mode(from: PermissionMode, to: PermissionMode) -> bool {
    mode_rank(to) < mode_rank(from)
}

/// Phone text rules (spec "Remote actions"):
/// - Non-empty after trimming.
/// - No leading `/` (slash commands can run shell inline and grant tools), `!`, or `#`.
/// - No `@` followed by a non-space character (file mentions).
pub fn check_plain_text(text: &str) -> Result<(), &'static str> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Err("message is empty");
    }
    if matches!(trimmed.chars().next(), Some('/' | '!' | '#')) {
        return Err("slash commands and ! / # prefixes must be sent at your desk");
    }
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '@' && chars.peek().is_some_and(|next| !next.is_whitespace()) {
            return Err("@ file mentions must be sent at your desk");
        }
    }
    Ok(())
}

/// Canonical SHA-256 digests that bind a single-use WebAuthn re-check challenge to one exact
/// action so a signed assertion can never be replayed for another action, card, answer, or mode.
pub mod digest {
    use super::*;

    fn canonical(value: Value) -> [u8; 32] {
        sha256_bytes(value.to_string().as_bytes())
    }

    pub fn allow_permission(channel_id: &str, request_id: &str) -> [u8; 32] {
        canonical(json!({
            "kind": "allowPermission",
            "channelId": channel_id,
            "requestId": request_id,
        }))
    }

    pub fn approve_plan(channel_id: &str, request_id: &str) -> [u8; 32] {
        canonical(json!({
            "kind": "approvePlan",
            "channelId": channel_id,
            "requestId": request_id,
        }))
    }

    pub fn send_text(channel_id: &str, mode: PermissionMode, text: &str) -> [u8; 32] {
        canonical(json!({
            "kind": "sendText",
            "channelId": channel_id,
            "mode": mode,
            "textSha256": super::super::auth::b64(&sha256_bytes(text.as_bytes())),
        }))
    }

    pub fn card_text(
        channel_id: &str,
        request_id: &str,
        action: &str,
        mode: PermissionMode,
        text: &str,
    ) -> [u8; 32] {
        canonical(json!({
            "kind": "cardText",
            "channelId": channel_id,
            "requestId": request_id,
            "action": action,
            "mode": mode,
            "textSha256": super::super::auth::b64(&sha256_bytes(text.as_bytes())),
        }))
    }

    pub fn revoke_device(target_device_id: &str) -> [u8; 32] {
        canonical(json!({
            "kind": "revokeDevice",
            "targetDeviceId": target_device_id,
        }))
    }

    /// A Task Brain decision (`approve`, `defer`, `reject` or `edit`) on one task. The note is
    /// not bound: it never authorizes anything beyond the decision itself.
    pub fn approve_task_action(task_id: &str, decision: &str) -> [u8; 32] {
        canonical(json!({
            "kind": "approveTaskAction",
            "taskId": task_id,
            "decision": decision,
        }))
    }

    /// Launching or resuming an AI conversation for one Task Brain item.
    pub fn port_task(task_id: &str, resume: bool) -> [u8; 32] {
        canonical(json!({
            "kind": "portTask",
            "taskId": task_id,
            "resume": resume,
        }))
    }

    /// A Remote PWA decision (`approve`, `reject`, or `defer`) on one external approval card (A3),
    /// bound to the card's canonical content hash so feed mutations invalidate the proof.
    pub fn approve_external_card(
        source_id: &str,
        card_id: &str,
        content_hash: &str,
        decision: &str,
    ) -> [u8; 32] {
        canonical(json!({
            "kind": "approveExternalCard",
            "sourceId": source_id,
            "cardId": card_id,
            "contentHash": content_hash,
            "decision": decision,
        }))
    }

    /// A Remote PWA batch sign-off across one or more external approval cards (A3), bound to each
    /// card's canonical content hash.
    pub fn approve_external_batch(
        source_id: &str,
        card_hashes: &[(String, String)],
        decision: &str,
    ) -> [u8; 32] {
        canonical(json!({
            "kind": "approveExternalBatch",
            "sourceId": source_id,
            "cards": card_hashes
                .iter()
                .map(|(id, hash)| json!({ "cardId": id, "contentHash": hash }))
                .collect::<Vec<_>>(),
            "decision": decision,
        }))
    }
}

/// Whether a phone's Task Brain decision needs a fresh passkey re-check: approving an email
/// draft, a social post, a tier-2 deploy, or any outreach/gated item does.
pub fn needs_recheck_for_task_approval(
    approval_kind: Option<ApprovalKind>,
    decision: &str,
) -> bool {
    decision == "approve"
        && matches!(
            approval_kind,
            Some(ApprovalKind::EmailDraft | ApprovalKind::SocialPost | ApprovalKind::Tier2Deploy)
        )
}

/// Fail-closed check combining approval kind, domain, and explicit gate tags.
pub fn needs_recheck_for_task_item(
    approval_kind: Option<ApprovalKind>,
    domain: crate::task_brain::types::Domain,
    gates: &[String],
    decision: &str,
) -> bool {
    if decision != "approve" {
        return false;
    }
    needs_recheck_for_task_approval(approval_kind, decision)
        || domain == crate::task_brain::types::Domain::Outreach
        || !gates.is_empty()
}

/// Whether an action requires a re-check (carrying its exact action digest) or only a signed-in
/// phone.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthLevel {
    Phone,
    Recheck([u8; 32]),
}

/// Validate a phone reply / steer / queue message and return its required [`AuthLevel`].
pub fn check_send(
    channel_id: &str,
    text: &str,
    mode: PermissionMode,
    keyed: bool,
) -> Result<AuthLevel, &'static str> {
    if keyed {
        return Err("replies to keyed sessions are desk only");
    }
    check_plain_text(text)?;
    if needs_recheck_for_text(mode) {
        Ok(AuthLevel::Recheck(digest::send_text(
            channel_id, mode, text,
        )))
    } else {
        Ok(AuthLevel::Phone)
    }
}

/// Choice sent by the phone for a pending card. Never carries a raw SDK `PermissionResult`.
#[derive(Deserialize, Clone, Debug)]
#[serde(tag = "choice", rename_all = "camelCase")]
pub enum PhoneCardChoice {
    AllowOnce,
    Deny {
        #[serde(default)]
        note: Option<String>,
    },
    AnswerQuestion {
        answers: BTreeMap<String, QuestionAnswerValue>,
    },
    ApprovePlan,
    KeepPlanning {
        #[serde(default)]
        note: Option<String>,
    },
}

#[derive(Deserialize, Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(untagged)]
pub enum QuestionAnswerValue {
    Single(String),
    Multi(Vec<String>),
}

/// Validated card action: the required auth level and the Rust-built SDK `PermissionResult`.
#[derive(Debug, Clone, PartialEq)]
pub struct BuiltCardAnswer {
    pub auth: AuthLevel,
    pub result: Value,
    /// Plain summary for `remote.log` (never includes message/note text).
    pub log_action: &'static str,
}

/// Validate a phone's card choice against the stored [`PendingRequest`] and build the exact SDK
/// `PermissionResult` in Rust.
pub fn build_card_answer(
    channel_id: &str,
    req: &PendingRequest,
    claimed_class: CardClass,
    choice: &PhoneCardChoice,
    mode: PermissionMode,
    keyed: bool,
) -> Result<BuiltCardAnswer, String> {
    let actual_class = classify_card(req);
    if actual_class != claimed_class {
        return Err("card class mismatch".into());
    }

    match (actual_class, choice) {
        (CardClass::Permission, PhoneCardChoice::AllowOnce) => {
            if keyed {
                return Err("allowing tools in a keyed session is desk only".into());
            }
            if req.default_to_no == Some(true) {
                return Err("this request must be approved at your desk".into());
            }
            let input = if req.input.is_object() {
                req.input.clone()
            } else {
                json!({})
            };
            // Never includes `updatedPermissions`: "always allow" and "allow for this session"
            // are never offered remotely.
            Ok(BuiltCardAnswer {
                auth: AuthLevel::Recheck(digest::allow_permission(channel_id, &req.request_id)),
                result: json!({
                    "behavior": "allow",
                    "updatedInput": input,
                }),
                log_action: "allowed permission once",
            })
        }

        (CardClass::Permission, PhoneCardChoice::Deny { note }) => {
            let note = note.as_deref().map(str::trim).filter(|s| !s.is_empty());
            if keyed {
                if note.is_some() {
                    return Err("denying with a note on a keyed session is desk only".into());
                }
                return Ok(BuiltCardAnswer {
                    auth: AuthLevel::Phone,
                    result: json!({
                        "behavior": "deny",
                        "message": FIXED_DENY_TEXT,
                    }),
                    log_action: "denied permission",
                });
            }
            match note {
                None => Ok(BuiltCardAnswer {
                    auth: AuthLevel::Phone,
                    result: json!({
                        "behavior": "deny",
                        "message": FIXED_DENY_TEXT,
                    }),
                    log_action: "denied permission",
                }),
                Some(text) => {
                    check_plain_text(text)?;
                    let auth = if needs_recheck_for_text(mode) {
                        AuthLevel::Recheck(digest::card_text(
                            channel_id,
                            &req.request_id,
                            "denyNote",
                            mode,
                            text,
                        ))
                    } else {
                        AuthLevel::Phone
                    };
                    Ok(BuiltCardAnswer {
                        auth,
                        result: json!({
                            "behavior": "deny",
                            "message": text,
                        }),
                        log_action: "denied permission with note",
                    })
                }
            }
        }

        (CardClass::Question, PhoneCardChoice::AnswerQuestion { answers }) => {
            if keyed {
                return Err("answering questions on a keyed session is desk only".into());
            }
            let questions = req.questions.as_deref().unwrap_or(&[]);
            if questions.is_empty() {
                return Err("question card has no questions".into());
            }
            let mut has_free_text = false;
            let mut free_text_joined = String::new();
            let mut validated = serde_json::Map::new();

            for q in questions {
                let q_text = q
                    .get("question")
                    .and_then(Value::as_str)
                    .ok_or("malformed question")?;
                let multi = q
                    .get("multiSelect")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                let allow_other = q.get("allowOther").and_then(Value::as_bool).unwrap_or(true);
                let offered: Vec<&str> = q
                    .get("options")
                    .and_then(Value::as_array)
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|o| o.get("label").and_then(Value::as_str))
                            .collect()
                    })
                    .unwrap_or_default();

                let answer = answers
                    .get(q_text)
                    .ok_or_else(|| format!("missing answer for question: {q_text}"))?;
                match answer {
                    QuestionAnswerValue::Single(val) => {
                        let trimmed = val.trim();
                        if trimmed.is_empty() {
                            return Err("empty answer".into());
                        }
                        if !offered.contains(&trimmed) {
                            if !allow_other {
                                return Err("answer must be one of the offered options".into());
                            }
                            check_plain_text(trimmed)?;
                            has_free_text = true;
                            free_text_joined.push_str(q_text);
                            free_text_joined.push('=');
                            free_text_joined.push_str(trimmed);
                            free_text_joined.push('\n');
                        }
                        validated.insert(q_text.to_owned(), Value::String(trimmed.to_owned()));
                    }
                    QuestionAnswerValue::Multi(vals) => {
                        if !multi {
                            return Err("question does not allow multiple answers".into());
                        }
                        if vals.is_empty() {
                            return Err("select at least one option".into());
                        }
                        let mut out: Vec<String> = Vec::with_capacity(vals.len());
                        for val in vals {
                            let trimmed = val.trim();
                            if trimmed.is_empty() {
                                return Err("empty answer".into());
                            }
                            if !offered.contains(&trimmed) {
                                if !allow_other {
                                    return Err("answer must be one of the offered options".into());
                                }
                                check_plain_text(trimmed)?;
                                has_free_text = true;
                                free_text_joined.push_str(q_text);
                                free_text_joined.push('=');
                                free_text_joined.push_str(trimmed);
                                free_text_joined.push('\n');
                            }
                            out.push(trimmed.to_owned());
                        }
                        validated.insert(q_text.to_owned(), Value::String(out.join(", ")));
                    }
                }
            }
            if answers.len() != validated.len() {
                return Err("unknown question key in answer".into());
            }

            let auth = if has_free_text && needs_recheck_for_text(mode) {
                AuthLevel::Recheck(digest::card_text(
                    channel_id,
                    &req.request_id,
                    "questionFreeText",
                    mode,
                    &free_text_joined,
                ))
            } else {
                AuthLevel::Phone
            };

            Ok(BuiltCardAnswer {
                auth,
                result: json!({
                    "behavior": "allow",
                    "updatedInput": {
                        "questions": questions,
                        "answers": validated,
                    }
                }),
                log_action: "answered question",
            })
        }

        (CardClass::Plan, PhoneCardChoice::ApprovePlan) => {
            if keyed {
                return Err("plan cards on a keyed session are desk only".into());
            }
            if req.default_to_no == Some(true) {
                return Err("this plan must be approved at your desk".into());
            }
            let input = if req.input.is_object() {
                req.input.clone()
            } else {
                json!({})
            };
            // Always enters `default` mode, NEVER `auto`.
            Ok(BuiltCardAnswer {
                auth: AuthLevel::Recheck(digest::approve_plan(channel_id, &req.request_id)),
                result: json!({
                    "behavior": "allow",
                    "updatedInput": input,
                    "updatedPermissions": [{
                        "type": "setMode",
                        "mode": "default",
                        "destination": "session"
                    }]
                }),
                log_action: "approved plan into default mode",
            })
        }

        (CardClass::Plan, PhoneCardChoice::KeepPlanning { note }) => {
            if keyed {
                return Err("plan cards on a keyed session are desk only".into());
            }
            let note = note.as_deref().map(str::trim).filter(|s| !s.is_empty());
            match note {
                None => Ok(BuiltCardAnswer {
                    auth: AuthLevel::Phone,
                    result: json!({
                        "behavior": "deny",
                        "message": "Keep planning (from a phone).",
                    }),
                    log_action: "kept planning",
                }),
                Some(text) => {
                    check_plain_text(text)?;
                    let auth = if needs_recheck_for_text(mode) {
                        AuthLevel::Recheck(digest::card_text(
                            channel_id,
                            &req.request_id,
                            "keepPlanningNote",
                            mode,
                            text,
                        ))
                    } else {
                        AuthLevel::Phone
                    };
                    Ok(BuiltCardAnswer {
                        auth,
                        result: json!({
                            "behavior": "deny",
                            "message": text,
                        }),
                        log_action: "kept planning with note",
                    })
                }
            }
        }

        _ => Err("choice does not match this card".into()),
    }
}

/// Spec (Spawn cards): only `ok: false` (Don't) is accepted from a phone; Start (`ok: true`) is
/// always desk only.
pub fn validate_spawn_answer(ok: bool) -> Result<Value, &'static str> {
    if ok {
        Err("starting an agent-spawned session is desk only")
    } else {
        Ok(json!({ "ok": false }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bash_perm(default_to_no: Option<bool>) -> PendingRequest {
        PendingRequest {
            request_id: "r1".into(),
            kind: RequestKind::Permission,
            tool_use_id: "t1".into(),
            tool_name: Some("Bash".into()),
            input: json!({"command": "git status"}),
            title: None,
            reason: None,
            blocked_path: None,
            suggestions: Some(vec![json!({"type": "addRules"})]),
            suppress_always_allow_rule: None,
            default_to_no,
            questions: None,
        }
    }

    fn plan_card() -> PendingRequest {
        PendingRequest {
            request_id: "r-plan".into(),
            kind: RequestKind::Permission,
            tool_use_id: "t-plan".into(),
            tool_name: Some("ExitPlanMode".into()),
            input: json!({"plan": "Step 1"}),
            title: None,
            reason: None,
            blocked_path: None,
            suggestions: None,
            suppress_always_allow_rule: None,
            default_to_no: None,
            questions: None,
        }
    }

    fn question_card(allow_other: bool) -> PendingRequest {
        PendingRequest {
            request_id: "r-q".into(),
            kind: RequestKind::Question,
            tool_use_id: "t-q".into(),
            tool_name: Some("AskUserQuestion".into()),
            input: Value::Null,
            title: None,
            reason: None,
            blocked_path: None,
            suggestions: None,
            suppress_always_allow_rule: None,
            default_to_no: None,
            questions: Some(vec![json!({
                "question": "Which option?",
                "multiSelect": false,
                "allowOther": allow_other,
                "options": [
                    {"label": "A", "description": "First"},
                    {"label": "B", "description": "Second"}
                ]
            })]),
        }
    }

    #[test]
    fn card_classification_uses_tool_name_not_phone_claim() {
        assert_eq!(classify_card(&bash_perm(None)), CardClass::Permission);
        assert_eq!(classify_card(&plan_card()), CardClass::Plan);
        assert_eq!(classify_card(&question_card(true)), CardClass::Question);

        // AllowOnce on a plan card (classified by toolName) is refused even if phone claims Permission.
        assert!(build_card_answer(
            "c1",
            &plan_card(),
            CardClass::Permission,
            &PhoneCardChoice::AllowOnce,
            PermissionMode::Default,
            false
        )
        .is_err());
        assert!(build_card_answer(
            "c1",
            &plan_card(),
            CardClass::Plan,
            &PhoneCardChoice::AllowOnce,
            PermissionMode::Default,
            false
        )
        .is_err());
    }

    #[test]
    fn allow_once_carries_stored_input_only_requires_recheck_and_refuses_default_to_no() {
        let built = build_card_answer(
            "c1",
            &bash_perm(None),
            CardClass::Permission,
            &PhoneCardChoice::AllowOnce,
            PermissionMode::Default,
            false,
        )
        .unwrap();
        assert_eq!(
            built.auth,
            AuthLevel::Recheck(digest::allow_permission("c1", "r1"))
        );
        assert_eq!(
            built.result,
            json!({"behavior": "allow", "updatedInput": {"command": "git status"}})
        );
        assert!(built.result.get("updatedPermissions").is_none());

        // defaultToNo refuses allow, but still allows deny.
        assert!(build_card_answer(
            "c1",
            &bash_perm(Some(true)),
            CardClass::Permission,
            &PhoneCardChoice::AllowOnce,
            PermissionMode::Default,
            false,
        )
        .is_err());
        let denied = build_card_answer(
            "c1",
            &bash_perm(Some(true)),
            CardClass::Permission,
            &PhoneCardChoice::Deny { note: None },
            PermissionMode::Default,
            false,
        )
        .unwrap();
        assert_eq!(denied.auth, AuthLevel::Phone);
    }

    #[test]
    fn plan_approval_always_sets_default_mode_and_requires_recheck() {
        let built = build_card_answer(
            "c1",
            &plan_card(),
            CardClass::Plan,
            &PhoneCardChoice::ApprovePlan,
            PermissionMode::Plan,
            false,
        )
        .unwrap();
        assert_eq!(
            built.auth,
            AuthLevel::Recheck(digest::approve_plan("c1", "r-plan"))
        );
        assert_eq!(
            built.result["updatedPermissions"],
            json!([{"type": "setMode", "mode": "default", "destination": "session"}])
        );
    }

    #[test]
    fn question_answers_check_offered_options_and_recheck_free_text_in_auto() {
        // Offered option in auto mode -> Phone (no recheck).
        let mut answers = BTreeMap::new();
        answers.insert(
            "Which option?".to_owned(),
            QuestionAnswerValue::Single("A".into()),
        );
        let built = build_card_answer(
            "c1",
            &question_card(false),
            CardClass::Question,
            &PhoneCardChoice::AnswerQuestion {
                answers: answers.clone(),
            },
            PermissionMode::Auto,
            false,
        )
        .unwrap();
        assert_eq!(built.auth, AuthLevel::Phone);

        // Answer outside offered options when allowOther is false -> refused.
        answers.insert(
            "Which option?".to_owned(),
            QuestionAnswerValue::Single("C".into()),
        );
        assert!(build_card_answer(
            "c1",
            &question_card(false),
            CardClass::Question,
            &PhoneCardChoice::AnswerQuestion {
                answers: answers.clone(),
            },
            PermissionMode::Default,
            false,
        )
        .is_err());

        // Free text when allowOther is true: Phone in default, Recheck in auto.
        let built_default = build_card_answer(
            "c1",
            &question_card(true),
            CardClass::Question,
            &PhoneCardChoice::AnswerQuestion {
                answers: answers.clone(),
            },
            PermissionMode::Default,
            false,
        )
        .unwrap();
        assert_eq!(built_default.auth, AuthLevel::Phone);

        let built_auto = build_card_answer(
            "c1",
            &question_card(true),
            CardClass::Question,
            &PhoneCardChoice::AnswerQuestion { answers },
            PermissionMode::Auto,
            false,
        )
        .unwrap();
        assert!(matches!(built_auto.auth, AuthLevel::Recheck(_)));
    }

    #[test]
    fn mode_can_only_strictly_lower_and_never_leave_plan() {
        assert!(can_lower_mode(
            PermissionMode::Auto,
            PermissionMode::AcceptEdits
        ));
        assert!(can_lower_mode(
            PermissionMode::Auto,
            PermissionMode::Default
        ));
        assert!(can_lower_mode(PermissionMode::Auto, PermissionMode::Plan));
        assert!(can_lower_mode(
            PermissionMode::AcceptEdits,
            PermissionMode::Default
        ));
        assert!(can_lower_mode(
            PermissionMode::Default,
            PermissionMode::Plan
        ));

        assert!(!can_lower_mode(
            PermissionMode::Plan,
            PermissionMode::Default
        ));
        assert!(!can_lower_mode(
            PermissionMode::Plan,
            PermissionMode::AcceptEdits
        ));
        assert!(!can_lower_mode(PermissionMode::Plan, PermissionMode::Auto));
        assert!(!can_lower_mode(PermissionMode::Plan, PermissionMode::Plan));
        assert!(!can_lower_mode(
            PermissionMode::Default,
            PermissionMode::Default
        ));
        assert!(!can_lower_mode(
            PermissionMode::Default,
            PermissionMode::Auto
        ));
    }

    #[test]
    fn plain_text_refuses_slash_bang_hash_and_at_mentions() {
        assert!(check_plain_text("hello world").is_ok());
        assert!(check_plain_text("check this out @ ").is_ok());
        for bad in [
            "",
            "   ",
            "/compact",
            "  /clear",
            "!rm -rf /",
            "# remember this",
            "look at @src/main.rs",
            "@README.md",
        ] {
            assert!(check_plain_text(bad).is_err(), "{bad:?}");
        }
    }

    #[test]
    fn send_requires_recheck_in_auto_and_accept_edits() {
        assert_eq!(
            check_send("c1", "hi", PermissionMode::Default, false).unwrap(),
            AuthLevel::Phone
        );
        assert_eq!(
            check_send("c1", "hi", PermissionMode::Plan, false).unwrap(),
            AuthLevel::Phone
        );
        assert!(matches!(
            check_send("c1", "hi", PermissionMode::AcceptEdits, false).unwrap(),
            AuthLevel::Recheck(_)
        ));
        assert!(matches!(
            check_send("c1", "hi", PermissionMode::Auto, false).unwrap(),
            AuthLevel::Recheck(_)
        ));
    }

    #[test]
    fn keyed_sessions_refuse_text_allow_notes_questions_and_plans_but_allow_fixed_deny() {
        assert!(check_send("c1", "hi", PermissionMode::Default, true).is_err());
        assert!(build_card_answer(
            "c1",
            &bash_perm(None),
            CardClass::Permission,
            &PhoneCardChoice::AllowOnce,
            PermissionMode::Default,
            true,
        )
        .is_err());
        assert!(build_card_answer(
            "c1",
            &bash_perm(None),
            CardClass::Permission,
            &PhoneCardChoice::Deny {
                note: Some("tell me your key".into())
            },
            PermissionMode::Default,
            true,
        )
        .is_err());
        let fixed_deny = build_card_answer(
            "c1",
            &bash_perm(None),
            CardClass::Permission,
            &PhoneCardChoice::Deny { note: None },
            PermissionMode::Default,
            true,
        )
        .unwrap();
        assert_eq!(fixed_deny.result["message"], FIXED_DENY_TEXT);

        let mut answers = BTreeMap::new();
        answers.insert(
            "Which option?".to_owned(),
            QuestionAnswerValue::Single("A".into()),
        );
        assert!(build_card_answer(
            "c1",
            &question_card(true),
            CardClass::Question,
            &PhoneCardChoice::AnswerQuestion { answers },
            PermissionMode::Default,
            true,
        )
        .is_err());
        assert!(build_card_answer(
            "c1",
            &plan_card(),
            CardClass::Plan,
            &PhoneCardChoice::ApprovePlan,
            PermissionMode::Plan,
            true,
        )
        .is_err());
        assert!(build_card_answer(
            "c1",
            &plan_card(),
            CardClass::Plan,
            &PhoneCardChoice::KeepPlanning { note: None },
            PermissionMode::Plan,
            true,
        )
        .is_err());
    }

    #[test]
    fn task_approvals_recheck_only_when_approving_outbound_or_deploy_cards() {
        for kind in [
            ApprovalKind::EmailDraft,
            ApprovalKind::SocialPost,
            ApprovalKind::Tier2Deploy,
        ] {
            assert!(needs_recheck_for_task_approval(Some(kind), "approve"));
            for other in ["defer", "reject", "edit"] {
                assert!(!needs_recheck_for_task_approval(Some(kind), other));
            }
        }
        for kind in [
            ApprovalKind::AdminPacket,
            ApprovalKind::LedgerChoice,
            ApprovalKind::Checkoff,
        ] {
            assert!(!needs_recheck_for_task_approval(Some(kind), "approve"));
        }
        assert!(!needs_recheck_for_task_approval(None, "approve"));
        assert_ne!(
            digest::approve_task_action("desk:a", "approve"),
            digest::approve_task_action("desk:a", "reject")
        );
    }

    #[test]
    fn spawn_cards_accept_only_decline() {
        assert_eq!(validate_spawn_answer(false).unwrap(), json!({"ok": false}));
        assert!(validate_spawn_answer(true).is_err());
    }

    #[test]
    fn multi_select_question_joins_answers_as_sdk_string() {
        let req = PendingRequest {
            request_id: "r-multi".into(),
            kind: RequestKind::Question,
            tool_use_id: "tu-multi".into(),
            tool_name: Some("AskUserQuestion".into()),
            input: Value::Null,
            title: None,
            reason: None,
            blocked_path: None,
            suggestions: None,
            suppress_always_allow_rule: None,
            default_to_no: None,
            questions: Some(vec![json!({
                "question": "Which modules?",
                "multiSelect": true,
                "allowOther": false,
                "options": [{"label": "net"}, {"label": "tls"}]
            })]),
        };
        let mut answers = BTreeMap::new();
        answers.insert(
            "Which modules?".to_owned(),
            QuestionAnswerValue::Multi(vec!["net".into(), "tls".into()]),
        );
        let built = build_card_answer(
            "c1",
            &req,
            CardClass::Question,
            &PhoneCardChoice::AnswerQuestion { answers },
            PermissionMode::Auto,
            false,
        )
        .unwrap();
        assert_eq!(built.auth, AuthLevel::Phone);
        assert_eq!(
            built.result["updatedInput"]["answers"]["Which modules?"],
            json!("net, tls")
        );
    }
}
