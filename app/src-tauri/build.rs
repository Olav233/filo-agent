fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        println!("cargo:rerun-if-changed=icons/icon.ico");
        let windows = tauri_build::WindowsAttributes::new()
            .append_rc_content("STRINGTABLE\nBEGIN\n  101 \"Filo Agent\"\nEND");
        tauri_build::try_build(tauri_build::Attributes::new().windows_attributes(windows))
            .expect("failed to build Windows resources");
        return;
    }
    tauri_build::build()
}
