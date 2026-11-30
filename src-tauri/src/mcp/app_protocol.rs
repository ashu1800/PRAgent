use serde::{Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};

const MAX_MESSAGE_BYTES: usize = 64 * 1024;
const MAX_ID_BYTES: usize = 256;
const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;
const PROTOCOL_VERSION: &str = "2026-01-26";

#[derive(Default)]
pub(super) enum AppProtocol {
    #[default]
    Pending,
    AwaitingNotification,
    Ready,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum RequestId {
    Text(String),
    Number(i64),
}

fn present_id<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<RequestId>, D::Error> {
    let id = RequestId::deserialize(deserializer)?;
    match &id {
        RequestId::Text(text) if text.len() <= MAX_ID_BYTES => Ok(Some(id)),
        RequestId::Number(number) if number.unsigned_abs() <= MAX_SAFE_INTEGER => Ok(Some(id)),
        _ => Err(serde::de::Error::custom("Invalid MCP App request ID")),
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Message {
    jsonrpc: String,
    #[serde(default, deserialize_with = "present_id")]
    id: Option<RequestId>,
    method: String,
    #[serde(default)]
    params: Option<Value>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AppInfo {
    name: String,
    version: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Initialize {
    protocol_version: String,
    app_info: AppInfo,
    #[serde(rename = "appCapabilities")]
    _app_capabilities: serde_json::Map<String, Value>,
}

fn error(id: RequestId, code: i64, message: &str) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
}

impl AppProtocol {
    pub(super) fn handle(&mut self, bytes: &[u8]) -> Result<Option<Value>, &'static str> {
        let invalid = "Invalid MCP App message";
        if bytes.len() > MAX_MESSAGE_BYTES {
            return Err(invalid);
        }
        let message: Message = serde_json::from_slice(bytes).map_err(|_| invalid)?;
        if message.jsonrpc != "2.0" || message.method.is_empty() {
            return Err(invalid);
        }
        if message.method == "ui/notifications/initialized" {
            if message.id.is_some()
                || !matches!(self, Self::AwaitingNotification)
                || !message.params.is_none_or(|params| params.is_object())
            {
                return Err(invalid);
            }
            *self = Self::Ready;
            return Ok(None);
        }
        let Some(id) = message.id else {
            return Err(invalid);
        };
        if message.method == "ui/initialize" {
            let acceptable = message
                .params
                .and_then(|params| serde_json::from_value::<Initialize>(params).ok())
                .is_some_and(|init| {
                    init.protocol_version == PROTOCOL_VERSION
                        && !init.app_info.name.is_empty()
                        && !init.app_info.version.is_empty()
                });
            if !matches!(self, Self::Pending) || !acceptable {
                return Ok(Some(error(id, -32602, "Initialization rejected")));
            }
            *self = Self::AwaitingNotification;
            return Ok(Some(json!({
                "jsonrpc": "2.0", "id": id,
                "result": {
                    "protocolVersion": PROTOCOL_VERSION,
                    "hostInfo": { "name": "PRAgent", "version": env!("CARGO_PKG_VERSION") },
                    "hostCapabilities": {},
                    "hostContext": {},
                }
            })));
        }
        if message.method == "ping" && matches!(self, Self::Ready) {
            return Ok(Some(json!({ "jsonrpc": "2.0", "id": id, "result": {} })));
        }
        Ok(Some(error(id, -32601, "Method not available")))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rejects_large_malformed_or_ambiguous_envelopes() {
        let mut protocol = AppProtocol::default();
        assert!(protocol.handle(&vec![b' '; MAX_MESSAGE_BYTES + 1]).is_err());
        for input in [
            r#"{"jsonrpc":"2.0","id":7.2,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":null,"method":"ui/notifications/initialized"}"#,
            r#"{"jsonrpc":"2.0","id":9007199254740992,"method":"ping"}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping","method":"ui/initialize"}"#,
            r#"{"jsonrpc":"2.0","id":1,"method":"ping","server":"unbound"}"#,
            r#"{"jsonrpc":"2.0","id":1,"result":{}}"#,
            r#"[{"jsonrpc":"2.0","id":1,"method":"ping"}]"#,
        ] {
            assert!(protocol.handle(input.as_bytes()).is_err(), "{input}");
        }
        assert!(matches!(protocol, AppProtocol::Pending));
    }
}
