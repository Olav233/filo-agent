use filo_llm::{
    ChatMessage, FinishReason, Image, InputContent, ModelError, ModelFormat, ModelRequest,
    StreamEvent, ToolCall, ToolDefinition, decode_model_stream,
};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};

fn format(api: &str) -> ModelFormat {
    serde_json::from_value(json!(api)).unwrap()
}

fn request() -> ModelRequest {
    let mut req = ModelRequest::new(
        "sample",
        vec![
            ChatMessage::System("rules".into()),
            ChatMessage::UserParts(vec![InputContent::Image(Image {
                mime_type: "image/png".into(),
                data: "test".into(),
            })]),
            ChatMessage::Assistant {
                text: None,
                tool_calls: ["prior-call.alpha", "prior-call-alpha"]
                    .map(|id| ToolCall {
                        id: id.into(),
                        name: "read".into(),
                        arguments: Default::default(),
                    })
                    .to_vec(),
                state: None,
            },
            ChatMessage::Tool {
                call_id: "prior-call.alpha".into(),
                text: "yes".into(),
                images: vec![],
                is_error: false,
            },
            ChatMessage::Tool {
                call_id: "prior-call-alpha".into(),
                text: "missing".into(),
                images: vec![],
                is_error: true,
            },
        ],
    );
    req.tools.push(ToolDefinition {
        name: "read".into(),
        description: Some("read a file".into()),
        parameters: json!({"type":"object"}),
    });
    req.include_usage = true;
    req
}
#[test]
fn mistral_normalizes_prior_call_ids_and_images_without_aliasing() {
    let body = request()
        .encode_for(format("mistral-conversations"))
        .unwrap();
    let m = &body["messages"];
    assert_eq!(
        m[1]["content"][0]["image_url"],
        "data:image/png;base64,test"
    );
    let ids = &m[2]["tool_calls"];
    assert_ne!(ids[0]["id"], ids[1]["id"]);
    for i in 0..2 {
        let id = ids[i]["id"].as_str().unwrap();
        assert!(id.len() == 9 && id.bytes().all(|c| c.is_ascii_alphanumeric()));
        assert_eq!(m[i + 3]["tool_call_id"], id);
    }
    assert!(body.get("stream_options").is_none());
}

#[test]
fn radius_maps_pi_context_and_tool_names() {
    let body = request().encode_for(format("pi-messages")).unwrap();
    let ctx = &body["context"];
    assert_eq!(ctx["messages"][0]["toolsAdded"][0]["name"], "read");
    assert_eq!(ctx["messages"][1]["content"][0]["mimeType"], "image/png");
    assert_eq!(ctx["messages"][2]["content"][1]["type"], "toolCall");
    assert_eq!(ctx["messages"][4]["toolName"], "read");
    assert_eq!(ctx["messages"][4]["isError"], true);
}

async fn replay(api: &str, frames: &[Value], end: bool) -> Vec<Result<StreamEvent, ModelError>> {
    let mut sse = frames
        .iter()
        .map(|frame| format!("data: {frame}\n\n"))
        .collect::<String>();
    if end {
        sse.push_str("data: [DONE]\n\n");
    }
    decode_model_stream(
        format(api),
        stream::iter(sse.as_bytes().chunks(3).map(Ok::<_, ()>)),
    )
    .collect()
    .await
}

#[tokio::test]
async fn mistral_mixed_thinking_and_tool_chunks() {
    let frames = vec![
        json!({"choices":[{"index":0,"delta":{"content":[{"type":"thinking","thinking":[{"type":"text","text":"step"}]},{"type":"text","text":"hello"}]}}]}),
        json!({"choices":[{"index":0,"delta":{"tool_calls":[{"id":"abcdef123","function":{"name":"read","arguments":{"file":"a"}}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":10,"completion_tokens":4,"total_tokens":14}}),
    ];
    let events = replay("mistral-conversations", &frames, true)
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(events[0], StreamEvent::ReasoningDelta("step".into()));
    assert_eq!(events[1], StreamEvent::TextDelta("hello".into()));
    assert!(
        events.iter().any(
            |ev| matches!(ev,StreamEvent::ToolCallReady{call,..} if call.arguments["file"]=="a")
        )
    );
    assert_eq!(
        events.last(),
        Some(&StreamEvent::Finished(FinishReason::ToolCalls))
    );
}

#[tokio::test]
async fn pi_messages_validates_final_tool_and_terminal_event() {
    let mut frames = vec![
        json!({"type":"start"}),
        json!({"type":"thinking_start","contentIndex":0}),
        json!({"type":"thinking_delta","contentIndex":0,"delta":"step"}),
        json!({"type":"thinking_end","contentIndex":0,"content":"step","contentSignature":"sig"}),
        json!({"type":"toolcall_start","contentIndex":1,"id":"abc","toolName":"read"}),
        json!({"type":"toolcall_delta","contentIndex":1,"delta":"{\"file\":\"a\"}"}),
        json!({"type":"toolcall_end","contentIndex":1,"toolCall":{"type":"toolCall","id":"abc","name":"read","arguments":{"file":"a"}}}),
        json!({"type":"done","reason":"toolUse","usage":{"input":10,"output":2,"cacheRead":3,"cacheWrite":1,"totalTokens":16}}),
    ];
    let early = replay("pi-messages", &frames[..7], false).await;
    assert_eq!(early.last(), Some(&Err(ModelError::Interrupted)));
    assert!(
        !early
            .iter()
            .any(|e| matches!(e, Ok(StreamEvent::ToolCallReady { .. })))
    );
    let events = replay("pi-messages", &frames, false)
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert!(events.iter().any(
        |ev| matches!(ev,StreamEvent::ProviderOutput(parts) if parts[0]["thinkingSignature"]=="sig")
    ));
    assert!(
        events.iter().any(
            |ev| matches!(ev,StreamEvent::Usage(u) if u.input_tokens==14 && u.total_tokens==16)
        )
    );
    assert!(events.iter().any(|ev|matches!(ev,StreamEvent::ToolCallReady{call,..} if call.id=="abc" && call.arguments["file"]=="a")));
    assert_eq!(
        events.last(),
        Some(&StreamEvent::Finished(FinishReason::ToolCalls))
    );
    frames[6]["toolCall"]["id"] = json!("other");
    let mismatch = replay("pi-messages", &frames, false).await;
    assert!(matches!(
        mismatch.last(),
        Some(Err(ModelError::InvalidEvent(_)))
    ));
}
