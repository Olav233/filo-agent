//! Current model lists of the built-in providers. The bundled list is a snapshot, so the settings
//! page asks here when a provider is added or updated. Metadata comes from the public models.dev
//! catalogue. Some services also publish which models they serve without a key: only those lists
//! can tell that a model is gone. No key, account or configured address is ever sent.

use std::{
    collections::HashMap,
    io::Read,
    time::{Duration, Instant},
};

use reqwest::{
    Client,
    header::{ACCEPT_ENCODING, CONTENT_ENCODING},
    redirect::Policy,
};
use serde_json::{Map, Value, json};
use tokio::sync::Mutex;

const CATALOG: &str = "https://models.dev/api.json";
const FRESH: Duration = Duration::from_secs(600);
const MAX_BYTES: u64 = 48 * 1024 * 1024;
const FAILED: &str = "没能获取在线模型列表，请稍后重试。";

/// The catalogue's name for a built-in service, and the service's own list if it is public.
/// `None` for services the catalogue does not cover.
fn source(service: &str) -> Option<(&str, Option<&'static str>)> {
    let name = match service {
        "ant-ling" => "bailing",
        "fireworks" => "fireworks-ai",
        "kimi-coding" => "kimi-code-plan-cn",
        "qwen-token-plan" => "alibaba-token-plan",
        "qwen-token-plan-cn" => "alibaba-token-plan-cn",
        "together" => "togetherai",
        "vercel-ai-gateway" => "vercel",
        "zai" => "zai-coding-plan",
        "zai-coding-cn" => "zhipuai-coding-plan",
        "amazon-bedrock"
        | "anthropic"
        | "azure"
        | "baseten"
        | "cerebras"
        | "cloudflare-ai-gateway"
        | "cloudflare-workers-ai"
        | "deepseek"
        | "github-copilot"
        | "google"
        | "google-vertex"
        | "groq"
        | "huggingface"
        | "meta"
        | "minimax"
        | "minimax-cn"
        | "mistral"
        | "moonshotai"
        | "moonshotai-cn"
        | "nvidia"
        | "openai"
        | "opencode"
        | "opencode-go"
        | "openrouter"
        | "xai"
        | "xiaomi"
        | "xiaomi-token-plan-ams"
        | "xiaomi-token-plan-cn"
        | "xiaomi-token-plan-sgp" => service,
        _ => return None,
    };
    let served = match service {
        "huggingface" => Some("https://router.huggingface.co/v1/models"),
        "nvidia" => Some("https://integrate.api.nvidia.com/v1/models"),
        "opencode" => Some("https://opencode.ai/zen/v1/models"),
        "opencode-go" => Some("https://opencode.ai/zen/go/v1/models"),
        "openrouter" => Some("https://openrouter.ai/api/v1/models"),
        "vercel-ai-gateway" => Some("https://ai-gateway.vercel.sh/v1/models"),
        _ => None,
    };
    Some((name, served))
}

/// Keeps what the settings page needs to place a model: the whole catalogue is several megabytes.
fn trim(catalog: Value) -> Option<HashMap<String, Value>> {
    let Value::Object(providers) = catalog else {
        return None;
    };
    let list = providers
        .into_iter()
        .filter_map(|(id, provider)| {
            let models: Map<String, Value> = provider["models"]
                .as_object()?
                .iter()
                .map(|(id, model)| {
                    let options = model["reasoning_options"].as_array().into_iter().flatten();
                    let efforts = options
                        .clone()
                        .find(|option| option["type"] == "effort")
                        .map(|option| &option["values"]);
                    // Its controls are listed, and none of them turns thinking off.
                    let always = options.clone().next().is_some()
                        && !options.clone().any(|option| {
                            option["type"] == "toggle"
                                || option["min"] == 0
                                || option["values"]
                                    .as_array()
                                    .is_some_and(|values| values.iter().any(|value| value == "none"))
                        });
                    let kept = json!({
                        "name":model["name"], "limit":model["limit"], "modalities":model["modalities"],
                        "reasoning":model["reasoning"], "levels":efforts, "always":always, "toolCall":model["tool_call"],
                        "status":model["status"], "provider":model["provider"],
                    });
                    (id.clone(), kept)
                })
                .collect();
            Some((id, json!({"npm":provider["npm"],"models":models})))
        })
        .collect::<HashMap<_, _>>();
    (!list.is_empty()).then_some(list)
}

/// An unreadable or empty list says nothing, least of all that every model is gone.
fn served_ids(list: &Value) -> Option<Vec<String>> {
    let ids: Vec<String> = list["data"]
        .as_array()?
        .iter()
        .filter_map(|model| Some(model["id"].as_str()?.to_owned()))
        .collect();
    (!ids.is_empty()).then_some(ids)
}

async fn fetch(client: &Client, url: &str) -> Option<Value> {
    let mut response = client
        .get(url)
        .header(ACCEPT_ENCODING, "gzip")
        .send()
        .await
        .ok()?
        .error_for_status()
        .ok()?;
    let zipped = response
        .headers()
        .get(CONTENT_ENCODING)
        .is_some_and(|value| value == "gzip");
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        body.extend_from_slice(&chunk);
        if body.len() as u64 > MAX_BYTES {
            return None;
        }
    }
    tokio::task::spawn_blocking(move || {
        if !zipped {
            return serde_json::from_slice(&body).ok();
        }
        let mut text = Vec::new();
        flate2::read::GzDecoder::new(body.as_slice())
            .take(MAX_BYTES)
            .read_to_end(&mut text)
            .ok()?;
        serde_json::from_slice(&text).ok()
    })
    .await
    .ok()?
}

pub(crate) struct ModelLists {
    client: Client,
    catalog: Mutex<Option<(Instant, HashMap<String, Value>)>>,
}

impl ModelLists {
    pub(crate) fn new() -> reqwest::Result<Self> {
        let client = Client::builder()
            .no_proxy()
            .redirect(Policy::none())
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(20))
            .build()?;
        Ok(Self {
            client,
            catalog: Mutex::new(None),
        })
    }

    pub(crate) async fn get(&self, service: &str) -> Result<Value, String> {
        let (name, served) = source(service).ok_or("这家供应商没有公开的在线模型列表。")?;
        self.read(CATALOG, name, served).await
    }

    async fn read(&self, catalog: &str, name: &str, served: Option<&str>) -> Result<Value, String> {
        let (known, served) = tokio::join!(self.known(catalog, name), async {
            served_ids(&fetch(&self.client, served?).await?)
        });
        let mut list = known.ok_or(FAILED)?;
        list["served"] = json!(served);
        Ok(list)
    }

    /// Holding the lock while loading lets a second request wait for the first one's answer.
    async fn known(&self, url: &str, name: &str) -> Option<Value> {
        let mut saved = self.catalog.lock().await;
        if saved.as_ref().is_none_or(|(at, _)| at.elapsed() > FRESH) {
            *saved = Some((Instant::now(), trim(fetch(&self.client, url).await?)?));
        }
        saved.as_ref()?.1.get(name).cloned()
    }
}

#[cfg(test)]
mod tests {
    use std::io::Write;

    use serde_json::{Value, json};
    use tokio::{
        io::{AsyncReadExt, AsyncWriteExt},
        net::TcpListener,
    };

    use super::{ModelLists, source};

    #[test]
    fn every_built_in_service_has_a_source_except_the_three_without_one() {
        let bundled: Value =
            serde_json::from_str(include_str!("../../src/lib/pi-models.json")).unwrap();
        let without: Vec<_> = bundled
            .as_array()
            .unwrap()
            .iter()
            .map(|service| service["id"].as_str().unwrap())
            .filter(|id| source(id).is_none())
            .collect();
        assert_eq!(
            without,
            [
                "qwen-token-plan-individual",
                "qwen-token-plan-individual-cn",
                "radius"
            ]
        );
        assert!(source("https://example.com").is_none());
    }

    /// Asks the real services: `cargo test … preview_models -- --ignored`.
    #[tokio::test]
    #[ignore = "needs the network"]
    async fn every_source_answers() {
        let bundled: Value =
            serde_json::from_str(include_str!("../../src/lib/pi-models.json")).unwrap();
        let lists = ModelLists::new().unwrap();
        for service in bundled.as_array().unwrap() {
            let id = service["id"].as_str().unwrap();
            let Some((_, served)) = source(id) else {
                continue;
            };
            let list = lists.get(id).await.unwrap_or_else(|e| panic!("{id}: {e}"));
            assert!(!list["models"].as_object().unwrap().is_empty(), "{id}");
            assert_eq!(list["served"].is_array(), served.is_some(), "{id}");
        }
    }

    #[tokio::test]
    async fn reads_a_compressed_catalogue_once_and_the_served_list_each_time() {
        let server = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}", server.local_addr().unwrap());
        let answers = tokio::spawn(async move {
            let mut asked = Vec::new();
            for _ in 0..4 {
                let (mut socket, _) = server.accept().await.unwrap();
                let mut request = vec![0; 4096];
                let read = socket.read(&mut request).await.unwrap();
                let request = String::from_utf8_lossy(&request[..read]).to_lowercase();
                let path = request.split(' ').nth(1).unwrap().to_owned();
                assert!(!request.contains("authorization"));
                let (status, head, body) = match path.as_str() {
                    "/catalog" => {
                        let text = json!({"demo":{"npm":"@ai-sdk/openai","key":"dropped","models":{
                            "m":{"name":"M","limit":{"context":2000,"output":10},"tool_call":true,"cost":{"input":1},
                            "reasoning_options":[{"type":"toggle"},{"type":"effort","values":["low","max"]}]},
                            "always":{"reasoning_options":[{"type":"effort","values":["low","max"]}]},
                            "none":{"reasoning_options":[{"type":"effort","values":["none","max"]}]},
                            "budget":{"reasoning_options":[{"type":"budget_tokens","min":0}]},
                            "unknown":{"reasoning_options":[]}}}});
                        let mut zip = flate2::write::GzEncoder::new(Vec::new(), Default::default());
                        zip.write_all(text.to_string().as_bytes()).unwrap();
                        (
                            "200 OK",
                            "content-encoding: gzip\r\n",
                            zip.finish().unwrap(),
                        )
                    }
                    "/served" => ("200 OK", "", br#"{"data":[{"id":"m"}]}"#.to_vec()),
                    "/empty" => ("200 OK", "", br#"{"data":[]}"#.to_vec()),
                    _ => ("500 Error", "", b"{}".to_vec()),
                };
                let head = format!(
                    "HTTP/1.1 {status}\r\n{head}content-length: {}\r\nconnection: close\r\n\r\n",
                    body.len()
                );
                socket.write_all(head.as_bytes()).await.unwrap();
                socket.write_all(&body).await.unwrap();
                asked.push(path);
            }
            asked
        });
        let lists = ModelLists::new().unwrap();
        let url = |path: &str| format!("{base}{path}");
        // A failed download is not remembered.
        assert!(lists.read(&url("/broken"), "demo", None).await.is_err());
        let list = lists
            .read(&url("/catalog"), "demo", Some(&url("/served")))
            .await
            .unwrap();
        assert_eq!(list["served"], json!(["m"]));
        assert_eq!(list["npm"], "@ai-sdk/openai");
        assert_eq!(list["models"]["m"]["toolCall"], true);
        assert_eq!(list["models"]["m"]["levels"], json!(["low", "max"]));
        assert_eq!(list["models"]["m"]["cost"], Value::Null);
        for id in ["m", "always", "none", "budget", "unknown"] {
            assert_eq!(list["models"][id]["always"], id == "always", "{id}");
        }
        // An empty list does not mean that everything is gone.
        let list = lists
            .read(&url("/catalog"), "demo", Some(&url("/empty")))
            .await
            .unwrap();
        assert_eq!(list["served"], Value::Null);
        assert!(lists.read(&url("/catalog"), "other", None).await.is_err());
        let mut asked = answers.await.unwrap();
        asked.sort();
        assert_eq!(asked, ["/broken", "/catalog", "/empty", "/served"]);
    }
}
