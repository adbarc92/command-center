fn main() {
    // `bundle.resources` ships `../agent-host/stage/`, which only `npm run build:agent-host`
    // fills (`tauri build` runs it first). tauri-build stops on a missing resource path and skips
    // an empty folder, so a plain `cargo build` or `cargo test` needs the folder to exist.
    let _ = std::fs::create_dir_all("../agent-host/stage");
    tauri_build::build()
}
