use std::sync::Arc;

use crate::config::models::ApiProtocol;
use crate::llm::anthropic::AnthropicProvider;
use crate::llm::gemini::GeminiProvider;
use crate::llm::openai_chat::OpenAiChatProvider;
use crate::llm::openai_responses::OpenAiResponsesProvider;
use crate::llm::LlmProvider;

pub struct ProviderRegistry {
    client: reqwest::Client,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        let client = reqwest::Client::builder()
            .user_agent(crate::llm::PRAGENT_USER_AGENT)
            .connect_timeout(std::time::Duration::from_secs(30))
            // Keep 600s read timeout for slow-TTFT deep thinking upstreams, while expiring idle
            // pooled sockets below common 60s NAT/gateway cutoffs and probing TCP keepalives.
            .read_timeout(std::time::Duration::from_secs(600))
            .pool_idle_timeout(Some(std::time::Duration::from_secs(45)))
            .tcp_keepalive(Some(std::time::Duration::from_secs(20)))
            // Never follow redirects: provider auth headers (x-api-key, x-goog-api-key,
            // custom headers) would otherwise be replayed to the redirect target.
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .expect("failed to build LLM HTTP client");
        Self { client }
    }

    pub fn get(&self, api: ApiProtocol) -> Arc<dyn LlmProvider> {
        match api {
            ApiProtocol::AnthropicMessages => Arc::new(AnthropicProvider::new(self.client.clone())),
            ApiProtocol::OpenaiCompletions => {
                Arc::new(OpenAiChatProvider::new(self.client.clone()))
            }
            ApiProtocol::OpenaiResponses => {
                Arc::new(OpenAiResponsesProvider::new(self.client.clone()))
            }
            ApiProtocol::GoogleGenerativeAi => Arc::new(GeminiProvider::new(self.client.clone())),
        }
    }
}

impl Default for ProviderRegistry {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use std::collections::HashMap;

    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;
    use tokio::sync::mpsc;
    use tokio_util::sync::CancellationToken;

    use super::ProviderRegistry;
    use crate::config::models::{ApiProtocol, ResolvedModel};
    use crate::config::settings::{ThinkingBudgets, ThinkingLevel};
    use crate::llm::{LlmRequest, PRAGENT_USER_AGENT};

    async fn capture_request_headers(
        api: ApiProtocol,
        custom_headers: HashMap<String, String>,
    ) -> Vec<String> {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            let mut raw = Vec::new();
            let mut buf = [0u8; 4096];
            while let Ok(n) = socket.read(&mut buf).await {
                if n == 0 {
                    break;
                }
                raw.extend_from_slice(&buf[..n]);
                if raw.windows(4).any(|w| w == b"\r\n\r\n") {
                    break;
                }
            }
            let _ = socket
                .write_all(
                    b"HTTP/1.1 200 OK\r\ncontent-type: text/event-stream\r\ncontent-length: 0\r\nconnection: close\r\n\r\n",
                )
                .await;
            String::from_utf8_lossy(&raw).into_owned()
        });

        let req = LlmRequest {
            model: ResolvedModel {
                id: "test-model".to_string(),
                name: "test-model".to_string(),
                provider: "test".to_string(),
                api,
                base_url: format!("http://{addr}"),
                reasoning: false,
                reasoning_levels: Vec::new(),
                supports_image: false,
                desktop_profile: Default::default(),
                context_window: 8192,
                max_tokens: 1024,
                compaction_keep_recent_tokens: None,
                headers: custom_headers,
                cost: None,
                auth_header: Some(false),
                compat: None,
            },
            api_key: None,
            system_prompt: String::new(),
            messages: Vec::new(),
            tools: Vec::new(),
            thinking_level: ThinkingLevel::Off,
            thinking_budgets: ThinkingBudgets::default(),
            desktop_task: false,
            max_tokens_override: None,
            extra_headers: HashMap::new(),
            session_id: None,
        };

        let registry = ProviderRegistry::new();
        let provider = registry.get(api);
        let (tx, _rx) = mpsc::unbounded_channel();
        let _ = provider.stream(req, tx, CancellationToken::new()).await;

        let raw_http = server.await.unwrap();
        raw_http
            .split("\r\n\r\n")
            .next()
            .unwrap_or("")
            .lines()
            .filter_map(|line| {
                let (name, value) = line.split_once(':')?;
                if name.trim().eq_ignore_ascii_case("user-agent") {
                    Some(value.trim().to_string())
                } else {
                    None
                }
            })
            .collect()
    }

    #[tokio::test]
    async fn all_llm_protocols_send_pragent_user_agent_by_default() {
        for api in [
            ApiProtocol::AnthropicMessages,
            ApiProtocol::OpenaiCompletions,
            ApiProtocol::OpenaiResponses,
            ApiProtocol::GoogleGenerativeAi,
        ] {
            let uas = capture_request_headers(api, HashMap::new()).await;
            assert_eq!(uas, vec![PRAGENT_USER_AGENT.to_string()], "api={api:?}");
        }
    }

    #[tokio::test]
    async fn model_custom_user_agent_overrides_default_without_duplication() {
        let mut headers = HashMap::new();
        headers.insert("User-Agent".to_string(), "CustomClient/9.9".to_string());
        let uas = capture_request_headers(ApiProtocol::OpenaiCompletions, headers).await;
        assert_eq!(uas, vec!["CustomClient/9.9".to_string()]);
    }
}
