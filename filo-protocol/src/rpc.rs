//! A JSON-RPC record, independent of whether Filo implements its method.

use schemars::JsonSchema;
use serde::{
    Deserialize, Deserializer, Serialize,
    de::{self, DeserializeOwned},
};
use serde_json::{Number, Value, json};

use crate::{events::NotificationBody, requests::RequestBody, types::JsonObject};

#[derive(Serialize, JsonSchema)]
#[serde(untagged)]
pub enum Message {
    Request(Request),
    Notification(Notification),
    Success(SuccessResponse),
    Error(ErrorResponse),
}

impl<'de> Deserialize<'de> for Message {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let object = JsonObject::deserialize(deserializer)?;
        let has_method = object.contains_key("method");
        let has_id = object.contains_key("id");
        let has_result = object.contains_key("result");
        let value = Value::Object(object);
        let message = match (has_method, has_id, has_result) {
            (true, true, _) => serde_json::from_value(value).map(Self::Request),
            (true, false, _) => serde_json::from_value(value).map(Self::Notification),
            (false, _, true) => serde_json::from_value(value).map(Self::Success),
            (false, _, false) => serde_json::from_value(value).map(Self::Error),
        };
        message.map_err(de::Error::custom)
    }
}

#[derive(Deserialize, Serialize, JsonSchema)]
pub enum RpcVersion {
    #[serde(rename = "2.0")]
    V2,
}

#[derive(Clone, PartialEq, Eq, Hash, Deserialize, Serialize, JsonSchema)]
#[serde(untagged)]
pub enum Id {
    String(String),
    Number(Number),
    Null,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(untagged)]
pub enum Parameters {
    Named(JsonObject),
    Positional(Vec<Value>),
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub jsonrpc: RpcVersion,
    pub id: Id,
    pub method: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Parameters")]
    pub params: Option<Parameters>,
}

impl Request {
    pub fn new(id: Id, body: &RequestBody) -> serde_json::Result<Self> {
        let call = encode_body(body)?;
        Ok(Self {
            jsonrpc: RpcVersion::V2,
            id,
            method: call.method,
            params: Some(call.params),
        })
    }

    pub fn body(&self) -> serde_json::Result<RequestBody> {
        decode_body(&self.method, &self.params)
    }
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct Notification {
    pub jsonrpc: RpcVersion,
    pub method: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    #[schemars(with = "Parameters")]
    pub params: Option<Parameters>,
}

impl Notification {
    pub fn new(body: &NotificationBody) -> serde_json::Result<Self> {
        let call = encode_body(body)?;
        Ok(Self {
            jsonrpc: RpcVersion::V2,
            method: call.method,
            params: Some(call.params),
        })
    }

    pub fn body(&self) -> serde_json::Result<NotificationBody> {
        decode_body(&self.method, &self.params)
    }
}

#[derive(Deserialize)]
struct EncodedCall {
    method: String,
    params: Parameters,
}

fn encode_body(body: &impl Serialize) -> serde_json::Result<EncodedCall> {
    serde_json::from_value(serde_json::to_value(body)?)
}

fn decode_body<T: DeserializeOwned>(
    method: &str,
    params: &Option<Parameters>,
) -> serde_json::Result<T> {
    let Some(Parameters::Named(params)) = params else {
        return Err(de::Error::custom(
            "Filo methods require an object in params",
        ));
    };
    serde_json::from_value(json!({ "method": method, "params": params }))
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SuccessResponse {
    pub jsonrpc: RpcVersion,
    pub id: Id,
    pub result: Value,
}

impl SuccessResponse {
    /// Use `CommandResult` or `HostResult` and the method of the matching request.
    pub fn body<T: DeserializeOwned>(&self, method: &str) -> serde_json::Result<T> {
        serde_json::from_value(json!({ "method": method, "result": self.result }))
    }
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ErrorResponse {
    pub jsonrpc: RpcVersion,
    pub id: Id,
    pub error: RpcError,
}

#[derive(Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RpcError {
    pub code: i64,
    pub message: String,
    #[serde(
        default,
        deserialize_with = "present",
        skip_serializing_if = "Option::is_none"
    )]
    pub data: Option<Value>,
}

// Preserve a present JSON null when the inner type accepts it.
pub(crate) fn present<'de, D, T>(deserializer: D) -> Result<Option<T>, D::Error>
where
    D: Deserializer<'de>,
    T: Deserialize<'de>,
{
    T::deserialize(deserializer).map(Some)
}
