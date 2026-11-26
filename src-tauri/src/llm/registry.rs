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
            .connect_timeout(std::time::Duration::from_secs(30))
            .read_timeout(std::time::Duration::from_secs(600))
            .build()
            .unwrap_or_else(|_| reqwest::Client::new());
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
