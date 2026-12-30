//! Per-turn counters and the short-interval auto-compaction limit.
use serde_json::{Value, json};

use super::Draft;

#[derive(Default)]
pub(in crate::agent) struct Activity {
    pub requests: usize,
    pub tool_rounds: usize,
    pub tools: usize,
    pub references: usize,
    pub(super) after: Option<usize>,
    rapid: usize,
}

impl Activity {
    fn next_rapid_count(&self) -> usize {
        if self.after.is_some() && self.tool_rounds < 3 {
            self.rapid + 1
        } else {
            0
        }
    }

    pub(super) fn would_refill_too_fast(&self) -> bool {
        self.next_rapid_count() >= 3
    }

    pub(super) fn checkpoint(&mut self, draft: &Draft, before: usize) -> Value {
        let interval = std::mem::take(self);
        self.rapid = interval.next_rapid_count();
        let sum = |key: &str| {
            draft
                .usage
                .iter()
                .filter_map(|row| row["usage"][key].as_u64())
                .sum::<u64>()
        };
        json!({
            "requests":interval.requests, "toolRounds":interval.tool_rounds,
            "tools":interval.tools, "references":interval.references,
            "growth":interval.after.map(|after| before.saturating_sub(after)),
            "rapidRefills":self.rapid, "summaryRequests":draft.requests,
            "usageReports":draft.usage.len(), "summaryInput":sum("input"), "summaryOutput":sum("output"),
        })
    }
}

// Only return numeric fields from the selected branch. The following response
// carries the measured post-commit input; no extra journal row is needed.
pub(in crate::agent) fn last_compaction(path: &[&Value]) -> Option<Value> {
    let index = path.iter().rposition(|row| row["type"] == "compaction")?;
    let checkpoint = path[index];
    let metrics = checkpoint["details"].get("filoMetrics")?.as_object()?;
    let mut result = json!({"estimatedBefore":checkpoint["tokensBefore"].as_u64()});
    for key in [
        "requests",
        "toolRounds",
        "tools",
        "references",
        "growth",
        "rapidRefills",
        "summaryRequests",
        "usageReports",
        "summaryInput",
        "summaryOutput",
    ] {
        result[key] = json!(metrics.get(key).and_then(Value::as_u64));
    }
    if result["rapidRefills"].as_u64().is_some_and(|n| n >= 3) {
        result["warning"] = json!("rapid_refill");
    }
    let tools = result["tools"].as_u64().unwrap_or_default();
    if tools > 0 {
        result["referenceRate"] = json!(result["references"].as_f64()? / tools as f64);
    }
    if let Some(row) = path[index + 1..]
        .iter()
        .find(|row| row["message"]["role"] == "assistant")
    {
        let usage = &row["message"]["usage"];
        if let Some(input) = usage["input"].as_u64().filter(|n| *n > 0) {
            result["firstInputTokens"] = json!(input);
            if usage["cacheReadReported"] != false
                && let Some(hit) = usage["cacheRead"].as_u64()
            {
                result["firstCacheHitRate"] = json!(hit as f64 / input as f64);
            }
        }
    }
    Some(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rapid_refills_reset_on_a_long_interval_and_missing_cache_is_unknown() {
        let mut activity = Activity::default();
        let draft = Draft {
            summary: String::new(),
            details: json!({}),
            requests: 1,
            usage: Vec::new(),
        };
        for (rounds, expected) in [(1, 0), (2, 1), (1, 2), (2, 3), (3, 0), (1, 1)] {
            activity.tool_rounds = rounds;
            assert_eq!(activity.would_refill_too_fast(), expected >= 3);
            // Also cover existing journals from before the breaker was enabled.
            let metrics = activity.checkpoint(&draft, 8500);
            assert_eq!(metrics["rapidRefills"], expected);
            let checkpoint = json!({"type":"compaction","details":{"filoMetrics":metrics}});
            let response = json!({"message":{"role":"assistant","usage":{
                "input":1200,"cacheRead":0,"cacheReadReported":false
            }}});
            let stats = last_compaction(&[&checkpoint, &response]).unwrap();
            assert_eq!(stats.get("warning").is_some(), expected >= 3);
            assert_eq!(stats["firstInputTokens"], 1200);
            assert!(stats.get("firstCacheHitRate").is_none());
            activity.after = Some(4000);
        }
    }
}
