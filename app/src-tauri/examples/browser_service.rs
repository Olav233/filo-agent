//! The browser tools over stdio with a disposable profile, for core/tests/browser.test.js:
//! cargo run --locked --example browser_service -- [--headless]
fn main() -> std::io::Result<()> {
    let headless = std::env::args().any(|arg| arg == "--headless");
    filo_agent_lib::browser::mcp::run_standalone(headless)
}
