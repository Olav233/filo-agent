#[cfg(debug_assertions)]
mod smoke {
    use filo_llm::{
        ChatMessage, CompletionsClient, CompletionsEndpoint, CompletionsRequest, FinishReason,
        ModelError, StreamEvent, ToolChoice, ToolDefinition, decode_completions,
    };
    use futures_util::{Stream, StreamExt, pin_mut, stream};
    use serde_json::json;

    pub async fn run() -> Result<(), Box<dyn std::error::Error>> {
        let args: Vec<String> = std::env::args().skip(1).collect();
        match args.as_slice() {
            [mode, path] if mode == "replay" => {
                let response = std::fs::read(path)?;
                let chunks = stream::iter(response.chunks(7).map(Ok::<_, std::io::Error>));
                verify(decode_completions(chunks)).await
            }
            [mode, base_url, model] if mode == "local" => {
                let url = reqwest::Url::parse(base_url)?;
                if !matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")) {
                    return Err("The local smoke test requires a loopback URL".into());
                }
                let endpoint = CompletionsEndpoint::debug_direct(base_url)?;
                let client = CompletionsClient::new()?;
                verify(client.stream(&endpoint, &request(model)).await?).await
            }
            _ => Err("usage: completions_smoke local BASE_URL MODEL | replay CAPTURE_PATH".into()),
        }
    }

    fn request(model: &str) -> CompletionsRequest {
        let mut request = CompletionsRequest::new(model, vec![
            ChatMessage::System("Use the available function for city lookups. Call it immediately using the requested city.".into()),
            ChatMessage::User("Use lookup_city to look up Taipei. /no_think".into()),
        ]);
        request.tools.push(ToolDefinition {
            name: "lookup_city".into(),
            description: Some("Look up the requested city.".into()),
            parameters: json!({"type":"object","properties":{"city":{"type":"string"}},"required":["city"]}),
        });
        request.tool_choice = Some(ToolChoice::Auto);
        request.temperature = Some(0.0);
        request.max_tokens = Some(192);
        request
    }

    async fn verify(
        events: impl Stream<Item = Result<StreamEvent, ModelError>>,
    ) -> Result<(), Box<dyn std::error::Error>> {
        pin_mut!(events);
        let mut reasoning = 0;
        let mut deltas = 0;
        let mut verified_call = false;
        let mut finished = false;
        let mut usage = None;
        while let Some(event) = events.next().await {
            match event? {
                StreamEvent::ReasoningDelta(_) => reasoning += 1,
                StreamEvent::ToolCallDelta { .. } => deltas += 1,
                StreamEvent::ToolCallReady { index, call } => {
                    if verified_call
                        || index != 0
                        || call.name != "lookup_city"
                        || call.arguments.get("city") != Some(&json!("Taipei"))
                    {
                        return Err("The model returned an unexpected tool call".into());
                    }
                    verified_call = true;
                }
                StreamEvent::Usage(value) => usage = Some(value),
                StreamEvent::Finished(FinishReason::ToolCalls) => finished = true,
                StreamEvent::Finished(_) => {
                    return Err("The model stopped without a tool finish".into());
                }
                _ => {}
            }
        }
        let usage = usage.ok_or("No final usage was reported")?;
        if !finished || !verified_call || deltas == 0 {
            return Err("The tool stream did not complete".into());
        }
        println!("Reasoning deltas: {reasoning}; tool deltas: {deltas}");
        println!("ToolCallReady lookup_city({{\"city\":\"Taipei\"}})");
        println!(
            "Usage: {} input, {} output, {} total tokens",
            usage.input_tokens, usage.output_tokens, usage.total_tokens
        );
        println!("Finished(ToolCalls)");
        Ok(())
    }
}

#[cfg(debug_assertions)]
#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    smoke::run().await
}

#[cfg(not(debug_assertions))]
fn main() {
    eprintln!("Use a debug build for the local model smoke test");
    std::process::exit(2);
}
