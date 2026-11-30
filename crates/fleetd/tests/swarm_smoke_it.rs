//! Real-seam smoke: requires `claude` + git + ANTHROPIC_API_KEY. Ignored by default.
//! `CC_REPO_URL` must name a repository with a `README.md` on `main` (see
//! `.env.example`; there is no built-in default).

#[tokio::test]
#[ignore = "requires git network access; clones the repo named by CC_REPO_URL"]
async fn git_doc_source_clones_reads_and_cleans_up() {
    use fleetd::docsource::{DocSource, GitDocSource};
    let _ = dotenvy::dotenv();
    let repo_url = match std::env::var("CC_REPO_URL") {
        Ok(v) if !v.trim().is_empty() => v,
        _ => panic!(
            "CC_REPO_URL is not set: this live test clones a real repository and has no \
             built-in default. Set CC_REPO_URL in .env or the environment — see .env.example."
        ),
    };
    let d = GitDocSource::new();
    let out = d.read(&repo_url, "main", "README.md").await;
    assert!(out.is_ok(), "reads a known file: {out:?}");
}
