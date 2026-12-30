use std::{
    hash::{DefaultHasher, Hash, Hasher},
    io::ErrorKind,
};

use filo_llm::ToolCall;
use serde_json::{Value, json};

use super::{Output, ToolExecution, output::MAX_LINES, repeated::Warnings, search};

#[derive(Clone, Copy)]
pub(super) enum Observation {
    Read(u64),
    Write(u64),
    Command { failure: u64, result: u64 },
    Failure(u64),
    Other,
}

// Compare three adjacent groups. Sorting preserves multiplicities without
// depending on the order in which a model lists independent files.
#[derive(Default)]
struct Cycles<const MAX_GROUP: usize, const SINGLE: usize = 3> {
    recent: Vec<(u64, u64)>,
    warned: Vec<u64>,
}

impl<const MAX_GROUP: usize, const SINGLE: usize> Cycles<MAX_GROUP, SINGLE> {
    fn push(&mut self, key: u64, round: u64) -> bool {
        if self.warned.contains(&key) {
            return false;
        }
        self.warned.clear();
        if self.recent.len() == (3 * MAX_GROUP).max(SINGLE) {
            self.recent.remove(0);
        }
        self.recent.push((key, round));
        if self.recent.len() >= SINGLE
            && self.recent[self.recent.len() - SINGLE..]
                .windows(2)
                .all(|pair| pair[0].0 == pair[1].0 && pair[0].1 != pair[1].1)
        {
            self.warned.push(key);
            self.recent.clear();
            return true;
        }
        for size in 2..=self.recent.len() / 3 {
            let tail = &self.recent[self.recent.len() - 3 * size..];
            // Repetition inside one assistant response
            // cannot yet be a reaction to a previous result.
            if tail[size - 1].1 == tail[size].1 || tail[2 * size - 1].1 == tail[2 * size].1 {
                continue;
            }
            let mut groups = [[0; MAX_GROUP]; 3];
            for (group, entries) in groups.iter_mut().zip(tail.chunks_exact(size)) {
                for (slot, (id, _)) in group.iter_mut().zip(entries) {
                    *slot = *id;
                }
                group[..size].sort_unstable();
            }
            if groups[0] == groups[1] && groups[1] == groups[2] {
                self.warned.extend_from_slice(&groups[0][..size]);
                self.recent.clear();
                return true;
            }
        }
        false
    }
}

// Per user input. Never retain raw arguments, file contents or error bodies here.
#[derive(Default)]
pub(in crate::agent) struct Feedback {
    repeated: Warnings,
    threshold: u32,
    previous: Option<u64>,
    count: u32,
    round: u64,
    // Allow a short, explicit recheck of one value before surfacing a hint.
    // Track repeated read batches up to this size.
    reads: Cycles<64, 4>,
    writes: Cycles<4>,
    // Keep validation outcomes across successful reads and writes. An edit can
    // repair one test and break another, cycling through several error reports.
    checks: Cycles<4>,
    // Round of the first failed command since the last write or other action.
    // Rereading after a failure looks like progress to the per-call checks.
    stalled_since: Option<u64>,
    stall_hints: u64,
}

/// Rounds without a write after a failed command before the first stall hint.
/// Later hints repeat at the same interval. Compaction can force legitimate
/// rereads, so only the absence of edits counts, not the number of reads.
const STALL_ROUNDS: u64 = 8;

impl Feedback {
    pub(in crate::agent) fn new(threshold: u32) -> Self {
        Self {
            threshold,
            ..Self::default()
        }
    }

    pub(in crate::agent) fn begin_round(&mut self) {
        self.round += 1;
        if self.threshold != 0 {
            self.repeated.begin_batch();
        }
    }

    // Process top-level calls in model order, before adding hints or replacing
    // large results with references.
    pub(super) fn finish(
        &mut self,
        call: &ToolCall,
        output: &mut ToolExecution,
        hint: Option<String>,
    ) {
        let mut hint = hint;
        if self.threshold != 0 {
            let text_only = output.record["message"]["content"]
                .as_array()
                .is_some_and(|parts| parts.len() == 1 && parts[0]["type"] == "text");
            let result = (text_only && call.arguments.get("forceFull") != Some(&Value::Bool(true)))
                .then_some((output.text.as_str(), output.is_error));
            if let Some(warning) = self.repeated.observe(call, result) {
                // Prefer the more specific failure diagnostic.
                hint.get_or_insert_with(|| warning.message(&call.name));
            }
        }
        output.add_feedback(hint);
    }

    pub(super) fn observe(&mut self, sample: Observation) -> Option<String> {
        if self.threshold == 0 {
            return None;
        }
        let failure = match sample {
            Observation::Command { failure, .. } | Observation::Failure(failure) => Some(failure),
            _ => None,
        };
        let reminder = self.consecutive(failure);
        let stall = self.stall(sample);
        if !matches!(sample, Observation::Read(_)) {
            self.reads = Cycles::default();
        }
        let hint = match sample {
            Observation::Read(id) => self.reads.push(id, self.round).then_some(
                "[Repeated reads returned the same evidence. Unless polling was requested, trace the key back to its source or try a different check.]",
            ),
            Observation::Write(id) => self.writes.push(id, self.round).then_some(
                "[Repeated writes returned to the same file contents. Verify the target and the failing assumption before another edit.]",
            ),
            Observation::Command { result, .. } => self.checks.push(result, self.round).then_some({
                if self.checks.warned.len() == 1 {
                    "[The command returned an unchanged failure across attempts. Recheck the failing assumption. Try a different diagnostic or explain the blocker.]"
                } else {
                    "[The same set of validation failures has recurred three times. Stop repeating this sequence. Compare the conflicting failures, try a different approach or explain the blocker.]"
                }
            }),
            Observation::Other | Observation::Failure(_) => {
                self.writes = Cycles::default();
                self.checks = Cycles::default();
                None
            }
        };
        let hints: Vec<String> = [reminder, hint.map(str::to_owned), stall]
            .into_iter()
            .flatten()
            .collect();
        (!hints.is_empty()).then(|| hints.join(" "))
    }

    fn stall(&mut self, sample: Observation) -> Option<String> {
        match sample {
            Observation::Command { .. } => {
                self.stalled_since.get_or_insert(self.round);
            }
            Observation::Write(_) | Observation::Other => {
                self.stalled_since = None;
                self.stall_hints = 0;
            }
            Observation::Read(_) | Observation::Failure(_) => (),
        }
        let idle = self.round - self.stalled_since?;
        if idle < STALL_ROUNDS * (self.stall_hints + 1) {
            return None;
        }
        self.stall_hints += 1;
        Some(if self.stall_hints == 1 {
            format!(
                "[No file has changed in {idle} rounds since a check failed. Rereading will not change the result. Make a specific edit based on the failure, run a different diagnostic, or stop and explain the blocker.]"
            )
        } else {
            format!(
                "[Still no change {idle} rounds after the failed check. Stop rereading. Tell the user what fails, what you verified and what you need.]"
            )
        })
    }

    fn consecutive(&mut self, failure: Option<u64>) -> Option<String> {
        if self.threshold == 0 {
            return None;
        }
        if failure.is_none() || failure != self.previous {
            self.previous = failure;
            self.count = 0;
        }
        failure?;
        self.count = self.count.saturating_add(1);
        if self.count < self.threshold {
            return None;
        }
        let hint = if self.count == self.threshold {
            "Check the arguments and error before retrying."
        } else {
            "Reconsider the approach or explain the blocker if it persists."
        };
        Some(format!(
            "[The same call has failed {} times. {hint}]",
            self.count
        ))
    }
}

pub(super) fn digest(value: impl Hash) -> u64 {
    let mut hasher = DefaultHasher::new();
    value.hash(&mut hasher);
    hasher.finish()
}

pub(super) fn observation(
    call: &ToolCall,
    paths: &[String],
    kind: Option<ErrorKind>,
    output: &Output,
    annotated: bool,
) -> Observation {
    let key = || signature(call, paths, kind, &output.details, &output.text);
    if output.is_error {
        let failure = key();
        return if call.name == "bash"
            && output.details["exitCode"].is_i64()
            && output.details["truncated"] != true
            && !annotated
        {
            Observation::Command {
                failure,
                result: digest((failure, &output.text)),
            }
        } else {
            Observation::Failure(failure)
        };
    }
    if let Some(id) = output.written {
        return Observation::Write(id);
    }
    if !annotated
        && output.extra.is_empty()
        && !paths.is_empty()
        && matches!(call.name.as_str(), "read" | "ls" | "find" | "grep")
        && call.arguments.get("forceFull") != Some(&Value::Bool(true))
    {
        return Observation::Read(key());
    }
    Observation::Other
}

pub(super) fn signature(
    call: &ToolCall,
    paths: &[String],
    kind: Option<ErrorKind>,
    details: &Value,
    text: &str,
) -> u64 {
    let mut args = Value::Object(call.arguments.clone());
    if let Some(path) = paths.first()
        && call.name != "bash"
    {
        let max = MAX_LINES as u64;
        let limit = |default: usize| args["limit"].as_u64().unwrap_or(default as u64);
        args = match call.name.as_str() {
            "read" => json!({"path":path,"offset":args["offset"].as_u64().unwrap_or(1),
                            "limit":limit(MAX_LINES).min(max)}),
            "ls" => json!({"path":path,"limit":limit(search::LIST_LIMIT)}),
            "find" => {
                json!({"path":path,"limit":limit(search::FIND_LIMIT),"pattern":args["pattern"]})
            }
            "grep" => {
                json!({"path":path,"limit":limit(search::GREP_LIMIT),"pattern":args["pattern"],
                "glob":args["glob"],"literal":args["literal"]==true,"ignoreCase":args["ignoreCase"]==true,
                "context":args["context"].as_u64().unwrap_or(0).min(max)})
            }
            _ => {
                args["path"] = json!(path);
                args
            }
        };
    }
    fingerprint(&call.name, &args, kind, details, text)
}

pub(super) fn fingerprint(
    name: &str,
    args: &Value,
    kind: Option<ErrorKind>,
    details: &Value,
    text: &str,
) -> u64 {
    let mut hash = DefaultHasher::new();
    name.hash(&mut hash);
    args.hash(&mut hash);
    kind.hash(&mut hash);
    if let Some(code) = details.get("exitCode").and_then(Value::as_i64) {
        code.hash(&mut hash);
    } else if matches!(kind, None | Some(ErrorKind::Other)) {
        text.hash(&mut hash);
    }
    hash.finish()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_consecutive_equal_failures_count_and_zero_disables_feedback() {
        let mut streak = Feedback::new(2);
        for value in [Some(1), Some(2), None, Some(2)] {
            assert!(streak.consecutive(value).is_none());
        }
        assert!(streak.consecutive(Some(2)).unwrap().contains("2 times"));
        assert!(streak.consecutive(Some(2)).unwrap().contains("Reconsider"));
        assert!(streak.consecutive(Some(3)).is_none());
        let mut off = Feedback::new(0);
        for _ in 0..5 {
            assert!(off.consecutive(Some(1)).is_none());
        }
    }

    #[test]
    fn search_uses_effective_defaults_and_shell_exits_have_distinct_keys() {
        let key = |args: Value| {
            let call = ToolCall {
                id: "unused".into(),
                name: "grep".into(),
                arguments: args.as_object().unwrap().clone(),
            };
            signature(
                &call,
                &["/work".into()],
                Some(ErrorKind::Other),
                &Value::Null,
                "pattern error",
            )
        };
        assert_eq!(
            key(json!({"pattern":"["})),
            key(json!({"pattern":"[","path":".","literal":false,"limit":search::GREP_LIMIT}))
        );
        assert_ne!(
            key(json!({"pattern":"["})),
            key(json!({"pattern":"[","literal":true}))
        );
        let shell = |exit| {
            fingerprint(
                "bash",
                &json!({"command":"test"}),
                None,
                &json!({"exitCode":exit}),
                "",
            )
        };
        assert_ne!(shell(1), shell(2));
    }

    #[test]
    fn read_streak_uses_effective_paths_ranges_and_error_kinds() {
        let key = |args: Value, kind| {
            let call = ToolCall {
                id: "unused".into(),
                name: "read".into(),
                arguments: args.as_object().unwrap().clone(),
            };
            signature(
                &call,
                &["/work/x".into()],
                Some(kind),
                &Value::Null,
                "error",
            )
        };
        let original = key(json!({"path":"x"}), ErrorKind::NotFound);
        assert_eq!(
            original,
            key(
                json!({"path":"./x","limit":2500,"offset":1,"forceFull":true}),
                ErrorKind::NotFound
            )
        );
        assert_ne!(
            original,
            key(json!({"path":"x","offset":2}), ErrorKind::NotFound)
        );
        assert_ne!(
            original,
            key(json!({"path":"x"}), ErrorKind::PermissionDenied)
        );
    }

    #[test]
    fn alternating_validation_failures_survive_edits_but_not_success() {
        let mut state = Feedback::new(2);
        let mut verify = |result, reset| {
            state.begin_round();
            if reset {
                state.observe(Observation::Other);
            }
            state.observe(Observation::Read(result));
            state.observe(Observation::Write(result));
            state.observe(Observation::Command { failure: 7, result })
        };
        for result in [11, 12, 11, 12] {
            assert!(verify(result, false).is_none());
        }
        assert!(verify(11, true).is_none());
        for result in [12, 11, 12, 11] {
            assert!(verify(result, false).is_none());
        }
        assert!(verify(12, false).unwrap().contains("different"));
        assert!(verify(11, false).is_none());
        assert!(verify(12, false).is_none());
        for result in 30..50 {
            assert!(verify(result, false).is_none());
        }
    }

    #[test]
    fn unchanged_command_results_survive_intervening_reads_and_edits() {
        let mut state = Feedback::new(2);
        let check = |result| Observation::Command { failure: 7, result };
        for (i, result) in [11, 11, 12, 12, 12, 12].into_iter().enumerate() {
            state.begin_round();
            assert!(state.observe(Observation::Read(1)).is_none());
            assert!(state.observe(Observation::Write(i as u64)).is_none());
            let hint = state.observe(check(result));
            assert_eq!(hint.is_some(), i == 4);
            if let Some(hint) = hint {
                assert!(hint.contains("unchanged failure"));
            }
        }
        state.observe(Observation::Other);
        state.begin_round();
        assert!(state.observe(check(12)).is_none());
    }

    #[test]
    fn progress_uses_the_observed_text_and_effective_range() {
        let mut state = Feedback::new(2);
        let mut read = |offset, text| {
            state.begin_round();
            let call = ToolCall {
                name: "read".into(),
                id: "r".into(),
                arguments: json!({"path":"a","offset":offset})
                    .as_object()
                    .unwrap()
                    .clone(),
            };
            state.observe(observation(
                &call,
                &["/a".to_string()],
                None,
                &Output::text(text),
                false,
            ))
        };
        for (offset, text) in [
            (1, "a"),
            (1, "a"),
            (1, "a"),
            (1, "b"),
            (2, "b"),
            (2, "b"),
            (2, "b"),
        ] {
            assert!(read(offset, text.to_owned()).is_none());
        }
        assert!(read(2, "b".to_owned()).unwrap().contains("Repeated reads"));
    }

    #[test]
    fn rereading_after_a_failed_check_without_edits_is_a_stall() {
        let mut state = Feedback::new(2);
        let failed = Observation::Command {
            failure: 7,
            result: 1,
        };
        state.begin_round();
        assert!(state.observe(failed).is_none());
        let mut hints = Vec::new();
        for round in 1..=24u64 {
            state.begin_round();
            // Distinct reads, so only the stall rule can fire.
            for file in 0..5 {
                if let Some(hint) = state.observe(Observation::Read(round * 10 + file)) {
                    hints.push((round, hint));
                }
            }
        }
        let rounds: Vec<_> = hints.iter().map(|(round, _)| *round).collect();
        assert_eq!(rounds, [8, 16, 24]);
        assert!(hints[0].1.contains("No file has changed in 8 rounds"));
        assert!(hints[1].1.contains("Stop rereading"));

        // An edit is progress. So is any other action, such as a passing check.
        for reset in [Observation::Write(1), Observation::Other] {
            state.begin_round();
            state.observe(failed);
            state.observe(reset);
            for round in 0..20 {
                state.begin_round();
                assert!(state.observe(Observation::Read(1000 + round)).is_none());
            }
        }
    }

    #[test]
    fn reads_without_a_failed_check_and_disabled_feedback_never_stall() {
        let mut state = Feedback::new(2);
        let mut off = Feedback::new(0);
        off.begin_round();
        off.observe(Observation::Command {
            failure: 7,
            result: 1,
        });
        for round in 0..30 {
            state.begin_round();
            off.begin_round();
            assert!(state.observe(Observation::Read(round)).is_none());
            assert!(off.observe(Observation::Read(round)).is_none());
        }
    }

    #[test]
    fn one_reply_is_not_a_loop_and_same_files_with_different_multiplicities_do_not_match() {
        let mut state = Feedback::new(2);
        state.begin_round();
        for _ in 0..60 {
            assert!(state.observe(Observation::Read(1)).is_none());
        }
        state.observe(Observation::Other);
        for batch in [[1, 1, 2], [1, 2, 2], [2, 1, 1]] {
            state.begin_round();
            for v in batch {
                assert!(state.observe(Observation::Read(v)).is_none());
            }
        }
    }
}
