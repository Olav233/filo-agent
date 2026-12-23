//! Keep quota traffic in the model proxy. Only numeric meters, bounded error
//! codes, timestamps and known units cross the webview boundary.
use super::*;
use chrono::{DateTime, Utc};
use hyper::HeaderMap;

#[cfg(test)]
#[path = "quota_tests.rs"]
mod tests;

const CODEX_USAGE: &str = "https://chatgpt.com/backend-api/wham/usage";
const MINUTE: i64 = 60_000;
const MONTH: i64 = -1;
const PERIODS: [i64; 4] = [300, 1440, 10080, MONTH];

#[derive(Default)]
struct Sample {
    windows: Vec<Value>,
    balances: Vec<Value>,
    issue: Option<&'static str>,
    updated: i64,
    attempted: i64,
}

#[derive(Default)]
pub(super) struct Quota {
    samples: Arc<Mutex<HashMap<String, Sample>>>,
    refresh: tokio::sync::Mutex<()>,
}

fn decimal(v: &Value) -> Option<String> {
    if v.is_number() {
        return Some(v.to_string());
    }
    let raw = v.as_str()?;
    let unsigned = raw.strip_prefix('-').unwrap_or(raw);
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let valid = unsigned
        .split_once('.')
        .map_or_else(|| digits(unsigned), |(a, b)| digits(a) && digits(b));
    (raw.len() <= 96 && valid).then(|| raw.into())
}

fn dollars(v: &Value) -> Value {
    let Some(s) = decimal(v).filter(|s| !s.contains('.')) else {
        return Value::Null;
    };
    let sign = if s.starts_with('-') { "-" } else { "" };
    let digits = format!("{:0>5}", s.trim_start_matches('-'));
    let (whole, fraction) = digits.split_at(digits.len() - 4);
    json!(format!("{sign}{whole}.{fraction}"))
}

fn num(v: &Value) -> Option<f64> {
    v.as_f64()
        .or_else(|| v.as_str()?.trim().parse().ok())
        .filter(|n| n.is_finite() && *n >= 0.)
}
fn reset(v: &Value) -> Option<i64> {
    let ms = if let Some(n) = num(v) {
        (if n < 1e12 { n * 1000. } else { n }) as i64
    } else {
        DateTime::parse_from_rfc3339(v.as_str()?)
            .ok()?
            .timestamp_millis()
    };
    (ms > 0 && ms <= 8_640_000_000_000_000).then_some(ms)
}
fn period(v: &Value) -> i64 {
    match v.as_str() {
        Some("daily") => 1440,
        Some("weekly") => 10080,
        Some("monthly") => MONTH,
        _ => 0,
    }
}
fn minutes(value: f64) -> i64 {
    if value.fract() == 0. && value > 0. {
        value as i64
    } else {
        0
    }
}
fn meter(period: i64, percent: f64, end: &Value, unit: &str) -> Option<Value> {
    if !PERIODS.contains(&period) || !(0.0..=100.0).contains(&percent) {
        return None;
    }
    let mut row = json!({"percent":percent,"resetAt":reset(end),"unit":unit});
    if period == MONTH {
        row["period"] = json!("month");
    } else {
        row["minutes"] = json!(period);
    }
    Some(row)
}
fn used(period: i64, amount: &Value, end: &Value, unit: &str) -> Option<Value> {
    meter(period, (100. - num(amount)?).max(0.), end, unit)
}
fn remaining(period: i64, left: &Value, limit: &Value, end: &Value, unit: &str) -> Option<Value> {
    let (left, limit) = (num(left)?, num(limit)?);
    if limit <= 0. || left > limit {
        return None;
    }
    let mut w = meter(period, left / limit * 100., end, unit)?;
    w["remaining"] = json!(left);
    w["total"] = json!(limit);
    Some(w)
}
fn entries(v: &Value) -> impl Iterator<Item = &Value> {
    v.as_array().into_iter().flatten().take(256)
}
impl Sample {
    fn view(&self) -> Value {
        json!({"windows":self.windows,"balances":self.balances,"issue":self.issue,"updatedAt":self.updated})
    }
    fn wallet(&mut self, currency: &str, value: &Value, grant: &Value, cash: &Value) {
        if let Some(amount) = decimal(value) {
            self.balances.push(json!({"currency":currency,"total":amount,"granted":decimal(grant),"toppedUp":decimal(cash)}));
        }
    }
    fn read(&mut self, kind: &str, b: &Value, model: &str) {
        let nil = &Value::Null;
        let data = &b["data"];
        match kind {
            "codex" => {
                for field in ["primary_window", "secondary_window"] {
                    let window = &b["rate_limit"][field];
                    if let Some(seconds) = num(&window["limit_window_seconds"])
                        && let Some(row) = used(
                            minutes(seconds / 60.),
                            &window["used_percent"],
                            &window["reset_at"],
                            "",
                        )
                        && !self.windows.iter().any(|r| r["minutes"] == row["minutes"])
                    {
                        self.windows.push(row);
                    }
                }
            }
            "deepseek" => {
                for r in entries(&b["balance_infos"]) {
                    if let Some(unit @ ("CNY" | "USD")) = r["currency"].as_str()
                        && r["total_balance"].is_string()
                    {
                        self.wallet(
                            unit,
                            &r["total_balance"],
                            &r["granted_balance"],
                            &r["topped_up_balance"],
                        );
                    }
                }
            }
            "moonshot" | "moonshot-cn" if b["status"] != false => self.wallet(
                if kind == "moonshot-cn" { "CNY" } else { "USD" },
                &data["available_balance"],
                &data["voucher_balance"],
                &data["cash_balance"],
            ),
            "novita" => self.wallet(
                "USD",
                &dollars(&b["availableBalance"]),
                nil,
                &dollars(&b["cashBalance"]),
            ),
            "vercel" => self.wallet("USD", &b["balance"], nil, nil),
            "poe" => self.wallet("积分", &b["current_point_balance"], nil, nil),
            "venice" => {
                for unit in ["USD", "DIEM"] {
                    self.wallet(unit, &data["balances"][unit], nil, nil);
                }
            }
            "nanogpt-wallet" => {
                self.wallet("USD", &b["usd_balance"], nil, nil);
                self.wallet("XNO", &b["nano_balance"], nil, nil);
            }
            "minimax-balance" if b["base_resp"]["status_code"] == 0 => self.wallet(
                "",
                &b["available_amount"],
                &b["voucher_balance"],
                &b["cash_balance"],
            ),
            "minimax" if b["base_resp"]["status_code"] == 0 => {
                let id = model.to_lowercase();
                let bucket = entries(&b["model_remains"])
                    .filter_map(|r| {
                        let name = r["model_name"].as_str()?.to_lowercase();
                        let rank = if name == id {
                            0
                        } else if name.strip_suffix('*').is_some_and(|p| id.starts_with(p)) {
                            1
                        } else if name == "general" {
                            2
                        } else {
                            return None;
                        };
                        Some((rank, r))
                    })
                    .min_by_key(|(rank, _)| *rank);
                let Some((_, v)) = bucket else {
                    return;
                };
                let duration = minutes(
                    (num(&v["end_time"]).unwrap_or_default()
                        - num(&v["start_time"]).unwrap_or_default())
                        / 60_000.,
                );
                for (group, period, end) in [
                    ("interval", duration, "end_time"),
                    ("weekly", 10080, "weekly_end_time"),
                ] {
                    let field = |key: &str| &v[format!("current_{group}_{key}")];
                    if *field("status") == 3 {
                        continue;
                    }
                    self.windows
                        .extend(if let Some(p) = num(field("remaining_percent")) {
                            meter(period, p, &v[end], "")
                        } else {
                            remaining(
                                period,
                                field("usage_count"),
                                field("total_count"),
                                &v[end],
                                "",
                            )
                        });
                }
            }
            "opencode-go" => {
                for (name, duration) in [("rolling", 300), ("weekly", 10080), ("monthly", MONTH)] {
                    let m = &b["usage"][name];
                    if let Some(n) = num(&m["percent"]) {
                        self.windows
                            .extend(meter(duration, 100. - n, &m["resetsAt"], ""));
                    }
                }
            }
            "synthetic" => {
                let w = &b["rollingFiveHourLimit"];
                let sub = &b["subscription"];
                self.windows.extend(
                    remaining(300, &w["remaining"], &w["max"], nil, "请求").or_else(|| {
                        let left = (num(&sub["limit"])? - num(&sub["requests"])?).max(0.);
                        remaining(300, &json!(left), &sub["limit"], &sub["renewsAt"], "请求")
                    }),
                );
                if let Some(n) = num(&b["weeklyTokenLimit"]["percentRemaining"]) {
                    self.windows.extend(meter(10080, n, nil, "积分"));
                }
            }
            "nanogpt" if b["active"] == true && b["degraded"] != true => {
                for (field, period, unit) in [
                    ("dailyInputTokens", 1440, "Token"),
                    ("weeklyInputTokens", 10080, "Token"),
                    ("dailyImages", 1440, "图片"),
                ] {
                    let w = &b[field];
                    if w["degraded"] != true {
                        self.windows.extend(remaining(
                            period,
                            &w["remaining"],
                            &b["limits"][field],
                            &w["resetAt"],
                            unit,
                        ));
                    }
                }
            }
            "zai" => {
                for w in entries(&data["limits"]) {
                    let unit = match w["type"].as_str() {
                        Some("TOKENS_LIMIT") => "",
                        Some("CREDIT_LIMIT") => "积分",
                        _ => continue,
                    };
                    let Some(n) = num(&w["number"]) else { continue };
                    let duration = match w["unit"].as_u64() {
                        Some(3) => minutes(n * 60.),
                        Some(6) if n == 1. => 10080,
                        _ => continue,
                    };
                    self.windows.extend(used(
                        duration,
                        &w["percentage"],
                        &w["nextResetTime"],
                        unit,
                    ));
                }
            }
            "kimi" => {
                for row in entries(&b["limits"]) {
                    let w = &row["window"];
                    let d = &row["detail"];
                    let scale = match w["timeUnit"].as_str() {
                        Some("TIME_UNIT_MINUTE") => 1.,
                        Some("TIME_UNIT_HOUR") => 60.,
                        Some("TIME_UNIT_DAY") => 1440.,
                        _ => continue,
                    };
                    if let Some(n) = num(&w["duration"]) {
                        self.windows.extend(remaining(
                            minutes(scale * n),
                            &d["remaining"],
                            &d["limit"],
                            &d["resetTime"],
                            "",
                        ));
                    }
                }
                for (field, duration) in [("limit_5h", 300), ("limit_7d", 10080)] {
                    let w = &b["usages"][field];
                    if let Some(ratio) = num(&w["used_ratio"]).or_else(|| num(&w["usedRatio"]))
                        && !self.windows.iter().any(|item| item["minutes"] == duration)
                    {
                        let end = w.get("reset_time").unwrap_or(&w["resetTime"]);
                        self.windows
                            .extend(meter(duration, 100. - ratio * 100., end, ""));
                    }
                }
            }
            "openrouter" => {
                let budget = &data["effective_budget"];
                let effective = period(&budget["reset_interval"]);
                let own = period(&data["limit_reset"]);
                let row = remaining(
                    effective,
                    &budget["remaining_usd"],
                    &budget["limit_usd"],
                    &budget["resets_at"],
                    "USD",
                );
                let add_own = row.is_none() || own != effective;
                self.windows.extend(row);
                if add_own {
                    self.windows.extend(remaining(
                        own,
                        &data["limit_remaining"],
                        &data["limit"],
                        nil,
                        "USD",
                    ));
                }
            }
            _ => {}
        }
    }
}

fn from_headers(origin: &str, h: &HeaderMap) -> Vec<Value> {
    let get = |k: &str| {
        h.get(k)
            .and_then(|v| v.to_str().ok())
            .map_or(Value::Null, |v| json!(v))
    };
    let mut rows = vec![];
    if matches!(
        origin,
        "https://api.githubcopilot.com"
            | "https://api.individual.githubcopilot.com"
            | "https://api.business.githubcopilot.com"
            | "https://api.enterprise.githubcopilot.com"
    ) {
        for key in ["premium_models", "premium_interactions", "chat"] {
            if let Some(header) = h.get(format!("x-quota-snapshot-{key}")) {
                let Ok(query) = header.to_str() else {
                    continue;
                };
                let Ok(params) = Url::parse(&format!("https://localhost/?{query}")) else {
                    continue;
                };
                let fields: HashMap<_, _> = params.query_pairs().collect();
                let read = |key: &str| json!(fields.get(key));
                if num(&read("ent")).is_some_and(|v| v > 0.)
                    && let Some(p) = num(&read("rem"))
                    && let Some(row) = meter(MONTH, p, &read("rst"), "")
                {
                    rows.push(row);
                    break;
                }
            }
        }
    }
    for slot in ["primary", "secondary"] {
        let field = |suffix: &str| get(&format!("x-codex-{slot}-{suffix}"));
        if let Some(n) = num(&field("window-minutes")) {
            rows.extend(used(
                minutes(n),
                &field("used-percent"),
                &field("reset-at"),
                "",
            ));
        }
    }
    for (name, duration) in [("5h", 300), ("7d", 10080)] {
        let p = format!("anthropic-ratelimit-unified-{name}");
        if let Some(ratio) = num(&get(&format!("{p}-utilization"))) {
            rows.extend(meter(
                duration,
                100. - ratio * 100.,
                &get(&format!("{p}-reset")),
                "",
            ));
        }
    }
    if origin == "https://api.groq.com" {
        rows.extend(remaining(
            1440,
            &get("x-ratelimit-remaining-requests"),
            &get("x-ratelimit-limit-requests"),
            &Value::Null,
            "请求",
        ));
    }
    for (name, unit) in [("requests", "请求"), ("tokens", "Token")] {
        rows.extend(remaining(
            1440,
            &get(&format!("x-ratelimit-remaining-{name}-day")),
            &get(&format!("x-ratelimit-limit-{name}-day")),
            &Value::Null,
            unit,
        ));
    }
    rows
}

// Only these exact HTTPS roots may receive an account query. In particular,
// the Filo ChatGPT plan does not grant access to the old Codex billing URL.
fn endpoint(url: &Url, payg: bool) -> Option<(&'static str, &'static str)> {
    if url.scheme() != "https"
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    let base = url.path().trim_end_matches('/');
    Some(match (url.host_str()?, base) {
        ("opencode.ai", base)
            if ["/inference/go", "/zen/go"].iter().any(|root| {
                matches!(
                    base.strip_prefix(root),
                    Some(
                        "" | "/v1"
                            | "/anthropic"
                            | "/anthropic/v1"
                            | "/google/v1beta"
                            | "/openai/v1"
                            | "/systemone/v1"
                    )
                )
            }) =>
        {
            ("opencode-go", "/inference/go/v1/usage")
        }
        (
            "api.minimax.io" | "api.minimax.cn" | "api.minimaxi.com",
            "" | "/v1" | "/anthropic" | "/anthropic/v1",
        ) => {
            if payg {
                ("minimax-balance", "/account/query_balance")
            } else {
                ("minimax", "/v1/token_plan/remains")
            }
        }
        ("api.moonshot.cn", "" | "/v1") => ("moonshot-cn", "/v1/users/me/balance"),
        ("api.moonshot.ai", "" | "/v1") => ("moonshot", "/v1/users/me/balance"),
        ("ai-gateway.vercel.sh", "" | "/v1" | "/typesafe/v1") => ("vercel", "/v1/credits"),
        ("api.synthetic.new", "" | "/v1" | "/openai/v1" | "/anthropic" | "/anthropic/v1") => {
            ("synthetic", "/v2/quotas")
        }
        ("api.nano-gpt.com" | "nano-gpt.com", "/api" | "/api/v1" | "/v1") => {
            ("nanogpt", "/api/subscription/v1/usage")
        }
        ("api.novita.ai", "/v3/openai" | "/openai" | "/openai/v1") => {
            ("novita", "/openapi/v1/billing/balance/detail")
        }
        ("api.poe.com", "" | "/v1") => ("poe", "/usage/current_balance"),
        ("api.venice.ai", "/api/v1") => ("venice", "/api/v1/api_keys/rate_limits"),
        ("api.deepseek.com", "" | "/v1" | "/beta" | "/anthropic") => ("deepseek", "/user/balance"),
        ("api.z.ai" | "open.bigmodel.cn", "/api/coding/paas/v4" | "/api/anthropic") => {
            ("zai", "/api/monitor/usage/quota/limit")
        }
        ("openrouter.ai", "/api/v1") => ("openrouter", "/api/v1/key"),
        ("api.kimi.com" | "api.kimi.ai", "/coding/v1") => ("kimi", "/coding/v1/usages"),
        _ => return None,
    })
}

fn account_endpoint(url: &Url, key: &str, device: bool) -> Option<(&'static str, &'static str)> {
    let target = endpoint(url, key.starts_with("sk-api-"))?;
    // Only Kimi has a dedicated usage endpoint covered by a device session.
    if device {
        (target.0 == "kimi").then_some(target)
    } else {
        (!key.is_empty()).then_some(target)
    }
}

async fn fetch(
    client: &Client,
    base: &Url,
    path: &str,
    kind: &str,
    key: &str,
) -> Result<Value, u16> {
    let mut url = base.clone();
    url.set_path(path);
    let mut req = if kind == "nanogpt-wallet" {
        client.post(url)
    } else {
        client.get(url)
    };
    let raw = kind == "zai" || kind == "nanogpt-wallet";
    let mut auth = if raw {
        HeaderValue::from_str(key)
    } else {
        HeaderValue::from_str(&format!("Bearer {key}"))
    }
    .map_err(|_| 0u16)?;
    auth.set_sensitive(true);
    req = if kind == "nanogpt-wallet" {
        req.header("x-api-key", auth)
    } else {
        req.header(AUTHORIZATION, auth)
    };
    read_usage(req).await
}

async fn codex_usage(client: &Client, plan: &PlanSession) -> Result<Value, u16> {
    if !plan.is_codex() {
        return Err(0);
    }
    let access = plan.access().await.map_err(|_| 401u16)?;
    let request = client.get(CODEX_USAGE).bearer_auth(access);
    read_usage(plan.with_plan_headers(request)).await
}

async fn read_usage(req: reqwest::RequestBuilder) -> Result<Value, u16> {
    let mut res = req
        .header(ACCEPT, "application/json")
        .timeout(Duration::from_secs(8))
        .send()
        .await
        .map_err(|_| 0u16)?;
    if !res.status().is_success() {
        return Err(res.status().as_u16());
    }
    let mut buf = Vec::new();
    while let Some(chunk) = res.chunk().await.map_err(|_| 0u16)? {
        if buf.len() + chunk.len() > 512 * 1024 {
            return Err(0);
        }
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).map_err(|_| 0)
}

impl Sample {
    fn merge_windows(&mut self, rows: Vec<Value>, now: i64) {
        let same = |a: &Value, b: &Value| {
            a["period"] == b["period"] && a["minutes"] == b["minutes"] && a["unit"] == b["unit"]
        };
        self.windows.retain(|r| {
            r["updatedAt"]
                .as_i64()
                .is_some_and(|ts| now - ts < 30 * MINUTE)
                && !rows.iter().any(|n| same(n, r))
        });
        self.windows.extend(rows.into_iter().map(|mut r| {
            r["updatedAt"] = json!(now);
            r
        }));
        self.updated = now;
        self.issue = None;
    }
}

// Observe the stream without delaying or rewriting the bytes forwarded to the agent.
// Keep at most one small SSE event and no upstream credential or request content.
const MAX_EVENT: usize = 16 * 1024;
pub(super) struct StreamQuota {
    samples: Arc<Mutex<HashMap<String, Sample>>>,
    model: String,
    changed: tokio::sync::watch::Sender<()>,
    line: Vec<u8>,
    data: Vec<u8>,
    first_line: bool,
    after_cr: bool,
    oversized: bool,
}

impl StreamQuota {
    fn record(&self, rows: Vec<Value>) {
        if rows.is_empty() {
            return;
        }
        self.samples
            .lock()
            .unwrap()
            .entry(self.model.clone())
            .or_default()
            .merge_windows(rows, Utc::now().timestamp_millis());
        self.changed.send_replace(());
    }

    pub(super) fn push(&mut self, bytes: &[u8]) {
        for &byte in bytes {
            if std::mem::take(&mut self.after_cr) && byte == b'\n' {
                continue;
            }
            if matches!(byte, b'\r' | b'\n') {
                self.after_cr = byte == b'\r';
                self.end_line();
                self.line.clear();
            } else if self.line.len() + self.data.len() < MAX_EVENT || self.line.is_empty() {
                self.line.push(byte);
            } else {
                self.oversized = true;
            }
        }
    }

    fn end_line(&mut self) {
        let mut line = self.line.as_slice();
        if std::mem::take(&mut self.first_line) {
            line = line.strip_prefix(b"\xef\xbb\xbf").unwrap_or(line);
        }
        if line.is_empty() {
            if !self.oversized
                && let Ok(data) = std::str::from_utf8(&self.data)
                && data.contains("codex.rate_limits")
                && let Ok(event) = serde_json::from_str::<Value>(data)
                && event["type"] == "codex.rate_limits"
            {
                let mut rows = Vec::new();
                for slot in ["primary", "secondary"] {
                    let w = &event["rate_limits"][slot];
                    if let Some(n) = num(&w["window_minutes"])
                        && let Some(row) = used(minutes(n), &w["used_percent"], &w["reset_at"], "")
                        && !rows.iter().any(|r: &Value| r["minutes"] == row["minutes"])
                    {
                        rows.push(row);
                    }
                }
                self.record(rows);
            }
            self.data.clear();
            self.oversized = false;
        } else if !self.oversized
            && let Some(field) = line.strip_prefix(b"data:")
        {
            self.data
                .extend_from_slice(field.strip_prefix(b" ").unwrap_or(field));
            self.data.push(b'\n');
        }
    }
}

impl Quota {
    pub(super) fn observe(
        &self,
        route: &Route,
        body: &[u8],
        headers: &HeaderMap,
        status: StatusCode,
        changed: &tokio::sync::watch::Sender<()>,
    ) -> Option<StreamQuota> {
        let rows = from_headers(&route.target.origin().ascii_serialization(), headers);
        let stream = status.is_success()
            && matches!(route.api, Api::OpenaiResponses | Api::OpenaiCompletions)
            && headers
                .get(CONTENT_TYPE)
                .and_then(|h| h.to_str().ok())
                .and_then(|s| s.split(';').next())
                .is_some_and(|mime| mime.trim().eq_ignore_ascii_case("text/event-stream"));
        if rows.is_empty() && !stream {
            return None;
        }
        #[derive(Deserialize)]
        struct Input {
            model: String,
        }
        let Input { model } = serde_json::from_slice(body).ok()?;
        if !route.models.iter().any(|m| m["id"] == model) {
            return None;
        }
        let observer = StreamQuota {
            samples: Arc::clone(&self.samples),
            model,
            changed: changed.clone(),
            line: Vec::new(),
            data: Vec::new(),
            first_line: true,
            after_cr: false,
            oversized: false,
        };
        observer.record(rows);
        stream.then_some(observer)
    }

    async fn query(&self, client: &Client, route: &Route, model: &str, force: bool) -> Value {
        let _guard = self.refresh.lock().await;
        let mut base = route.target.clone();
        let root = route
            .target
            .path()
            .strip_suffix(route.api.suffix())
            .unwrap_or("");
        base.set_path(root);
        let header = route.key.to_str().unwrap_or_default();
        let key = header.strip_prefix("Bearer ").unwrap_or(header);
        let target = match route.plan.as_deref() {
            Some(plan) if plan.is_codex() => Some(("codex", CODEX_USAGE)),
            Some(_) => None,
            None => account_endpoint(&base, key, matches!(route.cloud_auth, CloudAuth::Device(_))),
        };
        let start = Utc::now().timestamp_millis();
        let (kind, path) = {
            let mut samples = self.samples.lock().unwrap();
            let sample = samples.entry(model.to_owned()).or_default();
            let Some(target) = target else {
                return sample.view();
            };
            if !force && (start - sample.attempted < MINUTE || start - sample.updated < 5 * MINUTE)
            {
                return sample.view();
            }
            sample.attempted = start;
            target
        };
        // Do not renew credentials for cached or unsupported account queries.
        let access = if let CloudAuth::Device(session) = &route.cloud_auth {
            match session.access(client).await {
                Ok(value) => Some(value),
                Err(_) => {
                    return self
                        .samples
                        .lock()
                        .unwrap()
                        .entry(model.to_owned())
                        .or_default()
                        .view();
                }
            }
        } else {
            None
        };
        let key = match &access {
            Some(value) => value
                .to_str()
                .ok()
                .and_then(|v| v.strip_prefix("Bearer "))
                .unwrap_or_default(),
            None => key,
        };
        let mut next = Sample::default();
        let (usage, wallet) = tokio::join!(
            async {
                match route.plan.as_deref() {
                    Some(plan) => codex_usage(client, plan).await,
                    None => fetch(client, &base, path, kind, key).await,
                }
            },
            async {
                if kind == "nanogpt" {
                    fetch(client, &base, "/api/check-balance", "nanogpt-wallet", key).await
                } else {
                    Err(0)
                }
            }
        );
        if matches!(usage, Err(401)) {
            route
                .check_access(StatusCode::UNAUTHORIZED, access.as_ref())
                .await;
        }
        if let Ok(body) = &usage {
            next.read(kind, body, model);
        }
        if let Ok(body) = &wallet {
            next.read("nanogpt-wallet", body, model);
        }
        let now = Utc::now().timestamp_millis();
        let mut samples = self.samples.lock().unwrap();
        let sample = samples.entry(model.to_owned()).or_default();
        if !next.balances.is_empty() {
            sample.balances = next
                .balances
                .into_iter()
                .map(|mut r| {
                    r["updatedAt"] = json!(now);
                    r
                })
                .collect();
            sample.issue = None;
        }
        if sample.updated < start {
            if kind == "codex" && next.windows.is_empty() {
                sample.issue = Some("codex-unavailable");
            } else if kind == "opencode-go" && next.windows.is_empty() {
                sample.issue = Some(match usage {
                    Err(401) => "auth",
                    Err(403) => "forbidden",
                    Err(_) => "unavailable",
                    Ok(_) => "no-meters",
                });
                if matches!(usage, Err(401 | 403)) {
                    sample.windows.clear();
                }
            } else if !next.windows.is_empty() {
                sample.windows.clear();
                sample.merge_windows(next.windows, now);
            }
            if usage.is_ok() || wallet.is_ok() || sample.issue.is_some() {
                sample.updated = now;
            }
        }
        sample.view()
    }
}

impl ModelProxy {
    pub(crate) fn quota_changes(&self) -> tokio::sync::watch::Receiver<()> {
        self.state.quota_changed.subscribe()
    }

    // A read-only thread may reuse a balance, never another model's rate limits.
    pub(crate) fn cached_quota(&self, id: &str, model: &str) -> Value {
        let routes = self.state.routes.lock().unwrap();
        let Some(route) = routes
            .get(id)
            .filter(|r| r.models.iter().any(|m| m["id"] == model))
        else {
            return Value::Null;
        };
        let cutoff = Utc::now().timestamp_millis() - 30 * MINUTE;
        let mut latest = (cutoff, Value::Null);
        for wire in std::iter::once(route.as_ref()).chain(&route.alternates) {
            let samples = wire.quota.samples.lock().unwrap();
            for (name, sample) in samples.iter() {
                if name == model
                    && sample.updated >= cutoff
                    && (!sample.windows.is_empty() || !sample.balances.is_empty())
                {
                    return sample.view();
                }
                if let Some(time) = sample
                    .balances
                    .iter()
                    .filter_map(|b| b["updatedAt"].as_i64())
                    .max()
                    && time > latest.0
                {
                    latest = (
                        time,
                        json!({"windows":[],"balances":sample.balances,"updatedAt":time,"issue":null}),
                    );
                }
            }
        }
        latest.1
    }

    pub(crate) async fn quota(&self, id: &str, model: &str, force: bool) -> Value {
        let route = self.state.routes.lock().unwrap().get(id).cloned();
        let Some(route) = route.filter(|r| r.models.iter().any(|m| m["id"] == model)) else {
            return Value::Null;
        };
        let wire = route.for_model(model);
        let view = wire
            .quota
            .query(&self.state.client, wire, model, force)
            .await;
        if !self
            .state
            .routes
            .lock()
            .unwrap()
            .get(id)
            .is_some_and(|r| Arc::ptr_eq(r, &route))
        {
            return Value::Null;
        }
        view
    }
}
