// The desktop workspace includes an optional offline HTML renderer.
fn main() {
    println!("cargo::rustc-check-cfg=cfg(filo_desktop_viewer)");
    println!("cargo::rerun-if-changed=src/agent");
    if std::path::Path::new("src/agent/desktop_viewer.rs").is_file() {
        println!("cargo::rustc-cfg=filo_desktop_viewer");
    }
}
