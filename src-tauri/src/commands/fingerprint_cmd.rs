use std::sync::{Arc, Mutex};
use std::time::Duration;

use lmfpd::{generate_challenges, Decision, Output};
use serde::Serialize;
use tauri::ipc::Channel;
use tokio::time::Instant;
use tokio_util::sync::CancellationToken;

use crate::agent::state::AppRuntimeState;
use crate::config::auth::AuthStore;
use crate::config::fingerprints::{self, ModelFingerprint};
use crate::config::models::{build_resolved_providers, load_models_config, ResolvedModel};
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
    RetryExhausted,
    Sample,
    Timeout,
    Save,
}

fn retry_delay(failure: &TextRequestError, retries: usize) -> Result<Duration, FingerprintError> {
    if !failure.retryable {
        return Err(FingerprintError::Provider);
    }
    // 部分网关也用 429 返回余额不足，不能当作临时限流重复计费。
    if let AppError::Llm(message) = &failure.error {
        let text = message.to_ascii_lowercase().replace('_', " ");
        if is_context_overflow_error(message)
            || [
                "insufficient quota",
                "exceeded your current quota",
                "insufficient balance",
                "insufficient credits",
                "credit balance is too low",
                "billing hard limit",
                "invalid api key",
                "model not found",
                "余额不足",
                "额度不足",
                "模型不存在",
            ]
            .iter()
            .any(|marker| text.contains(marker))
        {
            return Err(FingerprintError::Provider);
        }
    }
    let default = RETRY_DELAYS_MS
        .get(retries)
        .ok_or(FingerprintError::RetryExhausted)?;
    Ok(Duration::from_millis(
        failure.retry_after_ms.unwrap_or(*default),
    ))
}

async fn collect_samples(
    provider: &dyn LlmProvider,
    model: &ResolvedModel,
    api_key: Option<&str>,
    on_progress: &Channel<FingerprintProgress>,
    deadline: Instant,
) -> Result<Vec<Output>, FingerprintError> {
    let challenges = generate_challenges(SAMPLES).map_err(|_| FingerprintError::Sample)?;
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
    // 每个题目独立重发，不拼接中断的文本，也不重发其他已完成的题目。
    futures::future::try_join_all(challenges.into_iter().enumerate().map(
        |(index, challenge)| async move {
            let mut attempt = 0;
            loop {
                let failure = match complete_text_attempt(
                    provider,
                    model,
                    api_key.map(str::to_owned),
                    "",
                    challenge.prompt.clone(),
                    model.max_tokens.min(4096),
                    false,
                    cancel.clone(),
                )
                .await
                {
                    Ok((text, _)) => {
                        report(index, None);
                        return Ok(Output {
                            text,
                            expected_count: challenge.expected_count,
                        });
                    }
                    Err(failure) => failure,
                };
                let delay = retry_delay(&failure, attempt)?;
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

#[tauri::command]
pub async fn test_model_fingerprint(
    state: tauri::State<'_, Arc<AppRuntimeState>>,
    provider: String,
    model_id: String,
    on_progress: Channel<FingerprintProgress>,
) -> Result<ModelFingerprint, FingerprintError> {
    static TEST_LOCK: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _lock = TEST_LOCK.try_lock().map_err(|_| FingerprintError::Busy)?;
    let paths = PiPaths::resolve();
    let config = load_models_config(&paths.models_path()).map_err(|_| FingerprintError::Config)?;
    let model = build_resolved_providers(&config)
        .into_iter()
        .find(|p| p.id == provider)
        .and_then(|p| p.models.into_iter().find(|m| m.id == model_id))
        .ok_or(FingerprintError::Config)?;
    let auth = AuthStore::load(&paths.auth_path()).map_err(|_| FingerprintError::Config)?;
    let api_key = auth.resolve_api_key(&provider, &config).map(|(key, _)| key);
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
            .map_err(|_| FingerprintError::Sample)?
            .map_err(|_| FingerprintError::Sample)?;
        if analysis.decision != Decision::Scored {
            return Err(FingerprintError::Sample);
        }
        Ok(fingerprints::summarize(&model, &analysis.results, version))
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
        failures: Vec<LlmStreamEvent>,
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
            // 前两份正常，第三份按脚本中断，随后恢复。
            if let Some(error) = prompts
                .len()
                .checked_sub(SAMPLES)
                .and_then(|i| self.failures.get(i))
            {
                tx.send(LlmStreamEvent::TextDelta {
                    content_index: 0,
                    delta: "partial".into(),
                })
                .unwrap();
                tx.send(error.clone()).unwrap();
                return Ok(());
            }
            tx.send(LlmStreamEvent::TextDelta {
                content_index: 0,
                delta: "sample".into(),
            })
            .unwrap();
            tx.send(LlmStreamEvent::Done {
                stop_reason: StopReason::Stop,
            })
            .unwrap();
            Ok(())
        }
    }

    fn target() -> ResolvedModel {
        let config = serde_json::from_value(serde_json::json!({"providers": {
            "test": {"models": [{"id":"target"}]}
        }}))
        .unwrap();
        build_resolved_providers(&config).remove(0).models.remove(0)
    }

    #[tokio::test]
    async fn retries_only_the_interrupted_sample() {
        let provider = SampleProvider {
            failures: vec![LlmStreamEvent::Error {
                message: "stream ended unexpectedly".into(),
                retryable: true,
                retry_after_ms: Some(1),
            }],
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
        assert!(samples.iter().all(|s| s.text == "sample"));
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
                FingerprintError::Provider,
                3,
            ),
            (
                vec![http(401, "unauthorized", 0)],
                FingerprintError::Provider,
                3,
            ),
        ] {
            let provider = SampleProvider {
                failures,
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
            .all(|s| s.text == "sample" && (292..=332).contains(&s.expected_count)));
    }
}
