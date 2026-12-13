//! Entry point for the Filo agent process.

fn main() -> std::io::Result<()> {
    let fault_thread = if cfg!(debug_assertions) {
        std::env::var("FILO_DEBUG_PANIC_THREAD").ok()
    } else {
        None
    };
    let agent = filo_agent::agent::Agent::new(fault_thread);
    filo_agent::rpc::run_stdio(move |command, connection| agent.dispatch(command, connection))
}
