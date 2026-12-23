use filo_llm::{FinishReason, ModelError, ModelFormat, StreamEvent, decode_model_stream};
use futures_util::{StreamExt, stream};
use serde_json::{Value, json};

fn sse(frames: &[Value]) -> String {
    frames
        .iter()
        .map(|frame| {
            format!(
                "event: {}\ndata: {frame}\n\n",
                frame["type"].as_str().unwrap()
            )
        })
        .collect()
}

async fn replay(format: ModelFormat, body: &str) -> Vec<Result<StreamEvent, ModelError>> {
    decode_model_stream(
        format,
        stream::iter(body.as_bytes().chunks(1).map(Ok::<_, ()>)),
    )
    .collect()
    .await
}

#[tokio::test]
async fn responses_commits_calls_only_after_a_complete_response() {
    let tool = json!({"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{\"path\":\"notes.txt\"}"});
    let mut frames = vec![
        json!({"type":"response.output_item.added","output_index":1,"item":{
            "type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":""}}),
        json!({"type":"response.reasoning_summary_text.delta","delta":"Checking notes."}),
        json!({"type":"response.function_call_arguments.delta","output_index":1,"delta":"{\"path\":"}),
        json!({"type":"response.function_call_arguments.delta","output_index":1,"delta":"\"notes.txt\"}"}),
        json!({"type":"response.output_item.done","output_index":1,"item":tool}),
    ];
    let interrupted = replay(ModelFormat::OpenaiResponses, &sse(&frames)).await;
    assert!(
        !interrupted
            .iter()
            .any(|event| matches!(event, Ok(StreamEvent::ToolCallReady { .. })))
    );
    assert!(matches!(
        interrupted.last(),
        Some(Err(ModelError::Interrupted))
    ));

    frames.push(json!({"type":"response.completed","response":{"status":"completed","output":[
        {"type":"reasoning","id":"rs_1","summary":[],"encrypted_content":"fixture-encrypted"}, tool
    ],"usage":{"input_tokens":1800,"output_tokens":30,"total_tokens":1830,
        "input_tokens_details":{"cached_tokens":1024},"output_tokens_details":{"reasoning_tokens":10}}}}));
    let events = replay(ModelFormat::OpenaiResponses, &sse(&frames)).await;
    assert!(events.iter().any(
        |event| matches!(event, Ok(StreamEvent::ReasoningDelta(text)) if text == "Checking notes.")
    ));
    assert!(events.iter().any(|event| matches!(event, Ok(StreamEvent::ToolCallReady {index:1, call}) if call.id == "call_1" && call.arguments["path"] == "notes.txt")));
    assert!(events.iter().any(|event| matches!(event, Ok(StreamEvent::ProviderOutput(items)) if items[0]["encrypted_content"] == "fixture-encrypted")));
    assert!(events.iter().any(|event| matches!(event, Ok(StreamEvent::Usage(usage)) if usage.cached_input_tokens == Some(1024))));
    assert_eq!(
        events.last(),
        Some(&Ok(StreamEvent::Finished(FinishReason::ToolCalls)))
    );
}

#[tokio::test]
async fn messages_preserves_signed_thinking_and_accumulates_usage() {
    let mut frames = vec![
        json!({"type":"message_start","message":{"content":[],"usage":{
            "input_tokens":10,"cache_creation_input_tokens":80,"cache_read_input_tokens":2000,"output_tokens":1}}}),
        json!({"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Plan"}}),
        json!({"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"fixture-signature"}}),
        json!({"type":"content_block_stop","index":0}),
        json!({"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"read","input":{}}}),
        json!({"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\"path\":\"notes.txt\"}"}}),
        json!({"type":"content_block_stop","index":1}),
        json!({"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":21}}),
    ];
    let interrupted = replay(ModelFormat::AnthropicMessages, &sse(&frames)).await;
    assert!(
        !interrupted
            .iter()
            .any(|event| matches!(event, Ok(StreamEvent::ToolCallReady { .. })))
    );
    frames.push(json!({"type":"message_stop"}));
    let events = replay(ModelFormat::AnthropicMessages, &sse(&frames)).await;
    assert!(events.iter().any(|event| matches!(event, Ok(StreamEvent::ProviderOutput(items)) if items[0]["signature"] == "fixture-signature")));
    assert!(events.iter().any(|event| matches!(event, Ok(StreamEvent::ToolCallReady {index:1, call}) if call.id == "toolu_1" && call.arguments["path"] == "notes.txt")));
    assert!(events.iter().any(|event| matches!(event, Ok(StreamEvent::Usage(usage)) if usage.input_tokens == 2090 && usage.output_tokens == 21 && usage.total_tokens == 2111 && usage.cache_write_tokens == Some(80))));
    assert_eq!(
        events.last(),
        Some(&Ok(StreamEvent::Finished(FinishReason::ToolCalls)))
    );
}

#[tokio::test]
async fn responses_recovers_text_from_the_terminal_item_without_emitting_partial_tools() {
    let frames = [
        json!({"type":"response.output_item.added","output_index":0,"item":{
            "type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":""}}),
        json!({"type":"response.incomplete","response":{
            "status":"incomplete","incomplete_details":{"reason":"max_output_tokens"},"output":[
                {"type":"function_call","id":"fc_1","call_id":"call_1","name":"read","arguments":"{"}
            ],
        }}),
    ];
    let events = replay(ModelFormat::OpenaiResponses, &sse(&frames)).await;
    assert!(
        !events
            .iter()
            .any(|event| matches!(event, Ok(StreamEvent::ToolCallReady { .. })))
    );
    assert_eq!(
        events.last(),
        Some(&Ok(StreamEvent::Finished(FinishReason::Length)))
    );

    let frames = [
        json!({"type":"response.completed","response":{"status":"completed","output":[
            {"type":"message","role":"assistant","content":[{"type":"output_text","text":"All done."}]}
        ]}}),
    ];
    let events = replay(ModelFormat::OpenaiResponses, &sse(&frames)).await;
    assert_eq!(
        events.first(),
        Some(&Ok(StreamEvent::TextDelta("All done.".into())))
    );
    assert_eq!(
        events.last(),
        Some(&Ok(StreamEvent::Finished(FinishReason::Stop)))
    );
}

#[tokio::test]
async fn ollama_recordings_replay_all_three_protocols() {
    for (format, raw, tokens) in [
        (
            ModelFormat::OpenaiCompletions,
            include_str!("fixtures/ollama-completions.sse"),
            164,
        ),
        (
            ModelFormat::OpenaiResponses,
            include_str!("fixtures/ollama-responses.sse"),
            109,
        ),
        (
            ModelFormat::AnthropicMessages,
            include_str!("fixtures/ollama-messages.sse"),
            119,
        ),
    ] {
        let events = replay(format, raw).await;
        let text: String = events
            .iter()
            .filter_map(|event| match event {
                Ok(StreamEvent::TextDelta(text)) => Some(text.as_str()),
                _ => None,
            })
            .collect();
        assert_eq!(text, "Filo ready.", "{format:?}");
        assert!(events.iter().any(|event| matches!(event,
            Ok(StreamEvent::Usage(usage)) if usage.input_tokens == 20 && usage.total_tokens == tokens
        )), "{format:?}");
        assert_eq!(
            events.last(),
            Some(&Ok(StreamEvent::Finished(FinishReason::Stop))),
            "{format:?}"
        );
    }
}

#[tokio::test]
async fn responses_keeps_server_search_for_followup_without_running_it_locally() {
    let web = json!({"type":"web_search_call","id":"s1","status":"completed","action":{"type":"search","queries":["example"]}});
    let wire = sse(&[
        json!({"type":"response.completed","response":{"status":"completed","output":[web,
        {"type":"message","role":"assistant","content":[{"type":"output_text","text":"Answer","annotations":[
            {"type":"url_citation","url":"https://example.org/"}]}]}]}}),
    ]);
    let out = replay(ModelFormat::OpenaiResponses, &wire).await;
    assert!(
        out.iter()
            .any(|e| matches!(e,Ok(StreamEvent::ProviderOutput(items)) if items[0]==web))
    );
    assert!(out.iter().any(
        |e| matches!(e,Ok(StreamEvent::TextDelta(text)) if text.contains("https://example.org/"))
    ));
    assert_eq!(
        out.last(),
        Some(&Ok(StreamEvent::Finished(FinishReason::Stop)))
    );
}
