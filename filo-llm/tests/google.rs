use filo_llm::{
    ChatMessage, FinishReason, Image, InputContent, ModelError, ModelFormat, ModelRequest,
    ProviderState, StreamEvent, ToolCall, ToolChoice, ToolDefinition, decode_model_stream,
};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};

fn format(name: &str) -> ModelFormat {
    serde_json::from_value(json!(name)).unwrap()
}

#[test]
fn google_request_preserves_signed_calls_only_for_the_original_model() {
    for api in ["google-generative-ai", "google-vertex"] {
        let wire = format(api);
        let img = Image {
            mime_type: "image/png".into(),
            data: "mock".into(),
        };
        let parts = json!([{"functionCall":{"name":"inspect","args":{"x":"y"}},"thoughtSignature":"opaque"}]);
        let mut req = ModelRequest::new(
            "gemini-test",
            vec![
                ChatMessage::System("rules".into()),
                ChatMessage::UserParts(vec![
                    InputContent::Text("inspect".into()),
                    InputContent::Image(img.clone()),
                ]),
                ChatMessage::Assistant {
                    text: None,
                    tool_calls: vec![ToolCall {
                        id: "local".into(),
                        name: "inspect".into(),
                        arguments: serde_json::from_value(json!({"x":"y"})).unwrap(),
                    }],
                    state: Some(ProviderState {
                        format: wire,
                        provider: "google".into(),
                        model: "gemini-test".into(),
                        items: parts.as_array().unwrap().clone(),
                    }),
                },
                ChatMessage::Tool {
                    call_id: "local".into(),
                    text: "result".into(),
                    images: vec![img],
                    is_error: false,
                },
            ],
        );
        req.provider = "google".into();
        req.tools.push(ToolDefinition {
            name: "inspect".into(),
            description: None,
            parameters: json!({"type":"object"}),
        });
        req.tool_choice = Some(ToolChoice::Auto);
        let body = req.encode_for(wire).unwrap();
        assert_eq!(body["systemInstruction"]["parts"][0]["text"], "rules");
        assert_eq!(
            body["contents"][0]["parts"][1]["inlineData"]["data"],
            "mock"
        );
        assert_eq!(body["contents"][1]["parts"], parts);
        let result = &body["contents"][2]["parts"][0]["functionResponse"];
        assert_eq!(result["name"], "inspect");
        assert_eq!(result["response"]["output"], "result");
        assert!(result.get("id").is_none());
        assert_eq!(
            body["tools"][0]["functionDeclarations"][0]["parametersJsonSchema"]["type"],
            "object"
        );
        req.provider = "other".into();
        assert!(!req.encode_for(wire).unwrap().to_string().contains("opaque"));
    }
}

async fn replay(frames: &[Value]) -> Vec<Result<StreamEvent, ModelError>> {
    let sse = frames
        .iter()
        .map(|frame| format!("data: {frame}\n\n"))
        .collect::<String>();
    decode_model_stream(
        format("google-generative-ai"),
        stream::iter(sse.as_bytes().chunks(1).map(Ok::<_, ()>)),
    )
    .collect()
    .await
}
#[tokio::test]
async fn fragmented_google_stream_waits_for_finish_before_releasing_tools() {
    let frames = vec![
        json!({"candidates":[{"content":{"parts":[{"thought":true,"text":"step"},{"text":"好的"}]}}]}),
        json!({"candidates":[{"content":{"parts":[{"functionCall":{"name":"check","args":{"file":"a"}},"thoughtSignature":"fixture"}]}}]}),
        json!({"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":50,"cachedContentTokenCount":10,"candidatesTokenCount":9,"thoughtsTokenCount":4,"totalTokenCount":63}}),
    ];
    let early = replay(&frames[..2]).await;
    assert_eq!(early.last(), Some(&Err(ModelError::Interrupted)));
    assert!(
        !early
            .iter()
            .any(|e| matches!(e, Ok(StreamEvent::ToolCallReady { .. })))
    );
    let events = replay(&frames)
        .await
        .into_iter()
        .collect::<Result<Vec<_>, _>>()
        .unwrap();
    assert_eq!(events[0], StreamEvent::ReasoningDelta("step".into()));
    assert_eq!(events[1], StreamEvent::TextDelta("好的".into()));
    assert!(events.iter().any(|e|matches!(e,StreamEvent::ToolCallReady{call,..} if call.name=="check" && !call.id.is_empty())));
    assert!(events.iter().any(|e|matches!(e,StreamEvent::ProviderOutput(parts) if parts[2]["thoughtSignature"]=="fixture")));
    assert!(events.iter().any(|e|matches!(e,StreamEvent::Usage(u) if u.total_tokens==63 && u.cached_input_tokens==Some(10) && u.output_tokens==13)));
    assert_eq!(
        events.last(),
        Some(&StreamEvent::Finished(FinishReason::ToolCalls))
    );
    let blocked = replay(&[json!({"promptFeedback":{"blockReason":"SAFETY"}})]).await;
    assert_eq!(
        blocked.last(),
        Some(&Ok(StreamEvent::Finished(FinishReason::ContentFilter)))
    );
}
