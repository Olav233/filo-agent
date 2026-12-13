//! Session queries. The index can be rebuilt from the journals.

use std::{
    collections::{BTreeMap, HashSet},
    io,
    path::Path,
};

use filo_protocol::{
    requests::{
        ThreadListParams, ThreadSearchEntry, ThreadSearchParams, ThreadSummary, ThreadUsageParams,
    },
    types::{SessionRef, SessionSource},
};
use filo_session::{
    Journal, Session,
    index::{Index, TokenTotals, usage},
};
use serde_json::{Value, json};

use super::conversation;

pub(super) fn list(
    data: &Path,
    root: &Path,
    params: ThreadListParams,
) -> io::Result<Vec<ThreadSummary>> {
    if !filo_source(params.sources.as_deref()) {
        return Ok(Vec::new());
    }
    Ok(Index::refresh(data, root)?
        .into_iter()
        .filter(|session| matches_cwd(&session.cwd, params.cwd.as_deref(), params.cwds.as_deref()))
        .map(|session| ThreadSummary {
            session_ref: SessionRef(session.reference),
            source: SessionSource::Filo,
            cwd: session.cwd.to_string_lossy().into_owned(),
            name: session.name,
            preview: session.preview,
            created: session.created,
            modified: json!(session.modified),
            message_count: session.message_count,
        })
        .collect())
}

pub(super) fn search(
    data: &Path,
    root: &Path,
    params: ThreadSearchParams,
) -> io::Result<Vec<ThreadSearchEntry>> {
    if !filo_source(params.sources.as_deref()) || params.query.trim().is_empty() {
        return Ok(Vec::new());
    }
    Ok(Index::refresh(data, root)?
        .into_iter()
        .filter(|session| matches_cwd(&session.cwd, None, params.cwds.as_deref()))
        .filter_map(|session| {
            let matched_text = session.search(&params.query)?.to_owned();
            Some(ThreadSearchEntry {
                session_ref: SessionRef(session.reference),
                source: SessionSource::Filo,
                matched_text,
            })
        })
        .collect())
}

fn filo_source(sources: Option<&[SessionSource]>) -> bool {
    sources.is_none_or(|sources| {
        sources
            .iter()
            .any(|source| matches!(source, SessionSource::Filo))
    })
}

fn matches_cwd(path: &Path, cwd: Option<&str>, cwds: Option<&[String]>) -> bool {
    cwd.is_none_or(|cwd| same_cwd(path, Path::new(cwd)))
        && cwds.is_none_or(|cwds| cwds.iter().any(|cwd| same_cwd(path, Path::new(cwd))))
}

fn same_cwd(left: &Path, right: &Path) -> bool {
    left == right
        || left
            .canonicalize()
            .ok()
            .zip(right.canonicalize().ok())
            .is_some_and(|(left, right)| left == right)
}

pub(super) fn all_usage(data: &Path, root: &Path, params: ThreadUsageParams) -> io::Result<Value> {
    use chrono::{DateTime, NaiveDate, Utc};
    let since = params.since;
    let start = if since.is_null() {
        None
    } else {
        Some(
            since
                .as_i64()
                .and_then(DateTime::<Utc>::from_timestamp_millis)
                .or_else(|| {
                    since.as_str().and_then(|text| {
                        DateTime::parse_from_rfc3339(text)
                            .ok()
                            .map(|date| date.with_timezone(&Utc))
                            .or_else(|| {
                                NaiveDate::parse_from_str(text, "%Y-%m-%d")
                                    .ok()
                                    .and_then(|day| day.and_hms_opt(0, 0, 0))
                                    .map(|date| date.and_utc())
                            })
                    })
                })
                .ok_or_else(|| {
                    io::Error::new(
                        io::ErrorKind::InvalidInput,
                        "since must be an ISO date or epoch milliseconds",
                    )
                })?,
        )
    };
    let mut days = BTreeMap::<String, TokenTotals>::new();
    let mut models = BTreeMap::<(String, String), TokenTotals>::new();
    let mut total = TokenTotals::default();
    let mut activity = BTreeMap::<String, u64>::new();
    let mut seen = HashSet::new();
    for session in Index::refresh(data, root)? {
        if params.include_activity == Some(true) {
            for reply in session.activity {
                let Some(time) = DateTime::<Utc>::from_timestamp_millis(reply.millis) else {
                    continue;
                };
                if start.is_some_and(|start| time < start) || !seen.insert((reply.millis, reply.id))
                {
                    continue;
                }
                let local_day = time.with_timezone(&chrono::Local).date_naive().to_string();
                let count = activity.entry(local_day).or_default();
                *count = count.saturating_add(reply.tokens);
            }
        }
        for row in session.usage {
            if start.is_some_and(|start| row.timestamp < start) {
                continue;
            }
            days.entry(row.timestamp.date_naive().to_string())
                .or_default()
                .add(row.tokens);
            models
                .entry((row.provider, row.model))
                .or_default()
                .add(row.tokens);
            total.add(row.tokens);
        }
    }
    let models = models
        .into_iter()
        .map(|((provider, model), usage)| {
            json!({
                "provider":provider,"model":model,"usage":usage
            })
        })
        .collect::<Vec<_>>();
    let mut result = json!({"total":total,"byDay":days,"byModel":models});
    if params.include_activity == Some(true) {
        result["localActivity"] = json!(activity);
    }
    Ok(result)
}

pub(super) fn rename(root: &Path, reference: &str, name: String) -> io::Result<Value> {
    let mut session = Session::resume(root, reference)?;
    session.append(vec![json!({"type":"session_info","name":name})])?;
    Ok(json!({"sessionRef":session.reference(),"name":name}))
}

pub(super) fn trash(root: &Path, references: &[SessionRef]) -> io::Result<Value> {
    filo_session::with_locked_paths(
        root,
        references.iter().map(|reference| reference.0.as_str()),
        |paths| {
            #[cfg(target_os = "macos")]
            {
                use trash::macos::{DeleteMethod, TrashContextExtMacos};

                let mut context = trash::TrashContext::new();
                context.set_delete_method(DeleteMethod::NsFileManager);
                context.delete_all(paths).map_err(io::Error::other)
            }
            #[cfg(not(target_os = "macos"))]
            trash::delete_all(paths).map_err(io::Error::other)
        },
    )?;
    Ok(Value::Null)
}

pub(super) fn stats(
    journal: &Journal,
    context_tokens: Option<usize>,
    context_window: Option<u64>,
) -> Value {
    let mut totals = TokenTotals::default();
    for row in usage(journal) {
        totals.add(row.tokens);
    }
    let uncached = totals
        .input
        .saturating_sub(totals.cache_read)
        .saturating_sub(totals.cache_write);
    let hit_rate = (totals.input != 0).then(|| totals.cache_read as f64 / totals.input as f64);
    json!({
        "usage": totals,
        "cache":{"uncachedInput":uncached,"read":totals.cache_read,"write":totals.cache_write,"hitRate":hit_rate},
        "context":conversation::context_stats(journal, context_tokens, context_window),
    })
}

pub(super) fn fork_points(journal: &Journal) -> Value {
    json!(
        conversation::read_result(journal, true)
            .items
            .into_iter()
            .filter(|item| matches!(item.kind, filo_protocol::types::ItemKind::User))
            .collect::<Vec<_>>()
    )
}
