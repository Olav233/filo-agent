use std::{io, sync::OnceLock};

use serde::Deserialize;
use serde_json::Value;
use wasmi::{
    Caller, Config, Engine, Extern, Linker, Memory, Module, Store, StoreLimits, StoreLimitsBuilder,
    TrapCode, TypedFunc,
};

const GUEST: &[u8] = include_bytes!(concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/ptc-guest/quickjs.wasm"
));
const INPUT_LIMIT: usize = 1024 * 1024;
const OUTPUT_LIMIT: usize = 256 * 1024;
const MEMORY_LIMIT: usize = 16 * 1024 * 1024;
const INSTRUCTION_LIMIT: u64 = 150_000_000;
const WASI: &str = "wasi_snapshot_preview1";
const BAD_FD: i32 = 8;
const BAD_ADDRESS: i32 = 21;

#[derive(Debug, Deserialize)]
#[serde(tag = "state", rename_all = "lowercase")]
pub(super) enum Step {
    Calls { calls: Vec<Call> },
    Done { text: String },
    Error { error: String },
}

#[derive(Debug, Deserialize)]
pub(super) struct Call {
    pub id: u32,
    pub name: String,
    pub args: Value,
}

pub(super) struct Sandbox {
    store: Store<StoreLimits>,
    memory: Memory,
    input: usize,
    output: TypedFunc<(), u32>,
    step: TypedFunc<u32, u32>,
}

impl Sandbox {
    pub fn new() -> io::Result<Self> {
        static RUNTIME: OnceLock<Result<(Engine, Module), String>> = OnceLock::new();
        let (engine, module) = RUNTIME
            .get_or_init(|| {
                let mut config = Config::default();
                config.consume_fuel(true);
                let engine = Engine::new(&config);
                let module = Module::new(&engine, GUEST).map_err(|error| error.to_string())?;
                Ok((engine, module))
            })
            .as_ref()
            .map_err(|_| io::Error::other("Could not load the QuickJS sandbox"))?;
        let mut store = Store::new(
            engine,
            StoreLimitsBuilder::new()
                .memory_size(MEMORY_LIMIT)
                .instances(1)
                .memories(1)
                .tables(1)
                .build(),
        );
        store.limiter(|limits| limits);
        store.set_fuel(INSTRUCTION_LIMIT).map_err(wasm_error)?;
        let mut linker = Linker::new(engine);
        // No WASI context is installed. These four imports cannot see any host resources.
        linker
            .func_wrap(WASI, "clock_time_get", zero_clock)
            .map_err(wasm_error)?;
        linker
            .func_wrap(WASI, "fd_close", |_: i32| BAD_FD)
            .map_err(wasm_error)?;
        linker
            .func_wrap(WASI, "fd_seek", |_: i32, _: i64, _: i32, _: i32| BAD_FD)
            .map_err(wasm_error)?;
        linker
            .func_wrap(WASI, "fd_write", |_: i32, _: i32, _: i32, _: i32| BAD_FD)
            .map_err(wasm_error)?;
        let instance = linker
            .instantiate_and_start(&mut store, module)
            .map_err(wasm_error)?;
        instance
            .get_typed_func::<(), ()>(&store, "_initialize")
            .map_err(wasm_error)?
            .call(&mut store, ())
            .map_err(wasm_error)?;
        let memory = instance
            .get_memory(&store, "memory")
            .ok_or_else(|| io::Error::other("QuickJS sandbox memory is unavailable"))?;
        let input = instance
            .get_typed_func::<(), u32>(&store, "ptc_input")
            .map_err(wasm_error)?
            .call(&mut store, ())
            .map_err(wasm_error)? as usize;
        let output = instance
            .get_typed_func::<(), u32>(&store, "ptc_output")
            .map_err(wasm_error)?;
        let step = instance
            .get_typed_func::<u32, u32>(&store, "ptc_step")
            .map_err(wasm_error)?;
        Ok(Self {
            store,
            memory,
            input,
            output,
            step,
        })
    }

    pub fn step(&mut self, command: &Value) -> io::Result<Step> {
        let input = serde_json::to_vec(command).map_err(io::Error::other)?;
        if input.len() > INPUT_LIMIT {
            return Err(io::Error::other("Sandbox input limit exceeded"));
        }
        self.memory
            .write(&mut self.store, self.input, &input)
            .map_err(|_| io::Error::other("Invalid sandbox input buffer"))?;
        let length = self
            .step
            .call(&mut self.store, input.len() as u32)
            .map_err(wasm_error)? as usize;
        let start = self.output.call(&mut self.store, ()).map_err(wasm_error)? as usize;
        let bytes = (length <= OUTPUT_LIMIT)
            .then(|| start.checked_add(length))
            .flatten()
            .and_then(|end| self.memory.data(&self.store).get(start..end))
            .ok_or_else(|| io::Error::other("Invalid sandbox output buffer"))?;
        serde_json::from_slice(bytes).map_err(|_| io::Error::other("Invalid sandbox result"))
    }
}

fn zero_clock(mut caller: Caller<'_, StoreLimits>, _: i32, _: i64, address: u32) -> i32 {
    match caller.get_export("memory") {
        Some(Extern::Memory(memory))
            if memory.write(&mut caller, address as usize, &[0; 8]).is_ok() =>
        {
            0
        }
        _ => BAD_ADDRESS,
    }
}

fn wasm_error(error: impl Into<wasmi::Error>) -> io::Error {
    let error = error.into();
    match error.as_trap_code() {
        Some(TrapCode::OutOfFuel) => io::Error::other("Sandbox instruction limit exceeded"),
        Some(TrapCode::MemoryOutOfBounds) => io::Error::other("Sandbox memory limit exceeded"),
        _ => io::Error::other(format!("QuickJS sandbox failed: {error}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn guest_can_resume_promises_without_access_to_the_host() {
        let mut sandbox = Sandbox::new().unwrap();
        let Step::Calls { calls } = sandbox.step(&json!({
            "code": "const rows = await Promise.all([tools.read({path:'a'}), tools.read({path:'b'})]); return [typeof fetch, typeof process, typeof require, rows[0].text, rows[1].error];",
            "names":["read"]
        })).unwrap() else {
            panic!("expected a batch");
        };
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].args["path"], "a");
        let result = sandbox
            .step(&json!({"replies":[
                {"id":calls[0].id,"value":{"ok":true,"text":"A"}},
                {"id":calls[1].id,"value":{"ok":false,"error":"denied"}}
            ]}))
            .unwrap();
        let Step::Done { text } = result else {
            panic!("expected a final value, got {result:?}");
        };
        assert_eq!(
            text,
            r#"["undefined","undefined","undefined","A","denied"]"#
        );
        let import = Sandbox::new().unwrap().step(&json!({
            "code": "try { await import('std'); return 'available'; } catch { return 'blocked'; }",
            "names": []
        })).unwrap();
        assert!(matches!(import, Step::Done { text } if text == "blocked"));
    }

    #[test]
    fn sandbox_bounds_cpu_and_memory() {
        let mut sandbox = Sandbox::new().unwrap();
        let failure = sandbox.step(&json!({"code":"while (true) {}", "names":[]}));
        assert!(
            failure
                .err()
                .unwrap()
                .to_string()
                .contains("instruction limit")
        );

        let mut sandbox = Sandbox::new().unwrap();
        let step = sandbox
            .step(
                &json!({"code":"return new ArrayBuffer(64 * 1024 * 1024).byteLength;", "names":[]}),
            )
            .unwrap();
        assert!(matches!(step, Step::Error { error } if error.contains("memory")));
    }
}
