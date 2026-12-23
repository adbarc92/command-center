//! Read-only effort seeds and pure dispatch decisions. No shell or external writes.
use serde::Deserialize;
use std::{collections::BTreeMap, path::Path};

pub fn build_workgraph_done_argv(item_id: &str, evidence: &str) -> Result<Vec<String>, String> {
    if item_id.is_empty()
        || item_id.len() > 121
        || item_id.starts_with('-')
        || !item_id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
    {
        return Err("invalid workgraph item id".into());
    }
    Ok(
        ["workgraph", "desk", "done", item_id, "--evidence", evidence]
            .map(String::from)
            .into(),
    )
}

pub fn build_headless_llm_worker_argv(
    cwd: &str,
    prompt_file: &str,
    report_path: &str,
) -> Vec<String> {
    [
        "llm-worker",
        "run",
        "--role",
        "implement",
        "--fallback",
        "--cwd",
        cwd,
        "--prompt-file",
        prompt_file,
        "--report",
        report_path,
    ]
    .map(String::from)
    .into()
}

#[derive(Debug, Clone)]
pub struct AutoDispatchPolicy {
    pub max_concurrent: usize,
    pub quota_cutoff: f64,
    pub min_confidence: f64,
}

#[derive(Debug, Clone)]
pub struct DispatchCandidate {
    pub item_id: String,
    pub privacy_tier: String,
    pub effort_autonomy: String,
    pub confidence: f64,
    pub target_repo: Option<String>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum DispatchDecision {
    DispatchHeadlessLlmWorker,
    FallbackToStaged { reason: String },
    RefusedPrivacy,
}

pub fn evaluate_auto_dispatch(
    candidate: &DispatchCandidate,
    active_count: usize,
    quota_util: f64,
    policy: &AutoDispatchPolicy,
) -> DispatchDecision {
    if !matches!(candidate.privacy_tier.as_str(), "L1" | "L2") {
        return DispatchDecision::RefusedPrivacy;
    }
    let reason = if candidate.effort_autonomy != "auto_dispatch" {
        "autonomy_requires_staging"
    } else if !candidate
        .target_repo
        .as_deref()
        .is_some_and(|r| !r.trim().is_empty())
    {
        "missing_target_repo"
    } else if !(0.0..=1.0).contains(&candidate.confidence)
        || !(0.0..=1.0).contains(&policy.min_confidence)
        || candidate.confidence < policy.min_confidence
    {
        "low_confidence"
    } else if active_count >= policy.max_concurrent {
        "concurrency_cap_reached"
    } else if !quota_util.is_finite()
        || quota_util < 0.0
        || !policy.quota_cutoff.is_finite()
        || quota_util >= policy.quota_cutoff
    {
        "quota_cutoff_reached"
    } else {
        return DispatchDecision::DispatchHeadlessLlmWorker;
    };
    DispatchDecision::FallbackToStaged {
        reason: reason.into(),
    }
}

#[derive(Debug, PartialEq, Eq)]
pub struct EffortSeed {
    pub id: String,
    pub title: String,
    pub repos: Vec<String>,
}

#[derive(Deserialize)]
struct Pillars {
    weights: BTreeMap<String, u32>,
    repos: BTreeMap<String, Repo>,
    #[serde(default)]
    excluded_classes: Vec<String>,
}

#[derive(Deserialize)]
struct Repo {
    class: String,
}

/// nexus.pillars.v1 groups repositories by scheduler class. Life has no repo target.
pub fn load_pillars_efforts(
    pillars_json_path: impl AsRef<Path>,
) -> Result<Vec<EffortSeed>, String> {
    let bytes = std::fs::read(pillars_json_path).map_err(|e| e.to_string())?;
    let data: Pillars = serde_json::from_slice(&bytes).map_err(|e| e.to_string())?;
    let mut seeds = Vec::new();
    for class in data
        .weights
        .keys()
        .filter(|c| !data.excluded_classes.contains(c))
    {
        let repos = data
            .repos
            .iter()
            .filter(|(_, r)| &r.class == class)
            .map(|(name, _)| name.clone())
            .collect();
        seeds.push(EffortSeed {
            id: class.clone(),
            title: class.clone(),
            repos,
        });
    }
    for title in ["Health", "Home", "Family"] {
        seeds.push(EffortSeed {
            id: format!("life-{}", title.to_lowercase()),
            title: title.into(),
            repos: vec![],
        });
    }
    Ok(seeds)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn argv_has_independent_values_and_strict_ids() {
        for id in ["", "-flag", "A", "a b", "a.b", "é", &"a".repeat(122)] {
            assert!(build_workgraph_done_argv(id, "note").is_err());
        }
        assert_eq!(
            build_workgraph_done_argv(&"a".repeat(121), "a & b").unwrap()[5],
            "a & b"
        );
        let argv = build_headless_llm_worker_argv("my repo", "input file", "log");
        assert_eq!(
            &argv[5..],
            [
                "--cwd",
                "my repo",
                "--prompt-file",
                "input file",
                "--report",
                "log"
            ]
        );
    }

    #[test]
    fn reads_portfolio_without_modifying_it() {
        let file =
            std::env::temp_dir().join(format!("vantage-pillars-{}.json", std::process::id()));
        let input = r#"{"weights":{"P1":45,"paused":0},"excluded_classes":["paused"],"repos":{"org/app":{"class":"P1"}}}"#;
        std::fs::write(&file, input).unwrap();
        let seeds = load_pillars_efforts(&file).unwrap();
        assert_eq!(seeds[0].repos, ["org/app"]);
        assert!(seeds[1..].iter().all(|s| s.id.starts_with("life-")));
        assert_eq!(std::fs::read_to_string(&file).unwrap(), input);
        std::fs::remove_file(file).unwrap();
    }
}
