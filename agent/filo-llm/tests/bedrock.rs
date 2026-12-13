use filo_llm::{
    ChatMessage, FinishReason, Image, ModelError, ModelFormat, ModelRequest, StreamEvent, ToolCall,
    ToolChoice, ToolDefinition, decode_model_stream,
};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};

fn format() -> ModelFormat {
    serde_json::from_value(json!("bedrock-converse-stream")).unwrap()
}

#[test]
fn bedrock_encodes_tool_results_in_one_user_message_and_preserves_call_ids() {
    let mut req = ModelRequest::new(
        "amazon.nova-2-lite-v1:0",
        vec![
            ChatMessage::System("rules".into()),
            ChatMessage::User("check".into()),
            ChatMessage::Assistant {
                text: None,
                tool_calls: ["a", "b"]
                    .map(|id| ToolCall {
                        id: id.into(),
                        name: "read".into(),
                        arguments: Default::default(),
                    })
                    .to_vec(),
                state: None,
            },
            ChatMessage::Tool {
                call_id: "a".into(),
                text: "yes".into(),
                images: vec![Image {
                    mime_type: "image/png".into(),
                    data: "test".into(),
                }],
                is_error: false,
            },
            ChatMessage::Tool {
                call_id: "b".into(),
                text: "missing".into(),
                images: vec![],
                is_error: true,
            },
        ],
    );
    req.tool_choice = Some(ToolChoice::Required);
    req.tools.push(ToolDefinition {
        name: "read".into(),
        description: None,
        parameters: json!({"type":"object"}),
    });
    let body = req.encode_for(format()).unwrap();
    assert_eq!(body["system"][0]["text"], "rules");
    assert_eq!(body["toolConfig"]["toolChoice"], json!({"any":{}}));
    assert_eq!(
        body["toolConfig"]["tools"][0]["toolSpec"]["inputSchema"]["json"]["type"],
        "object"
    );
    assert_eq!(
        body["messages"][1]["content"][1]["toolUse"]["toolUseId"],
        "b"
    );
    assert_eq!(
        body["messages"][2]["content"][0]["toolResult"]["content"][1]["image"]["source"]["bytes"],
        "test"
    );
    assert_eq!(
        body["messages"][2]["content"][1]["toolResult"]["status"],
        "error"
    );
}

fn crc(bytes: &[u8]) -> [u8; 4] {
    let mut c = u32::MAX;
    for &b in bytes {
        c ^= u32::from(b);
        for _ in 0..8 {
            c = if c & 1 == 1 {
                0xedb88320 ^ (c >> 1)
            } else {
                c >> 1
            };
        }
    }
    (!c).to_be_bytes()
}

fn frame(name: &str, value: Value) -> Vec<u8> {
    let mut headers = Vec::new();
    for (key, val) in [
        (":message-type", "event"),
        (":event-type", name),
        (":content-type", "application/json"),
    ] {
        headers.push(key.len() as u8);
        headers.extend(key.as_bytes());
        headers.push(7);
        headers.extend((val.len() as u16).to_be_bytes());
        headers.extend(val.as_bytes());
    }
    let body = value.to_string();
    let mut raw = ((16 + headers.len() + body.len()) as u32)
        .to_be_bytes()
        .to_vec();
    raw.extend((headers.len() as u32).to_be_bytes());
    raw.extend(crc(&raw));
    raw.extend(headers);
    raw.extend(body.as_bytes());
    raw.extend(crc(&raw));
    raw
}

async fn replay(bytes: &[u8], size: usize) -> Vec<Result<StreamEvent, ModelError>> {
    decode_model_stream(format(), stream::iter(bytes.chunks(size).map(Ok::<_, ()>)))
        .collect()
        .await
}

#[tokio::test]
async fn bedrock_waits_for_checked_end_and_metadata_before_releasing_calls() {
    let mut bytes = [
        frame("messageStart", json!({"role":"assistant"})),
        frame(
            "contentBlockDelta",
            json!({"contentBlockIndex":0,"delta":{"text":"检查中"}}),
        ),
        frame("contentBlockStop", json!({"contentBlockIndex":0})),
        frame(
            "contentBlockStart",
            json!({"contentBlockIndex":1,"start":{"toolUse":{"name":"read","toolUseId":"abc"}}}),
        ),
        frame(
            "contentBlockDelta",
            json!({"contentBlockIndex":1,"delta":{"toolUse":{"input":"{\"path\":"}}}),
        ),
        frame(
            "contentBlockDelta",
            json!({"contentBlockIndex":1,"delta":{"toolUse":{"input":"\"a\"}"}}}),
        ),
        frame("contentBlockStop", json!({"contentBlockIndex":1})),
        frame("messageStop", json!({"stopReason":"tool_use"})),
    ]
    .concat();
    let cut = replay(&bytes, 2).await;
    assert_eq!(cut.last(), Some(&Err(ModelError::Interrupted)));
    assert!(
        !cut.iter()
            .any(|ev| matches!(ev, Ok(StreamEvent::ToolCallReady { .. })))
    );
    bytes.extend(frame("metadata",json!({"usage":{"inputTokens":13,"outputTokens":7,"totalTokens":20,"cacheReadInputTokens":3}})));
    let events = replay(&bytes, 1)
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(events[0], StreamEvent::TextDelta("检查中".into()));
    assert!(events.iter().any(|ev|matches!(ev,StreamEvent::ToolCallReady{call,..} if call.id=="abc" && call.arguments["path"]=="a")));
    assert!(events.iter().any(|ev|matches!(ev,StreamEvent::Usage(u) if u.total_tokens==20 && u.cached_input_tokens==Some(3))));
    assert_eq!(
        events.last(),
        Some(&StreamEvent::Finished(FinishReason::ToolCalls))
    );
    for byte in [2, 9, bytes.len() - 1] {
        let mut bad = bytes.clone();
        bad[byte] ^= 1;
        let errors = replay(&bad, bytes.len()).await;
        assert!(matches!(
            errors.last(),
            Some(Err(ModelError::InvalidEvent(_)))
        ));
        assert!(
            !errors
                .iter()
                .any(|ev| matches!(ev, Ok(StreamEvent::ToolCallReady { .. })))
        );
    }
}
