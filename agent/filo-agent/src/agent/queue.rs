//! The actor accepts inputs while its model future is waiting at I/O boundaries.

use std::{
    collections::VecDeque,
    sync::{Arc, Mutex},
};

use filo_protocol::{requests::TurnBehavior, types::Queue};
use serde_json::json;

use super::{actor::TurnInput, model_loop::SeedSource};

#[derive(Default)]
pub(super) struct TurnQueue(Mutex<State>);

#[derive(Default)]
struct State {
    steering: VecDeque<TurnInput>,
    follow_up: VecDeque<TurnInput>,
    sealed: bool,
    seed: Option<Arc<SeedSource>>,
}

impl TurnQueue {
    pub(super) fn push(&self, mut input: TurnInput) -> Result<Queue, &'static str> {
        let mut state = self.0.lock().unwrap();
        if state.sealed {
            return Err("The turn is settling");
        }
        if state.steering.len() + state.follow_up.len() >= 32 {
            return Err("The input queue is full");
        }
        match input.behavior.take() {
            Some(TurnBehavior::Steer) => state.steering.push_back(input),
            Some(TurnBehavior::FollowUp) => state.follow_up.push_back(input),
            None => return Err("behavior is required while a turn is active"),
        }
        Ok(state.snapshot())
    }

    pub(super) fn next(&self, finishing: bool) -> Option<(TurnInput, Queue)> {
        let mut state = self.0.lock().unwrap();
        let next = state.steering.pop_front().or_else(|| {
            if finishing {
                state.follow_up.pop_front()
            } else {
                None
            }
        });
        if finishing && next.is_none() {
            state.sealed = true;
        }
        next.map(|input| (input, state.snapshot()))
    }

    pub(super) fn skip_batch(&self, completed_batch: bool) -> bool {
        let state = self.0.lock().unwrap();
        // A targeted correction may arrive during generation, before even
        // the first tool has started. Preserve ordinary chat's batch policy.
        state
            .steering
            .iter()
            .any(|input| completed_batch || input.expected_turn_id.is_some())
    }

    pub(super) fn set_seed(&self, source: Option<SeedSource>) {
        self.0.lock().unwrap().seed = source.map(Arc::new);
    }

    pub(super) fn seed(&self) -> Option<Arc<SeedSource>> {
        self.0.lock().unwrap().seed.clone()
    }

    pub(super) fn clear(&self, seal: bool) -> Queue {
        let mut state = self.0.lock().unwrap();
        let removed = state.snapshot();
        state.steering.clear();
        state.follow_up.clear();
        state.sealed |= seal;
        if seal {
            state.seed = None;
        }
        removed
    }
}

impl State {
    fn snapshot(&self) -> Queue {
        // Context fragments may include hidden instructions. Only input is reflected to the UI.
        let visible = |input: &TurnInput| json!({"input":input.input});
        Queue {
            steering: self.steering.iter().map(visible).collect(),
            follow_up: self.follow_up.iter().map(visible).collect(),
        }
    }
}

pub(super) fn empty() -> Queue {
    Queue {
        steering: Vec::new(),
        follow_up: Vec::new(),
    }
}
