use std::{
    collections::BTreeMap,
    sync::{Arc, Mutex},
};

use filo_llm::{
    ChatMessage, FinishReason, ModelClient, ModelEndpoint, ModelError, ModelFormat, ModelRequest,
    Reasoning, StreamEvent, Usage,
};
use filo_protocol::requests::ModelCompleteParams;
use filo_protocol::types::{
    AvailableModel, ModelRef, Provider, ProviderApi, ProviderModel, ThinkingLevel,
};
use futures_util::StreamExt;

type Models = BTreeMap<String, Arc<Entry>>;

#[derive(Default)]
pub(super) struct Catalog(Mutex<BTreeMap<String, Models>>);

pub(super) struct Entry {
    pub endpoint: Arc<ModelEndpoint>,
    pub client: Arc<ModelClient>,
    model: ProviderModel,
}

impl Catalog {
    pub(super) fn replace(&self, providers: Vec<Provider>) -> Result<(), ModelError> {
        let client = Arc::new(ModelClient::new()?);
        let mut entries = BTreeMap::new();
        for provider in providers {
            if provider.id.is_empty() || entries.contains_key(&provider.id) {
                return Err(ModelError::InvalidConfiguration(
                    "provider IDs must be nonempty and unique",
                ));
            }
            // Each model belongs to one wire format. All formats share the same trusted proxy.
            let endpoint = |api| {
                let format = match api {
                    ProviderApi::OpenaiCompletions => ModelFormat::OpenaiCompletions,
                    ProviderApi::OpenaiResponses => ModelFormat::OpenaiResponses,
                    ProviderApi::AnthropicMessages => ModelFormat::AnthropicMessages,
                    ProviderApi::GoogleGenerativeAi => ModelFormat::GoogleGenerativeAi,
                    ProviderApi::GoogleVertex => ModelFormat::GoogleVertex,
                    ProviderApi::MistralConversations => ModelFormat::MistralConversations,
                    ProviderApi::PiMessages => ModelFormat::PiMessages,
                    ProviderApi::BedrockConverseStream => ModelFormat::BedrockConverseStream,
                };
                ModelEndpoint::via_proxy_format(
                    format,
                    &provider.base_url,
                    &provider.token,
                    &provider.headers,
                )
                .map(Arc::new)
            };
            let mut endpoints = BTreeMap::from([(provider.api, endpoint(provider.api)?)]);
            let mut models = BTreeMap::new();
            for model in provider.models {
                if model
                    .context_window_override
                    .is_some_and(|window| window == 0 || window > model.context_window)
                {
                    return Err(ModelError::InvalidConfiguration(
                        "context window override exceeds the model limits",
                    ));
                }
                if model.id.is_empty() || models.contains_key(&model.id) {
                    return Err(ModelError::InvalidConfiguration(
                        "model IDs must be nonempty and unique per provider",
                    ));
                }
                let api = model.api.unwrap_or(provider.api);
                let endpoint = match endpoints.entry(api) {
                    std::collections::btree_map::Entry::Occupied(row) => row.into_mut(),
                    std::collections::btree_map::Entry::Vacant(row) => row.insert(endpoint(api)?),
                };
                models.insert(
                    model.id.clone(),
                    Arc::new(Entry {
                        endpoint: Arc::clone(endpoint),
                        client: Arc::clone(&client),
                        model,
                    }),
                );
            }
            entries.insert(provider.id, models);
        }
        *self.0.lock().unwrap() = entries;
        Ok(())
    }

    pub(super) fn get(&self, model: &ModelRef) -> Option<Arc<Entry>> {
        self.0
            .lock()
            .unwrap()
            .get(&model.provider)
            .and_then(|models| models.get(&model.id))
            .cloned()
    }

    pub(super) fn models(&self) -> Vec<AvailableModel> {
        self.0
            .lock()
            .unwrap()
            .iter()
            .flat_map(|(provider, models)| {
                models.values().map(|entry| {
                    let model = &entry.model;
                    AvailableModel {
                        model: ModelRef {
                            provider: provider.clone(),
                            id: model.id.clone(),
                        },
                        name: model.name.clone(),
                        context_window: model.context_window,
                        max_tokens: model.max_tokens,
                        input: model.input.clone(),
                        thinking_levels: LEVELS
                            .into_iter()
                            .filter(|level| {
                                reasoning(entry.endpoint.format(), model, *level).is_ok()
                            })
                            .collect(),
                    }
                })
            })
            .collect()
    }
}

const LEVELS: [ThinkingLevel; 7] = [
    ThinkingLevel::Off,
    ThinkingLevel::Minimal,
    ThinkingLevel::Low,
    ThinkingLevel::Medium,
    ThinkingLevel::High,
    ThinkingLevel::Xhigh,
    ThinkingLevel::Max,
];

impl Entry {
    // This side request does not have a thread, a tool loop, a history or a retry policy.
    pub(super) async fn complete(&self, params: ModelCompleteParams) -> Result<String, ModelError> {
        let model = self
            .model(&params.model.id)
            .ok_or(ModelError::Interrupted)?;
        let mut request = ModelRequest::new(
            params.model.id,
            vec![
                ChatMessage::System(params.system),
                ChatMessage::User(params.input),
            ],
        );
        request.provider = params.model.provider;
        request.max_tokens = Some(model.max_tokens.min(u64::from(params.max_tokens)) as u32);
        let stream = self.client.stream(&self.endpoint, &request).await?;
        tokio::pin!(stream);
        let mut text = String::new();
        while let Some(event) = stream.next().await {
            match event? {
                StreamEvent::TextDelta(delta) if text.len() + delta.len() <= 8192 => {
                    text.push_str(&delta)
                }
                StreamEvent::Finished(FinishReason::Stop) if !text.trim().is_empty() => {
                    return Ok(text);
                }
                StreamEvent::TextDelta(_)
                | StreamEvent::ToolCallDelta { .. }
                | StreamEvent::ToolCallReady { .. }
                | StreamEvent::Finished(_) => return Err(ModelError::Interrupted),
                _ => (),
            }
        }
        Err(ModelError::Interrupted)
    }

    pub(super) fn model(&self, id: &str) -> Option<&ProviderModel> {
        (id == self.model.id).then_some(&self.model)
    }

    pub(super) fn reasoning(
        &self,
        id: &str,
        level: ThinkingLevel,
    ) -> Result<Option<Reasoning>, ModelError> {
        let model = self.model(id).ok_or(ModelError::InvalidConfiguration(
            "model is no longer in the provider catalog",
        ))?;
        reasoning(self.endpoint.format(), model, level)
    }

    /// The level to use where `wanted` is not on offer, as after an update of the provider's
    /// models: the next higher one, else the next lower one. For a model that always thinks, "off"
    /// has meant its own default. No catalog names that one, so the level nearest to medium it is.
    pub(super) fn nearest(&self, id: &str, wanted: ThinkingLevel) -> ThinkingLevel {
        let offers = |level: &ThinkingLevel| self.reasoning(id, *level).is_ok();
        if offers(&wanted) {
            return wanted;
        }
        let from = match wanted {
            ThinkingLevel::Off => ThinkingLevel::Medium,
            level => level,
        };
        let at = LEVELS.iter().position(|level| *level == from);
        let (lower, higher) = LEVELS.split_at(at.unwrap_or_default());
        let mut near = higher.iter().chain(lower[1..].iter().rev()).copied();
        near.find(offers).unwrap_or(ThinkingLevel::Off)
    }
}

pub(super) fn level_name(level: ThinkingLevel) -> &'static str {
    match level {
        ThinkingLevel::Off => "off",
        ThinkingLevel::Minimal => "minimal",
        ThinkingLevel::Low => "low",
        ThinkingLevel::Medium => "medium",
        ThinkingLevel::High => "high",
        ThinkingLevel::Xhigh => "xhigh",
        ThinkingLevel::Max => "max",
    }
}

fn reasoning(
    format: ModelFormat,
    model: &ProviderModel,
    level: ThinkingLevel,
) -> Result<Option<Reasoning>, ModelError> {
    let option = model.thinking_level_map.get(level_name(level));
    if let Some(effort) = option.and_then(serde_json::Value::as_str)
        && (matches!(effort, "low" | "medium" | "high" | "xhigh" | "max")
            || matches!(
                format,
                ModelFormat::OpenaiCompletions
                    | ModelFormat::OpenaiResponses
                    | ModelFormat::MistralConversations
                    | ModelFormat::PiMessages
            ) && matches!(effort, "none" | "minimal"))
    {
        return Ok(Some(Reasoning::Effort(effort.into())));
    }
    if format == ModelFormat::AnthropicMessages
        && let Some(budget) = option
            .and_then(serde_json::Value::as_u64)
            .and_then(|value| u32::try_from(value).ok())
        && budget >= 1024
        && u64::from(budget) < model.max_tokens
    {
        return Ok(Some(Reasoning::Budget(budget)));
    }
    // Like pi, a null says that the model cannot do without thinking.
    let always = || {
        option.is_some_and(serde_json::Value::is_null)
            && LEVELS[1..]
                .iter()
                .any(|level| reasoning(format, model, *level).is_ok())
    };
    if level == ThinkingLevel::Off && !always() {
        return Ok(None);
    }
    Err(ModelError::InvalidConfiguration(
        "thinking level is unavailable for this model",
    ))
}

#[derive(Clone, Copy, Default)]
pub(super) struct Rates {
    input: f64,
    output: f64,
    cache_read: f64,
    cache_write: f64,
}

impl Rates {
    pub(super) fn from(model: &ProviderModel) -> Self {
        let rate = |key: &str| {
            model
                .cost
                .get(key)
                .and_then(serde_json::Value::as_f64)
                .filter(|value| *value >= 0.0 && value.is_finite())
        };
        let input = rate("input").unwrap_or_default();
        Self {
            input,
            output: rate("output").unwrap_or_default(),
            cache_read: rate("cacheRead").unwrap_or(input),
            cache_write: rate("cacheWrite").unwrap_or(input),
        }
    }

    pub(super) fn estimate(self, usage: Option<Usage>) -> serde_json::Value {
        let mut reads = 0.0;
        let mut writes = 0.0;
        let mut input = 0.0;
        let mut output = 0.0;
        if let Some(usage) = usage {
            let read = usage
                .cached_input_tokens
                .unwrap_or_default()
                .min(usage.input_tokens);
            let write = usage
                .cache_write_tokens
                .unwrap_or_default()
                .min(usage.input_tokens - read);
            let billed = |tokens, rate| tokens as f64 / 1_000_000.0 * rate;
            reads = billed(read, self.cache_read);
            writes = billed(write, self.cache_write);
            input = billed(usage.input_tokens - read - write, self.input);
            output = billed(usage.output_tokens, self.output);
        }
        serde_json::json!({"input":input,"output":output,"cacheRead":reads,"cacheWrite":writes,
                           "total":input + output + reads + writes})
    }
}

#[cfg(test)]
mod mixed_protocol_tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn mixed_protocol_catalog_keeps_one_identity_and_resolves_formats_by_model() {
        let item = |id: &str| json!({"id":id,"name":id,"contextWindow":8192,"maxTokens":256,"input":["text"],"cost":{},"thinkingLevelMap":{}});
        let provider = |id: &str| {
            let mut alt = item(id);
            alt["api"] = json!("anthropic-messages");
            serde_json::from_value(json!({"id":"one","api":"openai-completions","baseUrl":"http://127.0.0.1:8123/providers/one","headers":{},"token":"fixture","models":[item("main"),alt]})).unwrap()
        };
        let catalog = Catalog::default();
        catalog.replace(vec![provider("other")]).unwrap();
        let lookup = |id: &str| {
            catalog
                .get(&ModelRef {
                    provider: "one".into(),
                    id: id.into(),
                })
                .unwrap()
                .endpoint
                .format()
        };
        assert_eq!(lookup("main"), ModelFormat::OpenaiCompletions);
        assert_eq!(lookup("other"), ModelFormat::AnthropicMessages);
        assert_eq!(catalog.models().len(), 2);
        assert!(catalog.replace(vec![provider("main")]).is_err());
        assert_eq!(lookup("other"), ModelFormat::AnthropicMessages);
    }
    #[test]
    fn a_level_that_is_gone_gives_way_to_the_nearest_one() {
        use ThinkingLevel::{High, Low, Max, Medium, Minimal, Off};
        let entry = |levels: serde_json::Value| {
            let catalog = Catalog::default();
            let provider = json!({"id":"one","api":"openai-completions","baseUrl":"http://127.0.0.1:8123/providers/one","headers":{},"token":"fixture","models":[
                {"id":"m","name":"m","contextWindow":8192,"maxTokens":256,"input":["text"],"cost":{},"thinkingLevelMap":levels}]});
            catalog
                .replace(vec![serde_json::from_value(provider).unwrap()])
                .unwrap();
            catalog
                .get(&ModelRef {
                    provider: "one".into(),
                    id: "m".into(),
                })
                .unwrap()
        };
        let kimi = entry(json!({"low":"low","high":"high","max":"max"}));
        for (wanted, settled) in [
            (Medium, High),
            (Minimal, Low),
            (Low, Low),
            (Max, Max),
            (Off, Off),
        ] {
            assert!(kimi.nearest("m", wanted) == settled);
        }
        assert!(entry(json!({"low":"low"})).nearest("m", Max) == Low);
        // Always thinking: "off" is not on offer, unless nothing else is.
        let always = entry(json!({"off":null,"low":"low","high":"high","max":"max"}));
        assert!(always.reasoning("m", Off).is_err());
        assert!(always.nearest("m", Off) == High);
        assert!(always.nearest("m", Low) == Low);
        assert!(entry(json!({"off":null})).nearest("m", Off) == Off);
        assert!(entry(json!({"off":null})).reasoning("m", Off).is_ok());
        assert!(entry(json!({})).nearest("m", High) == Off);
    }
}
