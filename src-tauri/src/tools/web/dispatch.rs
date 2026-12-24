//! 配置源按顺序尝试，免密钥源限并发。所有批次共用一次调用的时间预算。
use super::*;
use futures::{stream::FuturesUnordered, StreamExt};
use std::hash::{DefaultHasher, Hash, Hasher};
use tokio::time::{timeout_at, Instant as Deadline};
use WebSearchEngine as E;

#[derive(Clone, Debug)]
pub(super) struct SearchOutcome {
    pub used_engine: E,
    pub engines: Vec<E>,
    pub fallback_from: Option<E>,
    pub hits: Vec<rank::Hit>,
    pub cached: bool,
    pub attempted: Vec<E>,
}

// 不在缓存键或诊断信息里保存 API 密钥和代理凭据。
fn scope(cfg: &WebSearchRuntimeConfig) -> u64 {
    let mut h = DefaultHasher::new();
    cfg.searxng_url.hash(&mut h);
    cfg.proxy_url.hash(&mut h);
    cfg.disabled_engines.hash(&mut h);
    cfg.priority_engines.hash(&mut h);
    for &engine in E::CONFIGURED {
        cfg.key_for(engine).hash(&mut h);
    }
    h.finish()
}

#[derive(Default)]
struct State {
    cache: Vec<(u64, Instant, SearchOutcome)>,
    failures: HashMap<(u64, E), (Instant, u8)>,
}

fn state() -> std::sync::MutexGuard<'static, State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

impl State {
    fn record(&mut self, scope: u64, engine: E, failed: bool) {
        self.failures
            .retain(|_, (at, _)| at.elapsed() < Duration::from_secs(60));
        if !failed {
            self.failures.remove(&(scope, engine));
            return;
        }
        if self.failures.len() >= 128 {
            self.failures.clear();
        }
        let entry = self
            .failures
            .entry((scope, engine))
            .or_insert((Instant::now(), 0));
        *entry = (Instant::now(), entry.1.saturating_add(1));
    }

    fn cooling(&self, scope: u64, engine: E) -> bool {
        self.failures
            .get(&(scope, engine))
            .is_some_and(|(at, n)| *n >= 2 && at.elapsed() < Duration::from_secs(30))
    }
}

fn prioritize(engines: Vec<E>, priority: &[E]) -> Vec<E> {
    let mut remaining = engines;
    let mut ordered = Vec::with_capacity(remaining.len());
    for &wanted in priority {
        if let Some(position) = remaining.iter().position(|&engine| engine == wanted) {
            ordered.push(remaining.remove(position));
        }
    }
    ordered.extend(remaining);
    ordered
}

fn batches(params: &SearchParams, cfg: &WebSearchRuntimeConfig, probe: bool) -> Vec<Vec<E>> {
    let preferred = params.engine_override.unwrap_or(cfg.engine);
    if matches!(preferred, E::Juejin | E::Csdn) && !cfg.disabled_engines.contains(&preferred) {
        let mut plan = vec![vec![preferred]];
        if cfg.fallback_enabled && !cfg.disabled_engines.contains(&E::Mwmbl) {
            plan.push(vec![E::Mwmbl]);
        }
        return plan;
    }
    let mut plan = Vec::new();
    if preferred != E::Auto && !cfg.disabled_engines.contains(&preferred) {
        plan.push(vec![preferred]);
        if !cfg.fallback_enabled {
            return plan;
        }
    }
    let configured = prioritize(E::CONFIGURED.to_vec(), &cfg.priority_engines);
    for e in configured {
        if e != preferred && cfg.is_configured(e) && !cfg.disabled_engines.contains(&e) {
            plan.push(vec![e]);
            if !cfg.fallback_enabled {
                return plan;
            }
        }
    }
    let mut free = developer::routes(params);
    free.retain(|e| {
        rank::allows(
            match e {
                E::Github | E::GithubIssues => "github.com",
                E::Stackoverflow => "stackoverflow.com",
                E::Npm => "www.npmjs.com",
                E::Crates => "crates.io",
                E::Pypi => "pypi.org",
                _ => return false,
            },
            params,
        )
    });
    if params.query.chars().any(rank::is_han) {
        if !free.contains(&E::Github) && developer::is_technical(&params.query) {
            for (engine, host) in [(E::Juejin, "juejin.cn"), (E::Csdn, "blog.csdn.net")] {
                if rank::allows(host, params) {
                    free.push(engine);
                }
            }
        }
    }
    free.push(E::Mwmbl);
    free.retain(|engine| !cfg.disabled_engines.contains(engine));
    free = prioritize(free, &cfg.priority_engines);
    let mut seen = HashSet::from([preferred]);
    free.retain(|e| seen.insert(*e));
    if !probe && cfg.fallback_enabled {
        let scope = scope(cfg);
        let state = state();
        free.sort_by_key(|&e| state.cooling(scope, e));
        plan.retain(|batch| batch[0] == preferred || !state.cooling(scope, batch[0]));
    }
    plan.extend(
        free.chunks(3)
            .take(if cfg.fallback_enabled { 2 } else { 1 })
            .map(<[E]>::to_vec),
    );
    plan
}

fn restrict_site(params: &SearchParams, engine: E) -> Result<SearchParams, String> {
    let Some(site) = community::site(engine) else {
        return Ok(params.clone());
    };
    let mut scoped = params.clone();
    if rank::allows(site, params) {
        scoped.include_domains = vec![site.into()];
    } else {
        scoped
            .include_domains
            .retain(|d| d.ends_with(&format!(".{site}")) && rank::allows(d, params));
        if scoped.include_domains.is_empty() {
            return Err(format!("Domain filters exclude {site}."));
        }
    }
    Ok(scoped)
}

pub(super) async fn execute_search_chain(
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
    cancel: CancellationToken,
    probe: bool,
) -> Result<SearchOutcome, String> {
    if cancel.is_cancelled() {
        return Err("Cancelled.".into());
    }
    let scope = scope(cfg);
    let params = &restrict_site(params, params.engine_override.unwrap_or(cfg.engine))?;
    let preferred = params.engine_override.unwrap_or(cfg.engine);
    if preferred != E::Auto && cfg.disabled_engines.contains(&preferred) {
        return Err(format!(
            "{}: disabled in Web Search settings",
            preferred.as_str()
        ));
    }
    let mut key = DefaultHasher::new();
    (
        scope,
        cfg.engine,
        cfg.fallback_enabled,
        cfg.timeout_secs,
        params,
    )
        .hash(&mut key);
    let key = key.finish();
    if !probe {
        let mut state = state();
        state
            .cache
            .retain(|(_, at, _)| at.elapsed() < Duration::from_secs(120));
        if let Some((_, _, result)) = state.cache.iter().find(|(id, _, _)| *id == key) {
            let mut result = result.clone();
            result.cached = true;
            return Ok(result);
        }
    }
    let budget = Duration::from_secs(cfg.timeout_secs.clamp(3, 60));
    let end = Deadline::now() + budget;
    let mut result = dispatch(
        params,
        cfg,
        batches(params, cfg, probe),
        &cancel,
        end,
        |engine, p| async move { run_single_engine(engine, &p, cfg).await },
        !probe,
    )
    .await?;
    if params.deep && !probe {
        tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err("Cancelled.".into()),
            _ = timeout_at(end, super::deep::enrich(&mut result.hits,params,cfg,&cancel)) => (),
        }
    }
    result.hits.truncate(params.max_results);
    if let Some(top) = result.hits.first() {
        result.used_engine = top.sources[0];
    }
    for hit in &result.hits {
        for &source in &hit.sources {
            if !result.engines.contains(&source) {
                result.engines.push(source);
            }
        }
    }
    let preferred = params.engine_override.unwrap_or(cfg.engine);
    if preferred != E::Auto && result.used_engine != preferred {
        result.fallback_from = Some(preferred);
    }
    if !probe && !rank::weak(&result.hits) {
        let mut state = state();
        if state.cache.len() >= 32 {
            state.cache.remove(0);
        }
        state.cache.push((key, Instant::now(), result.clone()));
    }
    Ok(result)
}

async fn dispatch<F, Fut>(
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
    plan: Vec<Vec<E>>,
    cancel: &CancellationToken,
    end: Deadline,
    run: F,
    record_health: bool,
) -> Result<SearchOutcome, String>
where
    F: Fn(E, SearchParams) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<SearchResultItem>, String>>,
{
    let scope = scope(cfg);
    let mut errors = Vec::new();
    let mut responses = Vec::new();
    let mut attempted = Vec::new();
    let mut hits = Vec::new();
    let rounds = plan.len();
    for (round, engines) in plan.into_iter().enumerate() {
        if cancel.is_cancelled() {
            return Err("Cancelled.".into());
        }
        let now = Deadline::now();
        if now >= end {
            break;
        }
        // 为下一轮预留时间，保留已经成功的结果。只在免密钥的补搜阶段精简长查询。
        let deadline = if round + 1 == rounds {
            end
        } else {
            now + (end - now) * 2 / 3
        };
        let mut p = params.clone();
        // 付费 API 沿用用户指定的条数，避免因扩大候选集增加费用。
        if !E::CONFIGURED.contains(&engines[0]) {
            p.max_results = if p.deep {
                MAX_RESULTS_CAP
            } else {
                p.max_results.max(6)
            };
        }
        if round > 0 && engines.len() > 1 && !responses.is_empty() && rank::weak(&hits) {
            let words = rank::keywords(&p.query);
            if words.len() > 4 && p.query.is_ascii() && !p.query.contains([':', '"', '+', '-']) {
                p.query = words.into_iter().take(6).collect::<Vec<_>>().join(" ");
            }
        }
        let mut pending = FuturesUnordered::new();
        for engine in engines {
            if !cfg.is_configured(engine) {
                errors.push(format!(
                    "{}: missing API key or instance URL in Web Search settings",
                    engine.as_str()
                ));
                continue;
            }
            if cfg.disabled_engines.contains(&engine) {
                errors.push(format!(
                    "{}: disabled in Web Search settings",
                    engine.as_str()
                ));
                continue;
            }
            let order = attempted.len();
            attempted.push(engine);
            let task = run(engine, p.clone());
            pending.push(async move {
                let started = tokio::time::Instant::now();
                let result = timeout_at(deadline, task).await;
                (order, engine, result, started.elapsed())
            });
        }
        let mut completed = Vec::new();
        let mut early_stop = None;
        while let Some((order, engine, res, elapsed)) = tokio::select! {
            biased;
            _ = cancel.cancelled() => return Err("Cancelled.".into()),
            _ = tokio::time::sleep_until(early_stop.unwrap_or(deadline)), if early_stop.is_some() => None,
            v = pending.next() => v,
        } {
            let res = match res {
                Ok(Ok(items)) => Ok(items),
                Ok(Err(error)) => Err(error),
                Err(_) => Err("timed out".to_string()),
            };
            if record_health {
                super::health::record_engine(
                    engine.as_str(),
                    res.is_ok(),
                    elapsed.as_millis().min(u64::MAX as u128) as u64,
                    res.as_ref().err().map(String::as_str),
                );
                state().record(scope, engine, res.is_err());
            }
            match res {
                Ok(items) => {
                    let batch = (engine, items);
                    if !params.deep && !pending.is_empty() && early_stop.is_none() {
                        let first = rank::fuse(params, std::slice::from_ref(&batch));
                        if first.len() >= params.max_results.min(3) && !rank::weak(&first) {
                            early_stop = Some(Deadline::now() + Duration::from_millis(550));
                        }
                    }
                    completed.push((order, batch.0, batch.1));
                }
                Err(err) => errors.push(format!("{}: {err}", engine.as_str())),
            }
        }
        completed.sort_by_key(|(order, _, _)| *order);
        responses.extend(
            completed
                .into_iter()
                .map(|(_, engine, items)| (engine, items)),
        );
        hits = rank::fuse(params, &responses);
        let minimum = if params.deep {
            params.max_results.min(4)
        } else {
            1
        };
        if !rank::weak(&hits) && hits.len() >= minimum {
            break;
        }
    }
    let Some(&(used_engine, _)) = responses.first() else {
        return Err(format!(
            "Web search failed across all attempted engines:\n- {}",
            errors.join("\n- ")
        ));
    };
    Ok(SearchOutcome {
        used_engine,
        engines: vec![],
        fallback_from: None,
        hits,
        cached: false,
        attempted,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn params(query: &str) -> SearchParams {
        SearchParams {
            query: query.into(),
            max_results: 6,
            recency: None,
            deep: false,
            engine_override: None,
            include_domains: Vec::new(),
            exclude_domains: Vec::new(),
        }
    }
    fn item(title: &str, url: &str) -> SearchResultItem {
        SearchResultItem {
            title: title.into(),
            url: url.into(),
            snippet: String::new(),
            published_at: None,
            source_engine: None,
        }
    }

    #[test]
    fn plan_keeps_configured_priority_and_strict_engine() {
        let mut cfg = WebSearchRuntimeConfig::default();
        cfg.keys.insert("bocha".into(), "test".into());
        let mut p = params("中文搜索");
        let plan = batches(&p, &cfg, true);
        assert_eq!(plan[0], vec![E::Bocha]);
        assert!(plan[1].contains(&E::Mwmbl));
        assert!(plan.iter().all(|b| b.len() <= 3));
        cfg.fallback_enabled = false;
        assert_eq!(batches(&p, &cfg, true), vec![vec![E::Bocha]]);
        p.engine_override = Some(E::Tavily);
        assert_eq!(batches(&p, &cfg, true), vec![vec![E::Tavily]]);
    }

    #[test]
    fn repository_search_keeps_relevant_repos_above_articles_and_ignores_generic_words() {
        let p = params("有没有优秀的WebSearch开源项目");
        let plan = batches(&p, &WebSearchRuntimeConfig::default(), true);
        assert_eq!(plan[0][0], E::Github);
        let repos = (1..=4)
            .map(|i| {
                item(
                    &format!("web search repository {i}"),
                    &format!("https://github.com/owner/repo{i}"),
                )
            })
            .collect();
        let unrelated = item("开源数据库", "https://example.org/db");
        let mut article = item("Agent SDK 介绍", "https://example.org/sdk");
        article.snippet = "可配置 web-search".into();
        let hits = rank::fuse(
            &p,
            &[(E::Github, repos), (E::Mwmbl, vec![unrelated, article])],
        );
        assert_eq!(hits.len(), 5);
        assert!(hits.iter().take(4).all(|hit| hit.sources[0] == E::Github));
    }

    #[test]
    fn weak_results_trigger_fallback_even_if_nonempty() {
        let p = params("axum middleware example");
        let poor = vec![
            item(
                "Hannibal TV Series Review",
                "https://imdb.com/title/tt2243973",
            ),
            item("Example site", "https://example.com"),
        ];
        let hits = rank::fuse(&p, &[(E::Mwmbl, poor)]);
        assert_eq!(hits.len(), 1);
        assert!(rank::weak(&hits));
        let related = item(
            "Middleware in axum::middleware",
            "https://docs.rs/axum/latest/axum/middleware/",
        );
        assert!(!rank::weak(&rank::fuse(&p, &[(E::Mwmbl, vec![related])])));
    }

    #[test]
    fn health_is_scoped_and_success_resets_failures() {
        let mut s = State::default();
        s.record(1, E::Mwmbl, true);
        assert!(!s.cooling(1, E::Mwmbl));
        s.record(1, E::Mwmbl, true);
        assert!(s.cooling(1, E::Mwmbl));
        assert!(!s.cooling(2, E::Mwmbl));
        s.record(1, E::Mwmbl, false);
        assert!(!s.cooling(1, E::Mwmbl));
    }

    #[test]
    fn scoped_sites_intersect_instead_of_overriding_filters() {
        let mut p = params("教程");
        p.include_domains = vec!["blog.csdn.net".into()];
        assert_eq!(
            restrict_site(&p, E::Csdn).unwrap().include_domains,
            p.include_domains
        );
        assert!(restrict_site(&p, E::Juejin).is_err());
        p.exclude_domains.push("csdn.net".into());
        assert!(restrict_site(&p, E::Csdn).is_err());
    }

    #[test]
    fn fusion_counts_distinct_votes_preserves_path_case_and_filters_before_ranking() {
        let mut p = params("axum middleware example");
        p.include_domains.push("docs.rs".into());
        p.exclude_domains.push("blocked.docs.rs".into());
        let a = item(
            "axum middleware example",
            "https://docs.rs/axum/Foo?utm_source=test#example",
        );
        let b = item("axum middleware", "https://docs.rs/axum/Foo");
        let c = item("axum example middleware", "https://docs.rs/axum/foo");
        let mut old = item("axum middleware examples", "https://docs.rs/old");
        old.published_at = Some("2000-01-01".into());
        p.recency = Some(Recency::Week);
        let hits = rank::fuse(
            &p,
            &[
                (
                    E::Juejin,
                    vec![
                        c,
                        a,
                        b.clone(),
                        old,
                        item("axum middleware", "https://notdocs.rs/"),
                        item("axum middleware", "https://blocked.docs.rs/"),
                    ],
                ),
                (E::Mwmbl, vec![b]),
            ],
        );
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].sources, vec![E::Juejin, E::Mwmbl]);
        assert!(hits[0].score <= 6.36);
        assert!(hits[1].item.url.ends_with("/foo"));
    }

    #[tokio::test]
    async fn github_navigation_recovers_when_keyless_primary_fails() {
        let p = params("github ddgs searxng open source metasearch result ranking fusion parallel search engines");
        let cfg = WebSearchRuntimeConfig::default();
        let run = |engine, _: SearchParams| async move {
            match engine {
                E::Mwmbl => Ok(["", "login", "github", "search", "signup"]
                    .iter()
                    .map(|path| {
                        item(
                            &format!("GitHub {path}"),
                            &format!("https://github.com/{path}"),
                        )
                    })
                    .collect()),
                E::Juejin => Err("challenge HTTP 202".into()),
                _ => Ok(vec![item(
                    "searxng open source metasearch engines with parallel result ranking fusion",
                    "https://github.com/searxng/searxng",
                )]),
            }
        };
        let outcome = dispatch(
            &p,
            &cfg,
            vec![vec![E::Mwmbl, E::Juejin], vec![E::Github]],
            &CancellationToken::new(),
            Deadline::now() + Duration::from_secs(1),
            run,
            false,
        )
        .await
        .unwrap();
        assert_eq!(outcome.attempted.len(), 3);
        assert!(!rank::weak(&outcome.hits));
        assert_eq!(outcome.hits.len(), 1, "{:?}", outcome.hits);
        assert_eq!(outcome.hits[0].sources, vec![E::Github]);
    }

    #[tokio::test]
    async fn parallel_round_preserves_success_when_another_source_stalls() {
        let barrier = tokio::sync::Barrier::new(2);
        let p = params("axum middleware");
        let out = dispatch(
            &p,
            &WebSearchRuntimeConfig::default(),
            vec![vec![E::Mwmbl, E::Juejin]],
            &CancellationToken::new(),
            Deadline::now() + Duration::from_millis(100),
            |engine, _| {
                let barrier = &barrier;
                async move {
                    barrier.wait().await;
                    if engine == E::Mwmbl {
                        futures::future::pending::<()>().await;
                    }
                    Ok(vec![item("axum middleware", "https://docs.rs/axum")])
                }
            },
            false,
        )
        .await
        .unwrap();
        assert_eq!(out.hits[0].sources, vec![E::Juejin]);
    }

    #[tokio::test]
    async fn cancellation_drops_pending_searches_without_retry() {
        let cancel = CancellationToken::new();
        let out = dispatch(
            &params("test"),
            &WebSearchRuntimeConfig::default(),
            vec![vec![E::Mwmbl], vec![E::Github]],
            &cancel,
            Deadline::now() + Duration::from_secs(1),
            |engine, _| {
                let cancel = cancel.clone();
                async move {
                    assert_eq!(engine, E::Mwmbl);
                    cancel.cancel();
                    futures::future::pending().await
                }
            },
            false,
        )
        .await;
        assert_eq!(out.unwrap_err(), "Cancelled.");
    }
}
