fn main() {
    // Darwin's kinfo_proc layout comes from the target SDK, not a Rust replica.
    if std::env::var("CARGO_CFG_TARGET_OS").unwrap() == "macos" {
        let source = "src/platform/group_darwin.c";
        println!("cargo:rerun-if-changed={source}");
        cc::Build::new().file(source).compile("custody_group");
    }
}
