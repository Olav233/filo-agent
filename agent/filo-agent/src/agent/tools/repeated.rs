//! Per-input tool warnings. Only digests survive a batch.
use std::collections::{HashSet, VecDeque};

use filo_llm::ToolCall;
use sha2::{Digest, Sha256};

use super::super::repetition::{Fingerprint, call_key};

const WINDOW: usize = 10;
const MAX_WARNINGS: usize = 3;

#[derive(Debug, PartialEq)]
pub(super) enum Warning {
    Call,
    Result,
}

impl Warning {
    pub(super) fn message(self, name: &str) -> String {
        match self {
            Self::Call => format!(
                "[Three consecutive {name} calls used identical arguments. Change the approach or explain what is blocking progress.]"
            ),
            Self::Result => format!(
                "[The same {name} call returned the same result again. Use the evidence already gathered and try a different step unless polling is intentional.]"
            ),
        }
    }
}

#[derive(Default)]
pub(super) struct Warnings {
    last: Option<Fingerprint>,
    streak: usize,
    batches: VecDeque<HashSet<Fingerprint>>,
    warned: HashSet<Fingerprint>,
    emitted: usize,
}

impl Warnings {
    pub(super) fn begin_batch(&mut self) {
        if self.emitted == MAX_WARNINGS {
            return;
        }
        if self.batches.len() == WINDOW {
            self.batches.pop_back();
        }
        self.batches.push_front(HashSet::new());
    }

    pub(super) fn observe(
        &mut self,
        call: &ToolCall,
        result: Option<(&str, bool)>,
    ) -> Option<Warning> {
        if self.emitted == MAX_WARNINGS {
            return None;
        }
        let key = call_key(call);
        self.streak = if self.last == Some(key) {
            self.streak + 1
        } else {
            1
        };
        self.last = Some(key);
        let mut warning = (self.streak == 3).then_some(Warning::Call);
        if let Some((text, error)) = result
            && !matches!(call.name.as_str(), "collect_worker" | "read_worker_report")
        {
            let pair: Fingerprint = Sha256::new()
                .chain_update(key)
                .chain_update([u8::from(error)])
                .chain_update(text)
                .finalize()
                .into();
            if self.batches.front_mut()?.insert(pair)
                && self
                    .batches
                    .iter()
                    .skip(1)
                    .any(|batch| batch.contains(&pair))
                && self.warned.insert(pair)
            {
                warning.get_or_insert(Warning::Result);
            }
        }
        if warning.is_some() {
            self.emitted += 1;
            if self.emitted == MAX_WARNINGS {
                self.batches.clear();
            }
        }
        warning
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn read(path: &str) -> ToolCall {
        ToolCall {
            id: "id".into(),
            name: "read".into(),
            arguments: serde_json::from_value(serde_json::json!({"path":path})).unwrap(),
        }
    }

    #[test]
    fn count_distinct_batches_keep_ten_and_warn_once_per_pair() {
        let mut guard = Warnings::default();
        let a = read("a");
        guard.begin_batch();
        assert_eq!(guard.observe(&a, Some(("value", false))), None);
        assert_eq!(guard.observe(&a, Some(("value", false))), None);
        assert_eq!(guard.observe(&read("b"), Some(("value", false))), None);
        for i in 0..8 {
            guard.begin_batch();
            assert_eq!(
                guard.observe(&read(&i.to_string()), Some(("value", false))),
                None
            );
        }
        guard.begin_batch();
        assert_eq!(
            guard.observe(&a, Some(("value", false))),
            Some(Warning::Result)
        );
        guard.begin_batch();
        assert_eq!(guard.observe(&read("b"), Some(("value", false))), None);
        assert_eq!(guard.observe(&a, Some(("value", false))), None);
    }

    #[test]
    fn same_call_changes_and_polling_have_separate_semantics() {
        let mut guard = Warnings::default();
        let mut poll = read("a");
        poll.name = "collect_worker".into();
        for i in 0..4 {
            guard.begin_batch();
            assert_eq!(
                guard.observe(&poll, Some(("waiting", false))),
                (i == 2).then_some(Warning::Call)
            );
        }
        for i in 0..4 {
            guard.begin_batch();
            assert_eq!(
                guard.observe(&read("x"), Some((&i.to_string(), false))),
                (i == 2).then_some(Warning::Call)
            );
        }
        guard.begin_batch();
        assert_eq!(
            guard.observe(&read("x"), Some(("0", false))),
            Some(Warning::Result)
        );
        for _ in 0..4 {
            guard.begin_batch();
            assert!(guard.observe(&read("y"), Some(("same", false))).is_none());
        }
    }
}
