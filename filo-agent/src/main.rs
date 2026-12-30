//! Entry point for the Filo agent process.

mod cli;

fn main() -> std::io::Result<()> {
    if std::env::args_os().len() > 1 {
        return cli::run();
    }
    let fault_thread = if cfg!(debug_assertions) {
        std::env::var("FILO_DEBUG_PANIC_THREAD").ok()
    } else {
        None
    };
    let agent = filo_agent::agent::Agent::new(fault_thread);
    filo_agent::rpc::run_stdio(move |command, connection| agent.dispatch(command, connection))
}
