//! Opening a link from the app in the operator's own browser or mail client.
//!
//! Transcripts and terminal output contain links written by a model or copied from a file, so
//! the address is untrusted. Two independent things keep it from running a command:
//!
//!   1. Only http, https and mailto addresses are accepted, and what is handed to the system is
//!      the parsed address written out again, with every character that could end a quoted
//!      argument percent-encoded. The original text never leaves this module.
//!   2. On Windows the `open` crate must use ShellExecute. Without its
//!      `shellexecute-on-windows` feature it runs `cmd /c start "" "<url>"`, where a quote in
//!      the address starts a new command. A test below pins the feature.

use tauri::Url;

/// The address to hand to the operating system, or why it is refused.
pub fn safe_url(raw: &str) -> Result<String, &'static str> {
    const REFUSED: &str = "only http, https and mailto links can be opened from the app";
    // The parser silently drops tabs and newlines, so refuse them first: an address that needs
    // them removed is not the address the operator saw.
    if raw.chars().any(char::is_control) {
        return Err("the link contains control characters");
    }
    let url = Url::parse(raw.trim()).map_err(|_| REFUSED)?;
    match url.scheme() {
        "http" | "https" if url.host_str().is_some_and(|h| !h.is_empty()) => {}
        "mailto" if !url.path().is_empty() => {}
        _ => return Err(REFUSED),
    }
    // The parser encodes most of these already, but not in every part of every scheme.
    let mut out = String::with_capacity(url.as_str().len());
    for c in url.as_str().chars() {
        match c {
            '"' | '\'' | '`' | ' ' | '<' | '>' | '|' | '^' | '\\' | '{' | '}' => {
                out.push_str(&format!("%{:02X}", c as u32));
            }
            c => out.push(c),
        }
    }
    Ok(out)
}

/// Opens `url` with the system's default handler. Rejects with a plain sentence the UI shows.
#[tauri::command]
pub async fn open_external(url: String) -> Result<(), String> {
    let safe = safe_url(&url).map_err(|why| format!("Not opened: {why} ({url})."))?;
    open::that_detached(&safe).map_err(|e| format!("Could not open {safe}: {e}"))
}

#[cfg(test)]
mod tests {
    use super::safe_url;

    #[test]
    fn web_and_mail_addresses_pass_through_usable() {
        for (raw, want) in [
            (
                "https://example.com/a?b=c&d=e#f",
                "https://example.com/a?b=c&d=e#f",
            ),
            ("http://localhost:5173/", "http://localhost:5173/"),
            ("HTTPS://EXAMPLE.COM/Path", "https://example.com/Path"),
            ("mailto:someone@example.com", "mailto:someone@example.com"),
            ("  https://example.com/x ", "https://example.com/x"),
            ("https://example.com/a%20b", "https://example.com/a%20b"),
        ] {
            assert_eq!(safe_url(raw).as_deref(), Ok(want), "{raw:?}");
        }
    }

    #[test]
    fn anything_that_could_launch_a_program_or_read_a_file_is_refused() {
        for raw in [
            "file:///C:/Windows/System32/calc.exe",
            "C:\\Windows\\System32\\calc.exe",
            "javascript:alert(1)",
            "ms-settings:privacy",
            "vscode://file/c:/x",
            "data:text/html,<script>1</script>",
            "//example.com",
            "example.com",
            "https://",
            "mailto:",
            "",
            "--help",
        ] {
            assert!(safe_url(raw).is_err(), "{raw:?} must be refused");
        }
    }

    #[test]
    fn control_characters_are_refused_rather_than_dropped() {
        for raw in [
            "https://example.com\ncalc.exe",
            "https://exam\tple.com",
            "https://example.com/\r\n",
            "https://example.com/\0",
        ] {
            assert!(safe_url(raw).is_err(), "{raw:?} must be refused");
        }
    }

    /// What reaches the system can never close a quoted argument, in any part of the address.
    #[test]
    fn no_accepted_address_can_end_a_quoted_argument() {
        for raw in [
            "https://a.example/\" & calc & rem \"",
            "https://a.example/?q=\" & calc & rem \"",
            "https://a.example/#\" & calc & rem \"",
            "https://u\":p\"@a.example/",
            "https://a.example/`calc`?x=$(calc)|calc^>out<in",
            "mailto:a\" --evil \"b@example.com",
            "mailto:a@example.com?subject=\" & calc \"",
            "https://a.example/'; calc; '",
        ] {
            if let Ok(out) = safe_url(raw) {
                assert!(
                    !out.contains(['"', '\'', '`', ' ', '<', '>', '|', '^', '\\']),
                    "{raw:?} became {out:?}"
                );
            }
        }
        // The address found in review must not survive with its quote, wherever it parses.
        assert!(!safe_url("https://a.example/\" & calc & rem \"")
            .expect("a path may contain anything, encoded")
            .contains('"'));
        // As a host it is not a valid address at all.
        assert!(safe_url("https://a\" & calc & rem \"").is_err());
    }

    /// `tauri-plugin-shell` used to turn this feature on for us; removing that plugin silently
    /// switched the `open` crate back to `cmd /c start`.
    #[test]
    fn the_open_crate_must_not_go_through_cmd_on_windows() {
        let manifest = include_str!("../Cargo.toml");
        let line = manifest
            .lines()
            .find(|l| l.trim_start().starts_with("open ="))
            .expect("the open dependency");
        assert!(line.contains("shellexecute-on-windows"), "{line}");
    }
}
