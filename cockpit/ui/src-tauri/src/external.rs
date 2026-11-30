//! Opening a link from the app in the operator's own browser or mail client.
//!
//! Transcripts and terminal output contain links written by a model or copied from a file, so
//! the address is untrusted. Only web and mail addresses are passed to the operating system;
//! anything else (a `file:` path, a custom scheme that launches an installed program) is
//! refused here rather than left to the frontend to filter.

/// True for the only addresses the app will hand to the operating system.
pub fn is_allowed_url(url: &str) -> bool {
    let lower = url.trim_start().to_ascii_lowercase();
    let rest = if let Some(rest) = lower.strip_prefix("https://") {
        rest
    } else if let Some(rest) = lower.strip_prefix("http://") {
        rest
    } else if let Some(rest) = lower.strip_prefix("mailto:") {
        rest
    } else {
        return false;
    };
    // A scheme with nothing after it opens nothing useful, and control characters have no
    // place in an address: a newline could end the argument on some platforms' launchers.
    !rest.is_empty() && !url.chars().any(char::is_control)
}

/// Opens `url` with the system's default handler. Rejects with a plain sentence the UI shows.
#[tauri::command]
pub async fn open_external(url: String) -> Result<(), String> {
    if !is_allowed_url(&url) {
        return Err(format!(
            "Not opened: only http, https and mailto links can be opened from the app ({url})."
        ));
    }
    open::that_detached(url.trim_start()).map_err(|e| format!("Could not open {url}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::is_allowed_url;

    #[test]
    fn web_and_mail_addresses_are_allowed_in_any_case() {
        assert!(is_allowed_url("https://example.com/a?b=c&d=e#f"));
        assert!(is_allowed_url("http://localhost:5173/"));
        assert!(is_allowed_url("HTTPS://EXAMPLE.COM"));
        assert!(is_allowed_url("mailto:someone@example.com"));
        assert!(is_allowed_url("  https://example.com"));
    }

    #[test]
    fn anything_that_could_launch_a_program_or_read_a_file_is_refused() {
        for url in [
            "file:///C:/Windows/System32/calc.exe",
            "C:\\Windows\\System32\\calc.exe",
            "javascript:alert(1)",
            "ms-settings:privacy",
            "vscode://file/c:/x",
            "data:text/html,<script>1</script>",
            "//example.com",
            "example.com",
            "",
        ] {
            assert!(!is_allowed_url(url), "{url:?} must be refused");
        }
    }

    #[test]
    fn an_empty_or_multi_line_address_is_refused() {
        assert!(!is_allowed_url("https://"));
        assert!(!is_allowed_url("mailto:"));
        assert!(!is_allowed_url("https://example.com\ncalc.exe"));
        assert!(!is_allowed_url("https://example.com\r\n"));
    }
}
