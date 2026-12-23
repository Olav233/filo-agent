use filo_llm::{
    ChatMessage, CompletionsRequest, FinishReason, ModelError, StreamEvent, ToolCall, ToolChoice,
    ToolDefinition, Usage, decode_completions,
};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};

const TEXT: &[u8] = include_bytes!("fixtures/text.sse");
const TOOL: &[u8] = include_bytes!("fixtures/tool.sse");
const PARALLEL: &[u8] = include_bytes!("fixtures/parallel.sse");

async fn replay(chunks: impl IntoIterator<Item = &[u8]>) -> Vec<Result<StreamEvent, ModelError>> {
    decode_completions(stream::iter(
        chunks.into_iter().map(Ok::<_, std::io::Error>),
    ))
    .collect()
    .await
}

fn events(results: Vec<Result<StreamEvent, ModelError>>) -> Vec<StreamEvent> {
    results.into_iter().collect::<Result<_, _>>().unwrap()
}

fn args(city: &str) -> serde_json::Map<String, Value> {
    json!({"city":city}).as_object().unwrap().clone()
}

#[tokio::test]
async fn text_reasoning_usage_and_stop_are_invariant_across_byte_splits() {
    let expected = vec![
        StreamEvent::ReasoningDelta("先思考。".into()),
        StreamEvent::TextDelta("你好，".into()),
        StreamEvent::TextDelta("Filo🙂".into()),
        StreamEvent::Usage(Usage {
            input_tokens: 10,
            output_tokens: 4,
            total_tokens: 14,
            cached_input_tokens: Some(3),

            cache_write_tokens: None,
            reasoning_tokens: Some(1),
        }),
        StreamEvent::Finished(FinishReason::Stop),
    ];
    assert_eq!(events(replay([TEXT]).await), expected);
    assert_eq!(events(replay(TEXT.chunks(1)).await), expected);
    let crlf = std::str::from_utf8(TEXT).unwrap().replace('\n', "\r\n");
    assert_eq!(events(replay(crlf.as_bytes().chunks(1)).await), expected);
    for split in 0..=TEXT.len() {
        let (left, right) = TEXT.split_at(split);
        assert_eq!(
            events(replay([left, right]).await),
            expected,
            "split at {split}"
        );
    }
}

#[tokio::test]
async fn one_tool_call_assembles_json_arguments_after_the_terminal_frame() {
    let output = events(replay(TOOL.chunks(7)).await);
    assert!(matches!(
        output[0],
        StreamEvent::ToolCallDelta { index: 0, .. }
    ));
    assert_eq!(
        output[3],
        StreamEvent::ToolCallReady {
            index: 0,
            call: ToolCall {
                id: "call_a".into(),
                name: "lookup_city".into(),
                arguments: args("北京"),
            }
        }
    );
    assert_eq!(output[4], StreamEvent::Finished(FinishReason::ToolCalls));
}

#[tokio::test]
async fn interleaved_tools_are_assembled_by_index_and_usage_follows_the_calls() {
    let output = events(replay(PARALLEL.chunks(1)).await);
    assert_eq!(
        output[4..],
        [
            StreamEvent::ToolCallReady {
                index: 0,
                call: ToolCall {
                    id: "call_a".into(),
                    name: "lookup_city".into(),
                    arguments: args("台北"),
                }
            },
            StreamEvent::ToolCallReady {
                index: 1,
                call: ToolCall {
                    id: "call_b".into(),
                    name: "lookup_city".into(),
                    arguments: args("东京"),
                }
            },
            StreamEvent::Usage(Usage {
                input_tokens: 20,
                output_tokens: 9,
                total_tokens: 29,
                cached_input_tokens: None,

                cache_write_tokens: None,
                reasoning_tokens: None
            }),
            StreamEvent::Finished(FinishReason::ToolCalls),
        ]
    );
}

#[tokio::test]
async fn truncated_stream_and_invalid_arguments_never_commit_tools() {
    let raw = std::str::from_utf8(TOOL).unwrap();
    let truncated = raw.split("data: [DONE]").next().unwrap();
    let results = replay([truncated.as_bytes()]).await;
    assert!(matches!(results.last(), Some(Err(ModelError::Interrupted))));
    assert!(results.last().unwrap().as_ref().unwrap_err().is_retryable());
    let malformed = raw.replace("京\\\"}", "京");
    let results = replay([malformed.as_bytes()]).await;
    assert!(matches!(
        results.last(),
        Some(Err(ModelError::InvalidToolArguments { index: 0 }))
    ));
    for result in results {
        assert!(!matches!(
            result,
            Ok(StreamEvent::ToolCallReady { .. } | StreamEvent::Finished(_))
        ));
    }
    let limited = raw.replace(
        "\"finish_reason\":\"tool_calls\"",
        "\"finish_reason\":\"length\"",
    );
    let output = events(replay([limited.as_bytes()]).await);
    assert_eq!(
        output.last(),
        Some(&StreamEvent::Finished(FinishReason::Length))
    );
    assert!(
        output
            .iter()
            .all(|event| !matches!(event, StreamEvent::ToolCallReady { .. }))
    );
}

#[tokio::test]
async fn a_repeated_finish_can_report_usage_but_cannot_change_the_completed_choice() {
    let finish = "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n";
    let repeat = "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":0,\"total_tokens\":3}}\n\n";
    let end = b"data: [DONE]\n\n";
    let output = events(replay([finish.as_bytes(), repeat.as_bytes(), end]).await);
    assert_eq!(
        output,
        [
            StreamEvent::Usage(Usage {
                input_tokens: 3,
                output_tokens: 0,
                total_tokens: 3,
                cached_input_tokens: None,

                cache_write_tokens: None,
                reasoning_tokens: None,
            }),
            StreamEvent::Finished(FinishReason::Stop)
        ]
    );
    let changed = repeat.replace("\"delta\":{}", "\"delta\":{\"content\":\"late\"}");
    let output = replay([finish.as_bytes(), changed.as_bytes(), end]).await;
    assert_eq!(
        output,
        [Err(ModelError::InvalidEvent(
            "choice data after its finish reason"
        ))]
    );
}

#[test]
fn request_encodes_tools_and_history_in_chat_completions_format() {
    let mut request = CompletionsRequest::new(
        "fixture",
        vec![
            ChatMessage::System("use tools".into()),
            ChatMessage::User("天气如何？".into()),
            ChatMessage::Assistant {
                text: None,
                state: None,
                tool_calls: vec![ToolCall {
                    id: "call_a".into(),
                    name: "lookup_city".into(),
                    arguments: args("北京"),
                }],
            },
            ChatMessage::Tool {
                call_id: "call_a".into(),
                text: "晴".into(),
                images: Vec::new(),
                is_error: false,
            },
        ],
    );
    request.tools.push(ToolDefinition {
        name: "lookup_city".into(),
        description: None,
        parameters: json!({"type":"object","properties":{"city":{"type":"string"}}}),
    });
    request.tool_choice = Some(ToolChoice::Auto);
    let encoded = request.encode().unwrap();
    assert_eq!(encoded["stream"], true);
    assert_eq!(encoded["stream_options"]["include_usage"], true);
    assert_eq!(encoded["tool_choice"], "auto");
    assert_eq!(
        encoded["messages"][2]["tool_calls"][0]["function"]["arguments"],
        "{\"city\":\"北京\"}"
    );
    assert_eq!(encoded["messages"][3]["tool_call_id"], "call_a");
    assert_eq!(encoded["tools"][0]["function"]["name"], "lookup_city");
    request.include_usage = false;
    assert!(request.encode().unwrap().get("stream_options").is_none());
}

#[tokio::test]
async fn server_search_is_history_for_the_same_model_not_a_local_tool_call() {
    let steps = json!([{"index":0,"calls":[{"type":"deepseek_web_search","status":"completed",
        "sources":[{"url":"https://example.org/"}]}]}]);
    let frame = json!({"choices":[{"index":0,"delta":{"content":"Answer","server_tool_calls":steps,
        "annotations":[{"type":"url_citation","url_citation":{"url":"https://example.org/"}},
        {"type":"url_citation","url_citation":{"url":"javascript:alert(1)"}}]},"finish_reason":"stop"}]});
    let wire = format!("data: {frame}\n\ndata: [DONE]\n\n");
    let out = events(replay(wire.as_bytes().chunks(3)).await);
    assert_eq!(out.last(), Some(&StreamEvent::Finished(FinishReason::Stop)));
    assert!(
        !out.iter()
            .any(|event| matches!(event, StreamEvent::ToolCallReady { .. }))
    );
    assert!(out.iter().any(|e|matches!(e,StreamEvent::TextDelta(t) if t.contains("https://example.org/") && !t.contains("javascript:"))));
    assert!(out.iter().any(
        |e| matches!(e,StreamEvent::ProviderOutput(items) if Some(items) == steps.as_array())
    ));
    let mut req = CompletionsRequest::new(
        "deepseek-flash",
        vec![ChatMessage::Assistant {
            text: Some("Answer".into()),
            tool_calls: vec![],
            state: Some(filo_llm::ProviderState {
                provider: "ds".into(),
                model: "deepseek-flash".into(),
                format: filo_llm::ModelFormat::OpenaiCompletions,
                items: steps.as_array().unwrap().clone(),
            }),
        }],
    );
    req.provider = "ds".into();
    assert_eq!(
        req.encode().unwrap()["messages"][0]["server_tool_calls"],
        steps
    );
    req.provider = "other".into();
    assert!(
        req.encode().unwrap()["messages"][0]
            .get("server_tool_calls")
            .is_none()
    );
}
