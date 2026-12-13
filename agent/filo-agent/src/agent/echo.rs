use std::{io, path::Path, time::Duration};

use filo_protocol::{
    events::{
        AssistantItem, CompletedItem, ItemCompleted, ItemContent, ItemDelta, ItemStarted,
        NotificationBody, TurnEvent, TurnSettled, TurnStatus,
    },
    types::{InputPart, Item, ItemKind, JsonObject, ModelRef, ThinkingLevel},
};
use serde_json::{Value, json};
use tokio::{sync::watch, time::sleep};

use crate::rpc::Connection;

use super::{
    abort,
    actor::TurnInput,
    conversation::{Conversation, ResponseRecord, UserSetup},
    model_loop::TurnRun,
};

pub(super) const PROVIDER: &str = "filo-dev";
pub(super) const MODEL: &str = "echo";
const CHUNK_CHARS: usize = 12;
const CHUNK_DELAY: Duration = Duration::from_millis(20);

pub(super) fn model() -> ModelRef {
    ModelRef {
        provider: PROVIDER.into(),
        id: MODEL.into(),
    }
}

pub(super) async fn run(
    run: TurnRun<'_>,
    mut input: TurnInput,
    mut cancel: watch::Receiver<bool>,
    inject_fault: bool,
    conversation: &mut Conversation,
) -> io::Result<()> {
    let connection = run.connection;
    let turn = run.turn;
    connection
        .notify(&NotificationBody::TurnStarted(turn.clone()))
        .await?;
    assert!(!inject_fault, "injected echo actor fault");

    let mut index = 0;
    let aborted = loop {
        let suffix = if index == 0 {
            String::new()
        } else {
            format!("-{index}")
        };
        let user_id = format!("{}-user{suffix}", turn.turn_id);
        let assistant_id = format!("{}-assistant{suffix}", turn.turn_id);
        if reply(run, input, &mut cancel, conversation, user_id, assistant_id).await? {
            break true;
        }
        let Some(next) = run.next_input(true).await? else {
            break false;
        };
        input = next;
        index += 1;
    };
    run.clear_queue_on_exit().await?;
    connection
        .notify(&NotificationBody::TurnSettled(TurnSettled {
            turn: turn.clone(),
            status: if aborted {
                TurnStatus::Aborted
            } else {
                TurnStatus::Done
            },
            error: None,
            model_error: None,
        }))
        .await
}

async fn reply(
    run: TurnRun<'_>,
    input: TurnInput,
    cancel: &mut watch::Receiver<bool>,
    conversation: &mut Conversation,
    user_id: String,
    assistant_id: String,
) -> io::Result<bool> {
    let connection = run.connection;
    let turn = run.turn;
    {
        conversation
            .user(
                &user_id,
                &input.input,
                input.context.hidden.as_deref(),
                UserSetup {
                    cwd: run.cwd,
                    model: &model(),
                    default_prompt: false,
                    thinking: ThinkingLevel::Off,
                    sections: input.context.sections,
                    tools: &[],
                },
            )
            .await?;
    }
    emit_user(connection, turn, &user_id, &input.input).await?;

    connection
        .notify(&NotificationBody::ItemStarted(ItemStarted {
            turn: turn.clone(),
            item: Item {
                id: assistant_id.clone(),
                kind: ItemKind::Assistant,
                fields: JsonObject::new(),
            },
        }))
        .await?;

    let text = echo_text(input.input, run.cwd);
    let mut remaining = text.as_str();
    let mut sent = String::new();
    let mut aborted = *cancel.borrow();
    while !aborted && !remaining.is_empty() {
        let cut = remaining
            .char_indices()
            .nth(CHUNK_CHARS)
            .map_or(remaining.len(), |(index, _)| index);
        let (chunk, rest) = remaining.split_at(cut);
        let delta = NotificationBody::ItemDelta(ItemDelta {
            turn: turn.clone(),
            item_id: assistant_id.clone(),
            text: Some(chunk.into()),
            reasoning: None,
            tool_args: None,
        });
        tokio::select! {
            biased;
            _ = abort::requested(cancel) => { aborted = true; break; }
            emitted = async {
                sleep(CHUNK_DELAY).await;
                connection.notify(&delta).await
            } => { emitted?; }
        }
        sent.push_str(chunk);
        remaining = rest;
    }

    {
        let record = ResponseRecord {
            id: &assistant_id,
            text: &sent,
            reasoning: "",
            calls: &[],
            reason: if aborted { "aborted" } else { "stop" },
            usage: None,
            format: filo_llm::ModelFormat::OpenaiCompletions,
            thinking: ThinkingLevel::Off,
            rates: Default::default(),
            state: None,
            error: None,
        };
        conversation.append(record.entries(&model())).await?;
    }
    connection
        .notify(&NotificationBody::ItemCompleted(ItemCompleted {
            turn: turn.clone(),
            item: CompletedItem::Assistant(AssistantItem {
                id: assistant_id,
                stop_reason: if aborted { "aborted" } else { "stop" }.into(),
                error: None,
                usage: json!({"input":0,"output":0,"totalTokens":0}),
                fields: JsonObject::from_iter([("text".into(), Value::String(sent))]),
            }),
        }))
        .await?;
    Ok(aborted)
}

fn echo_text(input: Vec<InputPart>, cwd: &Path) -> String {
    input
        .into_iter()
        .map(|part| match part {
            InputPart::Text { text } => text,
            InputPart::File { path } => format!("[file: {}]", cwd.join(path).display()),
            InputPart::Image { mime_type, .. } => format!("[image: {mime_type}]"),
        })
        .collect()
}

pub(super) async fn emit_user(
    connection: &Connection,
    turn: &TurnEvent,
    user_id: &str,
    input: &[InputPart],
) -> io::Result<()> {
    let fields = JsonObject::from_iter([("input".into(), serde_json::to_value(input)?)]);
    connection
        .notify(&NotificationBody::ItemStarted(ItemStarted {
            turn: turn.clone(),
            item: Item {
                id: user_id.into(),
                kind: ItemKind::User,
                fields: fields.clone(),
            },
        }))
        .await?;
    connection
        .notify(&NotificationBody::ItemCompleted(ItemCompleted {
            turn: turn.clone(),
            item: CompletedItem::User(ItemContent {
                id: user_id.into(),
                fields,
            }),
        }))
        .await?;

    Ok(())
}
