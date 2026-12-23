//! Resolve extra wire formats from the bundled definitions, never from a model-supplied URL.

use super::{Api, CloudAuth, Route, quota};
use reqwest::Url;
use serde::Deserialize;
use std::{io, sync::OnceLock};

#[derive(Deserialize)]
struct Service {
    routes: Vec<Template>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Template {
    api: Api,
    base_url: String,
}

fn services() -> &'static [Service] {
    static CATALOG: OnceLock<Vec<Service>> = OnceLock::new();
    CATALOG.get_or_init(|| {
        serde_json::from_str(include_str!("../../../src/lib/pi-models.json"))
            .expect("Valid built-in provider definitions")
    })
}

// Only Azure resource names and Cloudflare account/gateway IDs can vary on mixed routes.
fn bind(mut template: &str, mut actual: &str, target: &str) -> Option<String> {
    let mut resolved = target.to_owned();
    while let Some((prefix, after)) = template.split_once('{') {
        let (name, suffix) = after.split_once('}')?;
        let cloudflare = matches!(name, "CLOUDFLARE_ACCOUNT_ID" | "CLOUDFLARE_GATEWAY_ID");
        if !cloudflare && name != "AZURE_RESOURCE" {
            return None;
        }
        actual = actual.strip_prefix(prefix)?;
        let len = actual
            .bytes()
            .take_while(|b| b.is_ascii_alphanumeric() || *b == b'-' || (cloudflare && *b == b'_'))
            .count();
        if len == 0 {
            return None;
        }
        resolved = resolved.replace(&format!("{{{name}}}"), &actual[..len]);
        actual = &actual[len..];
        template = suffix;
    }
    (template == actual && !resolved.contains('{')).then_some(resolved)
}

fn alternate(base: &str, primary: Api, api: Api) -> Option<String> {
    services().iter().find_map(|service| {
        let source = service.routes.iter().find(|t| t.api == primary)?;
        let target = service.routes.iter().find(|t| t.api == api)?;
        bind(
            &source.base_url,
            base.trim_end_matches('/'),
            &target.base_url,
        )
    })
}

impl Route {
    pub(super) fn bind_formats(&mut self, base: &str, raw: &str) -> io::Result<()> {
        let invalid = || io::Error::other("Model format is unavailable at this provider");
        // The shipped and previously saved DeepSeek catalog uses Chat Completions
        // for both models. Only Pro needs the same-origin Responses wire for search.
        let pro_responses =
            self.api == Api::OpenaiCompletions && super::native_search::deepseek_base(base);
        for model in &mut self.models {
            if pro_responses && model["id"] == "deepseek-v4-pro" && model.get("api").is_none() {
                model["api"] = Api::OpenaiResponses.name().into();
            }
            let Some(value) = model.get("api") else {
                continue;
            };
            let api: Api = serde_json::from_value(value.clone()).map_err(|_| invalid())?;
            model["api"] = api.name().into();
            if api == self.api {
                continue;
            }
            if let Some(existing) = self.alternates.iter_mut().find(|r| r.api == api) {
                existing.models.push(model.clone());
                continue;
            }
            let other =
                if pro_responses && api == Api::OpenaiResponses && model["id"] == "deepseek-v4-pro"
                {
                    base.trim_end_matches('/').to_owned()
                } else {
                    alternate(base, self.api, api).ok_or_else(invalid)?
                };
            let target =
                Url::parse(&format!("{}{}", other, api.suffix())).map_err(|_| invalid())?;
            if target.scheme() != "https"
                || target.origin() != self.target.origin()
                || self.plan.is_some()
                || api.suffix() == self.api.suffix()
                || self
                    .alternates
                    .iter()
                    .any(|r| r.api.suffix() == api.suffix())
            {
                return Err(invalid());
            }
            let cloud_auth = match &self.cloud_auth {
                CloudAuth::Static => CloudAuth::Static,
                CloudAuth::Device(session) if session.matches(&other, api) => {
                    CloudAuth::Device(session.clone())
                }
                _ => return Err(invalid()),
            };
            let key = api.header(&target, raw, &cloud_auth)?;
            self.alternates.push(Route {
                api,
                target,
                key,
                cloud_auth,
                models: vec![model.clone()],
                alternates: Vec::new(),
                owner: self.owner.clone(),
                plan: None,
                slots: self.slots.clone(),
                pause: self.pause.clone(),
                quota: quota::Quota::default(),
                share_origin_budget: self.share_origin_budget,
            });
        }
        Ok(())
    }

    pub(super) fn for_suffix(&self, suffix: &str) -> Option<&Self> {
        std::iter::once(self)
            .chain(&self.alternates)
            .find(|r| r.api.suffix().trim_start_matches('/') == suffix)
    }

    pub(super) fn for_model(&self, id: &str) -> &Self {
        self.alternates
            .iter()
            .find(|r| r.models.iter().any(|m| m["id"] == id))
            .unwrap_or(self)
    }
}
