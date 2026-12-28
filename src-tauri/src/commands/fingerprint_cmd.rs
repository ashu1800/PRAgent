use std::sync::{Arc, Mutex};
use std::time::Duration;

use lmfpd::{generate_challenges, parse_numbers, Decision, Output};
use serde::Serialize;
use tauri::ipc::Channel;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::agent::state::AppRuntimeState;
use crate::config::auth::AuthStore;
use crate::config::fingerprints::{self, ModelFingerprint};
use crate::config::models::{
    build_resolved_providers, load_models_config, ApiProtocol, ModelsConfig, ResolvedModel,
};
use crate::config::paths::PiPaths;
use crate::error::AppError;
use crate::llm::{is_context_overflow_error, LlmProvider};
use crate::session::compaction::{complete_text_attempt, TextRequestError};

const SAMPLES: usize = 3;
const TEST_TIMEOUT: Duration = Duration::from_secs(180);
const RETRY_DELAYS_MS: [u64; 2] = [2_000, 5_000];

#[derive(Clone, Copy, Default, Serialize)]
pub struct FingerprintProgress {
    completed: usize,
    retries: [Option<SampleRetry>; SAMPLES],
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "camelCase")]
struct SampleRetry {
    attempt: usize,
    wait_seconds: u64,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FingerprintError {
    Busy,
    Config,
    Reference,
    Provider,
    MissingKey,
    RouteChanged,
    ModelUnavailable,
    Endpoint,
    BadRequest,
    Auth,
    Quota,
    RateLimited,
    RetryExhausted,
    Sample,
    OutputLimit,
    NotModel,
    Analysis,
    Timeout,
    Save,
}

fn retry_delay(failure: &TextRequestError, retries: usize) -> Result<Duration, FingerprintError> {
    if matches!(failure.status, Some(401 | 403))
        || matches!(failure.error, AppError::AuthMissing(_))
    {
        return Err(FingerprintError::Auth);
    }
    // 部分网关也用 429 返回余额不足，不能当作临时限流重复计费。
    if let AppError::Llm(message) = &failure.error {
        let text = message.to_ascii_lowercase().replace('_', " ");
        if [
            "insufficient quota",
            "exceeded your current quota",
            "insufficient balance",
            "insufficient credits",
            "credit balance is too low",
            "billing hard limit",
            "余额不足",
            "额度不足",
        ]
        .iter()
        .any(|marker| text.contains(marker))
        {
            return Err(FingerprintError::Quota);
        }
        if text.contains("invalid api key") {
            return Err(FingerprintError::Auth);
        }
        if text.contains("model not found")
            || text.contains("模型不存在")
            || text.contains("no available channel")
            || text.contains("无可用渠道")
            || text.contains("does not have access to model")
        {
            return Err(FingerprintError::ModelUnavailable);
        }
        if text.contains("returned non-sse response") {
            return Err(FingerprintError::Endpoint);
        }
        if is_context_overflow_error(message) {
            return Err(FingerprintError::Provider);
        }
    }
    if !failure.retryable {
        match failure.status {
            Some(404 | 405) => return Err(FingerprintError::Endpoint),
            Some(400 | 422) => return Err(FingerprintError::BadRequest),
            _ => {}
        }
        return Err(FingerprintError::Provider);
    }
    let default = RETRY_DELAYS_MS
        .get(retries)
        .ok_or(if failure.status == Some(429) {
            FingerprintError::RateLimited
        } else {
            FingerprintError::RetryExhausted
        })?;
    Ok(Duration::from_millis(
        failure.retry_after_ms.unwrap_or(*default),
    ))
}

fn validate_sample(
    mut text: String,
    truncated: bool,
    expected_count: u64,
) -> Result<Output, FingerprintError> {
    if truncated {
        // 末尾数字可能只生成了一部分，不让它参与比对。
        text.truncate(text.trim_end_matches(|c: char| c.is_ascii_digit()).len());
    }
    // 对齐 lmfpd 0.4 的 minimum_numbers。比对前就找出需要补采的那一份。
    let minimum = 80.max((expected_count as f64 * 0.55).ceil() as usize);
    if parse_numbers(&text).len() < minimum {
        return Err(if truncated {
            FingerprintError::OutputLimit
        } else {
            FingerprintError::Sample
        });
    }
    Ok(Output {
        text,
        expected_count,
    })
}

async fn collect_samples(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<&str>,
    on_progress: &Channel<FingerprintProgress>,
    deadline: Instant,
) -> Result<Vec<Output>, FingerprintError> {
    let challenges = generate_challenges(SAMPLES).map_err(|_| FingerprintError::Analysis)?;
    let cancel = CancellationToken::new();
    let _guard = cancel.clone().drop_guard();
    let cancel = &cancel;
    let progress = Mutex::new(FingerprintProgress::default());
    let _ = on_progress.send(FingerprintProgress::default());
    let report = &|index: usize, retry: Option<SampleRetry>| {
        let mut state = progress.lock().unwrap();
        state.retries[index] = retry;
        if retry.is_none() {
            state.completed += 1;
        }
        let _ = on_progress.send(*state);
    };
    // 首轮并发。遇到 429 的样本在退避后独占本轮请求槽，避免在同一并发限制下反复碰撞。
    let slots = &tokio::sync::Semaphore::new(SAMPLES);
    futures::future::try_join_all(challenges.into_iter().enumerate().map(
        |(index, challenge)| async move {
            let mut attempt = 0;
            let mut permits = 1;
            loop {
                let slot = slots.acquire_many(permits).await.unwrap();
                let reply = complete_text_attempt(
                    provider,
                    model,
                    api_key.map(str::to_owned),
                    // 部分 Responses 网关要求非空 instructions。不要引入会话指令或修改挑战文本。
                    if model.api == ApiProtocol::OpenaiResponses {
                        "Follow the user's instructions exactly."
                    } else {
                        ""
                    },
                    challenge.prompt.clone(),
                    model.max_tokens.min(4096),
                    cancel.clone(),
                )
                .await;
                drop(slot);
                let delay = match reply {
                    Ok(reply) => {
                        match validate_sample(reply.text, reply.truncated, challenge.expected_count)
                        {
                            Ok(sample) => {
                                report(index, None);
                                return Ok(sample);
                            }
                            Err(reason) => {
                                Duration::from_millis(*RETRY_DELAYS_MS.get(attempt).ok_or(reason)?)
                            }
                        }
                    }
                    Err(failure) => {
                        if failure.status == Some(429) {
                            permits = SAMPLES as u32;
                        }
                        retry_delay(&failure, attempt)?
                    }
                };
                if delay >= deadline.saturating_duration_since(Instant::now()) {
                    return Err(FingerprintError::Timeout);
                }
                attempt += 1;
                if !delay.is_zero() {
                    report(
                        index,
                        Some(SampleRetry {
                            attempt,
                            wait_seconds: delay.as_millis().div_ceil(1000) as u64,
                        }),
                    );
                    tokio::time::sleep(delay).await;
                }
                report(
                    index,
                    Some(SampleRetry {
                        attempt,
                        wait_seconds: 0,
                    }),
                );
            }
        },
    ))
    .await
}

// 前端只传当前看到的绑定用于校验，不能通过 IPC 任意改用另一把密钥。
fn fingerprint_target(
    config: &ModelsConfig,
    auth: &AuthStore,
    provider: &str,
    model_id: &str,
    expected_key_id: Option<&str>,
    expected_api: Option<ApiProtocol>,
) -> Result<(ResolvedModel, Option<String>), FingerprintError> {
    let model = build_resolved_providers(config)
        .into_iter()
        .find(|p| p.id == provider)
        .and_then(|p| p.models.into_iter().find(|m| m.id == model_id))
        .ok_or(FingerprintError::Config)?;
    let id = config.model_key_id(&model).unwrap_or("default");
    if expected_key_id.is_some_and(|expected| expected != id)
        || expected_api.is_some_and(|expected| expected != model.api)
    {
        return Err(FingerprintError::RouteChanged);
    }
    let key = auth.resolve_model_key(&model, config);
    if key.is_none()
        && model.auth_header != Some(false)
        && (id != "default" || config.providers[provider].api_keys.len() > 1)
    {
        let local = reqwest::Url::parse(&model.base_url)
            .ok()
            .is_some_and(|url| matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]")));
        if !local || id != "default" {
            return Err(FingerprintError::MissingKey);
        }
    }
    Ok((model, key))
}

#[tauri::command]
pub async fn test_model_fingerprint(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    provider: String,
    model_id: String,
    expected_key_id: Option<String>,
    expected_api: Option<ApiProtocol>,
    on_progress: Channel<FingerprintProgress>,
) -> Result<ModelFingerprint, FingerprintError> {
    static TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _lock = TEST_LOCK.try_lock().map_err(|_| FingerprintError::Busy)?;
    let paths = PiPaths::resolve();
    let config = load_models_config(&paths.models_path()).map_err(|_| FingerprintError::Config)?;
    let auth = AuthStore::load(&paths.auth_path()).map_err(|_| FingerprintError::Config)?;
    let (model, api_key) = fingerprint_target(
        &config,
        &auth,
        &provider,
        &model_id,
        expected_key_id.as_deref(),
        expected_api,
    )?;
    let client = state.providers.get(model.api);

    let deadline = Instant::now() + TEST_TIMEOUT;
    let result = tokio::time::timeout_at(deadline, async {
        let detector = super::fingerprint_reference::for_test()
            .await
            .ok_or(FingerprintError::Reference)?;
        let version = detector.built_at().to_owned();
        let outputs = collect_samples(
            client.as_ref(),
            &model,
            api_key.as_deref(),
            &on_progress,
            deadline,
        )
        .await?;
        let analysis = tokio::task::spawn_blocking(move || detector.analyze(&outputs, false))
            .await
            .map_err(|_| FingerprintError::Analysis)?
            .map_err(|_| FingerprintError::Analysis)?;
        match analysis.decision {
            Decision::Scored if !analysis.results.is_empty() => {
                Ok(fingerprints::summarize(&model, &analysis.results, version))
            }
            Decision::Scored => Err(FingerprintError::Analysis),
            Decision::NotModel => Err(FingerprintError::NotModel),
            Decision::Partial | Decision::Unscorable => Err(FingerprintError::Sample),
        }
    })
    .await
    .map_err(|_| FingerprintError::Timeout)??;
    fingerprints::save(&paths, &model, api_key.as_deref(), &result)
        .map_err(|_| FingerprintError::Save)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::settings::ThinkingLevel;
    use crate::llm::{AgentMessage, LlmRequest, LlmStreamEvent, StopReason, UserContentPart};

    #[derive(Default)]
    struct SampleProvider {
        prompts: Mutex<Vec<String>>,
        replies: Vec<(String, LlmStreamEvent)>,
    }

    #[async_trait::async_trait]
    impl LlmProvider for SampleProvider {
        async fn stream(
            &self,
            request: LlmRequest,
            tx: tokio::sync::mpsc::UnboundedSender<LlmStreamEvent>,
            _cancel: CancellationToken,
        ) -> crate::error::AppResult<()> {
            assert_eq!(request.model.id, "target");
            assert!(request.session_id.is_none() && request.tools.is_empty());
            assert!(request.system_prompt.is_empty());
            assert_eq!(request.thinking_level, ThinkingLevel::Off);
            let [AgentMessage::User { content, .. }] = request.messages.as_slice() else {
                panic!("样本必须只有一条用户消息");
            };
            let [UserContentPart::Text { text }] = content.as_slice() else {
                panic!("样本必须是纯文本");
            };
            let mut prompts = self.prompts.lock().unwrap();
            prompts.push(text.clone());
            // 前两份正常，第三份按脚本回复；脚本耗尽后恢复。
            let (delta, end) = prompts
                .len()
                .checked_sub(SAMPLES)
                .and_then(|i| self.replies.get(i))
                .cloned()
                .unwrap_or_else(|| (sample_text(), done(StopReason::Stop)));
            tx.send(LlmStreamEvent::TextDelta {
                content_index: 0,
                delta,
            })
            .unwrap();
            tx.send(end).unwrap();
            Ok(())
        }
    }

    fn sample_text() -> String {
        "45, 81, 7, 322, ".repeat(83)
    }

    fn done(stop_reason: StopReason) -> LlmStreamEvent {
        LlmStreamEvent::Done { stop_reason }
    }

    fn target() -> ResolvedModel {
        let config = serde_json::from_value(serde_json::json!({"providers": {
            "test": {"models": [{"id":"target"}]}
        }}))
        .unwrap();
        build_resolved_providers(&config).remove(0).models.remove(0)
    }

    #[tokio::test]
    async fn fingerprint_uses_bound_key_and_protocol_for_every_http_sample() {
        use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
        use tokio::net::TcpListener;
        let auth: AuthStore = serde_json::from_value(serde_json::json!({
            "gw": {"type":"api_key", "key":"primary"},
            "gw::key:second": {"type":"api_key", "key":"secondary"}
        }))
        .unwrap();
        for api in [ApiProtocol::OpenaiResponses, ApiProtocol::AnthropicMessages] {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}/v1/", listener.local_addr().unwrap());
            let mut config: ModelsConfig =
                serde_json::from_value(serde_json::json!({"providers": {"gw": {
                    "baseUrl":url, "api":"openai-responses",
                    "apiKeys":[{"id":"default"}, {"id":"second"}],
                    "models":[{"id":"first"}, {"id":"target", "apiKeyId":"second"}]
                }}}))
                .unwrap();
            if api == ApiProtocol::AnthropicMessages {
                config.providers.get_mut("gw").unwrap().api_keys[1].api = Some(api);
            }
            let resolve =
                |store, id| fingerprint_target(&config, store, "gw", "target", Some(id), Some(api));
            assert_eq!(
                resolve(&auth, "default").unwrap_err(),
                FingerprintError::RouteChanged
            );
            let mut missing = auth.clone();
            missing.entries.remove("gw::key:second");
            assert_eq!(
                resolve(&missing, "second").unwrap_err(),
                FingerprintError::MissingKey
            );
            let (model, key) = resolve(&auth, "second").unwrap();
            let server = tokio::spawn(async move {
                for _ in 0..SAMPLES {
                    let (mut socket, _) = listener.accept().await.unwrap();
                    let mut reader = BufReader::new(&mut socket);
                    let mut headers = String::new();
                    while !headers.ends_with("\r\n\r\n") {
                        assert_ne!(reader.read_line(&mut headers).await.unwrap(), 0);
                    }
                    let headers = headers.to_ascii_lowercase();
                    let len = headers
                        .lines()
                        .find_map(|line| line.strip_prefix("content-length: "))
                        .unwrap();
                    let mut body = vec![0; len.parse().unwrap()];
                    reader.read_exact(&mut body).await.unwrap();
                    let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
                    assert_eq!(body["model"], "target");
                    assert!(!headers.contains("primary"));
                    let data = if api == ApiProtocol::OpenaiResponses {
                        assert!(headers.starts_with("post /v1/responses "));
                        assert!(headers.contains("authorization: bearer secondary\r\n"));
                        assert!(!body["instructions"].as_str().unwrap().trim().is_empty());
                        format!("data: {{\"type\":\"response.output_text.delta\",\"delta\":\"{}\"}}\n\ndata: {{\"type\":\"response.completed\"}}\n\n", sample_text())
                    } else {
                        assert!(headers.starts_with("post /v1/messages "));
                        assert!(headers.contains("x-api-key: secondary\r\n"));
                        format!("event: content_block_delta\ndata: {{\"delta\":{{\"type\":\"text_delta\",\"text\":\"{}\"}}}}\n\nevent: message_stop\ndata: {{}}\n\n", sample_text())
                    };
                    let reply = format!("HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{data}", data.len());
                    socket.write_all(reply.as_bytes()).await.unwrap();
                }
            });
            let client = crate::llm::registry::ProviderRegistry::new().get(model.api);
            let deadline = Instant::now() + Duration::from_secs(10);
            let result = tokio::time::timeout_at(
                deadline,
                collect_samples(
                    client.as_ref(),
                    &model,
                    key.as_deref(),
                    &Channel::new(|_| Ok(())),
                    deadline,
                ),
            )
            .await
            .unwrap();
            tokio::time::timeout_at(deadline, server)
                .await
                .unwrap()
                .unwrap();
            assert_eq!(result.unwrap().len(), SAMPLES);
        }
    }

    #[tokio::test]
    async fn retries_only_the_interrupted_sample() {
        let provider = SampleProvider {
            replies: vec![(
                "partial".into(),
                LlmStreamEvent::Error {
                    message: "stream ended unexpectedly".into(),
                    retryable: true,
                    retry_after_ms: Some(1),
                },
            )],
            ..Default::default()
        };
        let samples = collect_samples(
            &provider,
            &target(),
            None,
            &Channel::new(|_| Ok(())),
            Instant::now() + Duration::from_secs(1),
        )
        .await
        .unwrap();
        let prompts = provider.prompts.lock().unwrap();
        assert_eq!(prompts.len(), 4);
        assert_eq!(prompts[2], prompts[3]);
        assert_eq!(samples.len(), SAMPLES);
        assert!(samples.iter().all(|s| s.text == sample_text()));
    }

    #[tokio::test]
    async fn short_and_empty_replies_retry_only_the_missing_sample() {
        let provider = SampleProvider {
            replies: vec![
                ("1, 2, 3".into(), done(StopReason::Stop)),
                (String::new(), done(StopReason::Stop)),
            ],
            ..Default::default()
        };
        let samples = collect_samples(
            &provider,
            &target(),
            None,
            &Channel::new(|_| Ok(())),
            Instant::now() + TEST_TIMEOUT,
        )
        .await
        .unwrap();
        let prompts = provider.prompts.lock().unwrap();
        assert_eq!(prompts.len(), 5);
        assert!(prompts[2..].iter().all(|p| p == &prompts[2]));
        assert!(samples.iter().all(|s| s.text == sample_text()));
    }

    #[tokio::test]
    async fn usable_numbers_survive_the_output_token_limit() {
        let provider = SampleProvider {
            replies: vec![(sample_text(), done(StopReason::Length))],
            ..Default::default()
        };
        let samples = collect_samples(
            &provider,
            &target(),
            None,
            &Channel::new(|_| Ok(())),
            Instant::now() + TEST_TIMEOUT,
        )
        .await
        .unwrap();
        assert_eq!(provider.prompts.lock().unwrap().len(), SAMPLES);
        assert_eq!(samples[2].text, sample_text());
    }

    #[test]
    fn validates_only_complete_numbers_in_one_sequence() {
        // 301 × 55% 向上取整为 166。末尾截断的数字和说明文字后的数字不应凑足门槛。
        let short = "123, ".repeat(165);
        assert!(validate_sample(format!("{short}2"), false, 301).is_ok());
        assert_eq!(
            validate_sample(format!("{short}2"), true, 301).unwrap_err(),
            FingerprintError::OutputLimit
        );
        assert_eq!(
            validate_sample(format!("{short}999, total 165"), false, 301).unwrap_err(),
            FingerprintError::Sample
        );
        assert_eq!(
            validate_sample(String::new(), false, 301).unwrap_err(),
            FingerprintError::Sample
        );
    }

    #[tokio::test]
    async fn rate_limited_samples_wait_for_the_inflight_request() {
        #[derive(Default)]
        struct SerialProvider {
            active: tokio::sync::Mutex<()>,
            limited: std::sync::atomic::AtomicUsize,
        }
        use std::sync::atomic::Ordering;

        #[async_trait::async_trait]
        impl LlmProvider for SerialProvider {
            async fn stream(
                &self,
                _request: LlmRequest,
                tx: tokio::sync::mpsc::UnboundedSender<LlmStreamEvent>,
                _cancel: CancellationToken,
            ) -> crate::error::AppResult<()> {
                let Ok(_guard) = self.active.try_lock() else {
                    self.limited.fetch_add(1, Ordering::Relaxed);
                    tx.send(LlmStreamEvent::HttpError {
                        status: 429,
                        message: "rate limited".into(),
                        retryable: true,
                        retry_after_ms: Some(1),
                    })
                    .unwrap();
                    return Ok(());
                };
                tokio::time::sleep(Duration::from_millis(25)).await;
                tx.send(LlmStreamEvent::TextDelta {
                    content_index: 0,
                    delta: sample_text(),
                })
                .unwrap();
                tx.send(done(StopReason::Stop)).unwrap();
                Ok(())
            }
        }

        let provider = SerialProvider::default();
        let samples = collect_samples(
            &provider,
            &target(),
            None,
            &Channel::new(|_| Ok(())),
            Instant::now() + TEST_TIMEOUT,
        )
        .await
        .unwrap();
        assert_eq!(provider.limited.load(Ordering::Relaxed), 2);
        assert_eq!(samples.len(), SAMPLES);
    }

    #[tokio::test]
    async fn respects_rate_limits_retry_cap_and_permanent_errors() {
        let http = |status, message: &str, delay| LlmStreamEvent::HttpError {
            message: message.into(),
            retryable: crate::llm::is_retryable_status(status),
            retry_after_ms: Some(delay),
            status,
        };
        for (failures, expected, calls) in [
            (
                vec![http(429, "rate limited", 1); 3],
                FingerprintError::RateLimited,
                5,
            ),
            (
                vec![http(503, "unavailable", 1); 3],
                FingerprintError::RetryExhausted,
                5,
            ),
            (
                vec![http(503, "unavailable", u64::MAX)],
                FingerprintError::Timeout,
                3,
            ),
            (
                vec![http(429, "insufficient_quota", 0)],
                FingerprintError::Quota,
                3,
            ),
            (
                vec![http(401, "unauthorized", 0)],
                FingerprintError::Auth,
                3,
            ),
            (
                vec![http(400, "bad request", 0)],
                FingerprintError::BadRequest,
                3,
            ),
            (
                vec![http(404, "not found", 0)],
                FingerprintError::Endpoint,
                3,
            ),
            (
                vec![http(404, "model_not_found", 0)],
                FingerprintError::ModelUnavailable,
                3,
            ),
        ] {
            let provider = SampleProvider {
                replies: failures.into_iter().map(|e| (String::new(), e)).collect(),
                ..Default::default()
            };
            let result = collect_samples(
                &provider,
                &target(),
                None,
                &Channel::new(|_| Ok(())),
                Instant::now() + TEST_TIMEOUT,
            )
            .await;
            assert_eq!(result.unwrap_err(), expected);
            assert_eq!(provider.prompts.lock().unwrap().len(), calls);
        }
    }

    #[tokio::test]
    async fn collects_only_three_standalone_challenges() {
        let model = target();
        let channel = Channel::new(|_| Ok(()));
        let provider = SampleProvider::default();
        let samples = collect_samples(
            &provider,
            &model,
            None,
            &channel,
            Instant::now() + TEST_TIMEOUT,
        )
        .await
        .unwrap();
        assert_eq!(provider.prompts.lock().unwrap().len(), SAMPLES);
        assert_eq!(samples.len(), 3);
        assert!(samples
            .iter()
            .all(|s| s.text == sample_text() && (292..=332).contains(&s.expected_count)));
    }
}
