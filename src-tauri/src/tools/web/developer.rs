//! 面向开发者的公开 API 搜索源：GitHub、Stack Overflow、crates.io、npm、PyPI。
//! 全部使用免 Key 的官方接口；HTTP 客户端、有界响应读取和域名过滤由父模块提供。

use reqwest::header::USER_AGENT;

use super::*;

const API_QUERY_CAP: usize = 256;
const STACKEXCHANGE_QUERY_CAP: usize = 300;
const GITHUB_REPO_MAX_TERMS: usize = 3;
const API_USER_AGENT: &str = "PRAgent/1.0 (+https://github.com/ashu1800/PRAgent)";

/// 执行单个开发者搜索源。域名 include/exclude 过滤由父模块统一处理。
pub(super) async fn search(
    engine: WebSearchEngine,
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    match engine {
        WebSearchEngine::Github => search_github_repositories(client, params).await,
        WebSearchEngine::GithubIssues => search_github_issues(client, params).await,
        WebSearchEngine::Stackoverflow => search_stackoverflow(client, params).await,
        WebSearchEngine::Crates => search_crates(client, params).await,
        WebSearchEngine::Npm => search_npm(client, params).await,
        WebSearchEngine::Pypi => search_pypi(client, params).await,
        other => Err(format!(
            "Unsupported developer search engine `{}`.",
            other.as_str()
        )),
    }
}

pub(super) fn is_technical(query: &str) -> bool {
    let q = query.to_lowercase();
    has_rust_context(&q)
        || has_js_context(&q)
        || has_python_context(&q)
        || has_generic_dev_context(&q)
        || has_code_error_marker(&q)
}

/// 返回当前查询适用的开发者搜索源，按预估相关性从高到低排序。
/// 显式 include_domains 存在时只保留对应域名可命中的源，避免请求必然被过滤掉的结果。
pub(super) fn routes(params: &SearchParams) -> Vec<WebSearchEngine> {
    let q = params.query.to_lowercase();

    if !params.include_domains.is_empty() {
        let mut out = Vec::new();
        if include_domains_has(&params.include_domains, "github.com") {
            if has_error_signal(&q) || has_issue_signal(&q) || has_code_error_marker(&q) {
                push_unique(&mut out, WebSearchEngine::GithubIssues);
            } else {
                push_unique(&mut out, WebSearchEngine::Github);
            }
        }
        if include_domains_has(&params.include_domains, "stackoverflow.com") {
            push_unique(&mut out, WebSearchEngine::Stackoverflow);
        }
        if include_domains_has(&params.include_domains, "crates.io") {
            push_unique(&mut out, WebSearchEngine::Crates);
        }
        if include_domains_has(&params.include_domains, "npmjs.com") {
            push_unique(&mut out, WebSearchEngine::Npm);
        }
        if include_domains_has(&params.include_domains, "pypi.org")
            && pypi_package_name(&params.query).is_some()
        {
            push_unique(&mut out, WebSearchEngine::Pypi);
        }
        return out;
    }

    let rust = has_rust_context(&q);
    let js = has_js_context(&q);
    let python = has_python_context(&q);
    let dev = rust || js || python || has_generic_dev_context(&q);
    let error = has_error_signal(&q);
    let howto = has_howto_signal(&q);
    let package = has_package_discovery_signal(&q);
    let strong_broad = has_any_keyword(
        &q,
        &[
            "open source",
            "open-source",
            "opensource",
            "开源",
            "repository",
            "repositories",
            "repo",
            "repos",
            "仓库",
        ],
    ) || (dev
        && has_any_keyword(
            &q,
            &[
                "awesome",
                "推荐",
                "优秀的",
                "好用的",
                "有哪些",
                "有没有",
                "best",
            ],
        ));
    let repo_discovery = strong_broad || has_any_keyword(&q, &["project", "projects", "项目"]);
    let explicit_github = has_any_keyword(&q, &["github", "github.com"]);
    let explicit_github_issue = has_any_keyword(
        &q,
        &[
            "github issue",
            "github issues",
            "github问题",
            "github 问题",
            "github上的问题",
            "问题列表",
            "issue tracker",
        ],
    );
    let explicit_stack = has_any_keyword(&q, &["stackoverflow", "stack overflow", "stackexchange"]);
    let explicit_npm = has_any_keyword(&q, &["npm", "npmjs", "npmjs.com"]);
    let explicit_crates = has_any_keyword(&q, &["crates.io", "cargo add", "crate", "crates"]);
    let explicit_pypi = has_any_keyword(&q, &["pypi", "pypi.org", "pip install", "pip3 install"]);
    let code_marker = has_code_error_marker(&q);
    let pypi_pkg = pypi_package_name(&params.query).filter(|name| !is_generic_pypi_name(name));

    let mut candidates: Vec<(u8, WebSearchEngine)> = Vec::new();

    // PyPI 只支持精确包名；泛化查询交给通用搜索或 GitHub/crates.io。
    if pypi_pkg.is_some() && (explicit_pypi || python || package) {
        let score = if explicit_pypi {
            95
        } else if python {
            74
        } else {
            64
        };
        candidates.push((score, WebSearchEngine::Pypi));
    }

    // 包注册表只在包发现/安装语义下参与，错误排障直接走 Stack Overflow/GitHub Issues。
    let npm_score = if explicit_npm && !error {
        Some(95)
    } else if js && package && !error {
        Some(72)
    } else {
        None
    };
    if let Some(score) = npm_score {
        candidates.push((score, WebSearchEngine::Npm));
    }

    let crates_score = if explicit_crates && !error {
        Some(95)
    } else if rust && package && !error {
        Some(72)
    } else {
        None
    };
    if let Some(score) = crates_score {
        candidates.push((score, WebSearchEngine::Crates));
    }

    let stack_score = if explicit_stack {
        Some(95)
    } else if code_marker {
        Some(84)
    } else if dev && error {
        Some(78)
    } else if dev && howto {
        Some(64)
    } else {
        None
    };
    if let Some(score) = stack_score {
        candidates.push((score, WebSearchEngine::Stackoverflow));
    }

    let issue_score = if explicit_github_issue {
        Some(95)
    } else if explicit_github && error {
        Some(92)
    } else if code_marker {
        Some(78)
    } else if dev && error {
        Some(70)
    } else if dev && has_issue_signal(&q) {
        Some(68)
    } else {
        None
    };
    if let Some(score) = issue_score {
        candidates.push((score, WebSearchEngine::GithubIssues));
    }

    let github_score = if explicit_github && !error {
        Some(95)
    } else if dev && repo_discovery {
        Some(70)
    } else if dev && package && !error {
        Some(62)
    } else if strong_broad && !error {
        Some(58)
    } else {
        None
    };
    if let Some(score) = github_score {
        candidates.push((score, WebSearchEngine::Github));
    }

    // 稳定排序保留同分时的插入顺序；自动路由最多取三个源。
    candidates.sort_by_key(|item| std::cmp::Reverse(item.0));
    candidates.into_iter().map(|(_, e)| e).take(3).collect()
}

// ---------------------------------------------------------------------------
// GitHub
// ---------------------------------------------------------------------------

async fn search_github_repositories(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let limit = params.max_results.clamp(1, MAX_RESULTS_CAP);
    let broad = github_repo_discovery_hint(&params.query, &params.include_domains);
    let query = rewrite_github_repo_query(&params.query, broad);
    let filters: Vec<_> = github_date_qualifier("pushed", params.recency)
        .into_iter()
        .collect();
    let fetch = |q: &str| {
        fetch_repositories(
            client,
            append_qualifiers(q, &filters, API_QUERY_CAP),
            limit,
            broad,
        )
    };
    let mut results = fetch(&query).await?;
    // GitHub 的多词搜索默认取交集。发现类查询过窄时只放宽一次，不改动限定符或引号。
    if broad && results.len() < limit.min(3) && !query.contains([':', '"', '\'']) {
        let terms: Vec<_> = query.split_whitespace().collect();
        if terms.len() >= 3 {
            let topic = terms.iter().max_by_key(|t| t.chars().count()).unwrap();
            if let Ok(Ok(more)) = tokio::time::timeout(Duration::from_secs(2), fetch(topic)).await {
                for item in more {
                    if results.len() == limit {
                        break;
                    }
                    if !results.iter().any(|r| r.url == item.url) {
                        results.push(item);
                    }
                }
            }
        }
    }
    Ok(results)
}

async fn fetch_repositories(
    client: &Client,
    q: String,
    limit: usize,
    broad: bool,
) -> Result<Vec<SearchResultItem>, String> {
    let mut url = Url::parse("https://api.github.com/search/repositories")
        .map_err(|e| format!("URL error: {e}"))?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("q", &q);
        qp.append_pair("per_page", &limit.to_string());
        qp.append_pair("page", "1");
        if broad {
            qp.append_pair("sort", "stars");
            qp.append_pair("order", "desc");
        }
    }

    let resp = client
        .get(url)
        .header(ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header(USER_AGENT, API_USER_AGENT)
        .send()
        .await;
    let val = read_api_json(resp, "GitHub").await?;
    parse_github_repositories(&val, limit)
}

async fn search_github_issues(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let limit = params.max_results.clamp(1, MAX_RESULTS_CAP);
    let mut q = rewrite_github_issue_query(&params.query);
    let mut qualifiers = vec!["is:issue".to_string()];
    if let Some(qualifier) = github_date_qualifier("updated", params.recency) {
        qualifiers.push(qualifier);
    }
    q = append_qualifiers(&q, &qualifiers, API_QUERY_CAP);

    let mut url = Url::parse("https://api.github.com/search/issues")
        .map_err(|e| format!("URL error: {e}"))?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("q", &q);
        qp.append_pair("per_page", &limit.to_string());
        qp.append_pair("page", "1");
    }

    let resp = client
        .get(url)
        .header(ACCEPT, "application/vnd.github+json")
        .header("X-GitHub-Api-Version", "2022-11-28")
        .header(USER_AGENT, API_USER_AGENT)
        .send()
        .await;
    let val = read_api_json(resp, "GitHub").await?;
    parse_github_issues(&val, limit)
}

fn parse_github_repositories(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let items = val
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "GitHub response missing `items` array.".to_string())?;
    Ok(items
        .iter()
        .filter_map(|item| {
            let url = item
                .get("html_url")
                .and_then(Value::as_str)?
                .trim()
                .to_string();
            let title = item
                .get("full_name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&url)
                .to_string();
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .map(collapse_whitespace)
                .unwrap_or_default();
            let mut parts = Vec::new();
            if !description.is_empty() {
                parts.push(description);
            }
            if let Some(language) = item
                .get("language")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(language.to_string());
            }
            if let Some(stars) = item.get("stargazers_count").and_then(Value::as_u64) {
                parts.push(format!("{stars} stars"));
            }
            let published_at = item
                .get("pushed_at")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            Some(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&parts.join(" · "), 500),
                published_at,
                source_engine: Some(WebSearchEngine::Github.as_str().to_string()),
            })
        })
        .take(max)
        .collect())
}

fn parse_github_issues(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let items = val
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "GitHub response missing `items` array.".to_string())?;
    Ok(items
        .iter()
        .filter_map(|item| {
            let url = item
                .get("html_url")
                .and_then(Value::as_str)?
                .trim()
                .to_string();
            let title = item
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&url)
                .to_string();
            let mut parts = Vec::new();
            if let Some(repo) = item
                .get("repository_url")
                .and_then(Value::as_str)
                .and_then(github_repo_from_api_url)
            {
                parts.push(repo);
            }
            let body = item
                .get("body")
                .and_then(Value::as_str)
                .map(collapse_whitespace)
                .unwrap_or_default();
            if !body.is_empty() {
                parts.push(body);
            }
            if parts.is_empty() {
                if let Some(state) = item.get("state").and_then(Value::as_str) {
                    parts.push(format!("Issue state: {state}"));
                }
            }
            let published_at = item
                .get("updated_at")
                .or_else(|| item.get("created_at"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            Some(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&parts.join(" · "), 500),
                published_at,
                source_engine: Some(WebSearchEngine::GithubIssues.as_str().to_string()),
            })
        })
        .take(max)
        .collect())
}

fn github_repo_from_api_url(url: &str) -> Option<String> {
    let mut parts = url.trim_end_matches('/').rsplit('/');
    let repo = parts.next().filter(|s| !s.is_empty())?;
    let owner = parts.next().filter(|s| !s.is_empty())?;
    Some(format!("{owner}/{repo}"))
}

fn github_repo_discovery_hint(query: &str, include_domains: &[String]) -> bool {
    if include_domains_has(include_domains, "github.com") {
        return true;
    }
    let q = query.to_lowercase();
    has_any_keyword(
        &q,
        &[
            "github",
            "open source",
            "opensource",
            "开源",
            "repository",
            "repositories",
            "repo",
            "repos",
            "project",
            "projects",
            "项目",
            "awesome",
            "推荐",
            "好用的",
            "优秀的",
            "有哪些",
            "有没有",
            "best",
        ],
    )
}

/// 清理 GitHub 仓库搜索中的平台名、中文口语和发现类噪声词。
/// 宽泛发现型查询只保留最有区分度的少数关键词，避免多词 AND 把结果压成 0。
pub(super) fn rewrite_github_repo_query(raw: &str, broad: bool) -> String {
    const DROP_TOKENS: &[&str] = &[
        "github",
        "github.com",
        "site:github.com",
        "repo",
        "repos",
        "repository",
        "repositories",
        "project",
        "projects",
        "find",
        "searching",
        "looking",
        "best",
        "good",
        "great",
        "top",
        "awesome",
        "recommended",
        "recommend",
        "recommendation",
        "recommendations",
        "open-source",
        "opensource",
    ];
    const DROP_PAIRS: &[(&str, &str)] = &[("open", "source")];
    const ZH_PHRASES: &[&str] = &[
        "有没有",
        "有哪些",
        "找一下",
        "找找",
        "去Github上",
        "去GitHub上",
        "帮我找",
        "寻找",
        "推荐一些",
        "推荐几个",
        "推荐",
        "好用的",
        "优秀的",
        "热门的",
        "开源项目",
        "开源仓库",
        "开源的",
        "开源",
        "仓库",
        "项目",
        "相关的",
        "关于",
        "搜索一下",
        "适合",
        "选型",
    ];
    const GENERIC_TERMS: &[&str] = &[
        "web",
        "search",
        "engine",
        "engines",
        "metasearch",
        "result",
        "results",
        "ranking",
        "rank",
        "fusion",
        "parallel",
        "fast",
        "lightweight",
        "simple",
        "modern",
        "tool",
        "tools",
        "library",
        "libraries",
        "framework",
        "frameworks",
        "server",
        "client",
        "api",
        "ai",
        "agent",
        "agents",
    ];
    let cleanup = QueryCleanup {
        drop_tokens: DROP_TOKENS,
        zh_phrases: ZH_PHRASES,
        drop_pairs: DROP_PAIRS,
    };
    let cleaned = clean_query(raw, &cleanup);
    let query = if cleaned.is_empty() {
        collapse_whitespace(raw)
    } else {
        cleaned
    };
    if !broad {
        return query;
    }

    let tokens: Vec<&str> = query.split_whitespace().collect();
    if tokens.len() <= GITHUB_REPO_MAX_TERMS
        || tokens
            .iter()
            .any(|t| t.contains(':') || t.contains('"') || t.contains('\''))
    {
        return query;
    }
    let mut selected = vec![false; tokens.len()];
    let mut count = 0;
    for (idx, token) in tokens.iter().enumerate() {
        let norm = normalized_token(token);
        if !GENERIC_TERMS.contains(&norm.as_str()) {
            selected[idx] = true;
            count += 1;
            if count >= GITHUB_REPO_MAX_TERMS {
                break;
            }
        }
    }
    if count < GITHUB_REPO_MAX_TERMS {
        for (idx, _) in tokens.iter().enumerate() {
            if !selected[idx] {
                selected[idx] = true;
                count += 1;
                if count >= GITHUB_REPO_MAX_TERMS {
                    break;
                }
            }
        }
    }
    tokens
        .iter()
        .enumerate()
        .filter_map(|(idx, token)| selected[idx].then_some(*token))
        .collect::<Vec<_>>()
        .join(" ")
}

/// 清理 GitHub Issues 搜索中的元词，但要保留 github 产品名（如 github actions）。
fn rewrite_github_issue_query(raw: &str) -> String {
    const DROP_TOKENS: &[&str] = &[
        "site:github.com",
        "github.com",
        "issue",
        "issues",
        "find",
        "looking",
        "best",
        "good",
        "open-source",
        "opensource",
    ];
    const DROP_PAIRS: &[(&str, &str)] = &[
        ("github", "issue"),
        ("github", "issues"),
        ("open", "source"),
    ];
    const ZH_PHRASES: &[&str] = &[
        "github上的问题",
        "github上的",
        "github上",
        "github问题",
        "问题",
        "有没有",
        "有哪些",
        "找一下",
        "找找",
        "去Github上",
        "去GitHub上",
        "寻找",
    ];
    clean_or_original(
        raw,
        &QueryCleanup {
            drop_tokens: DROP_TOKENS,
            zh_phrases: ZH_PHRASES,
            drop_pairs: DROP_PAIRS,
        },
    )
}

fn github_date_qualifier(field: &str, recency: Option<Recency>) -> Option<String> {
    let days = recency_days(recency)?;
    let cutoff = chrono::Utc::now() - chrono::Duration::days(days);
    Some(format!("{field}:>={}", cutoff.format("%Y-%m-%d")))
}

// ---------------------------------------------------------------------------
// Stack Overflow
// ---------------------------------------------------------------------------

async fn search_stackoverflow(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let limit = params.max_results.clamp(1, MAX_RESULTS_CAP);
    let q = truncate_query_words(
        &rewrite_stackoverflow_query(&params.query),
        STACKEXCHANGE_QUERY_CAP,
    );
    let mut url = Url::parse("https://api.stackexchange.com/2.3/search/advanced")
        .map_err(|e| format!("URL error: {e}"))?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("order", "desc");
        qp.append_pair("sort", "relevance");
        qp.append_pair("q", &q);
        qp.append_pair("site", "stackoverflow");
        // 需要 questions body 作为摘要；Stack Exchange 可能返回 gzip，由父模块统一解压。
        qp.append_pair("filter", "withbody");
        qp.append_pair("pagesize", &limit.to_string());
        if let Some(cutoff) = recency_cutoff(params.recency) {
            qp.append_pair("fromdate", &cutoff.timestamp().to_string());
        }
    }

    let resp = client
        .get(url)
        .header(ACCEPT, "application/json")
        .send()
        .await;
    let val = read_api_json(resp, "Stack Overflow").await?;
    parse_stackoverflow_results(&val, limit)
}

fn rewrite_stackoverflow_query(raw: &str) -> String {
    const DROP_TOKENS: &[&str] = &[
        "stackoverflow",
        "stackoverflow.com",
        "site:stackoverflow.com",
        "question",
        "questions",
        "find",
        "looking",
        "best",
        "good",
        "open-source",
        "opensource",
    ];
    const DROP_PAIRS: &[(&str, &str)] = &[("stack", "overflow"), ("open", "source")];
    const ZH_PHRASES: &[&str] = &[
        "stackoverflow上的",
        "stackoverflow上",
        "stackoverflow",
        "有没有",
        "推荐",
    ];
    clean_or_original(
        raw,
        &QueryCleanup {
            drop_tokens: DROP_TOKENS,
            zh_phrases: ZH_PHRASES,
            drop_pairs: DROP_PAIRS,
        },
    )
}

fn parse_stackoverflow_results(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    if let Some(message) = val.get("error_message").and_then(Value::as_str) {
        return Err(format!("Stack Overflow API error: {message}"));
    }
    let items = val
        .get("items")
        .and_then(Value::as_array)
        .ok_or_else(|| "Stack Overflow response missing `items` array.".to_string())?;
    Ok(items
        .iter()
        .filter_map(|item| {
            let url = item.get("link").and_then(Value::as_str)?.trim().to_string();
            let title = item
                .get("title")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&url)
                .to_string();
            let body = item
                .get("body")
                .and_then(Value::as_str)
                .map(clean_html_inline)
                .unwrap_or_default();
            let snippet = if body.is_empty() {
                item.get("tags")
                    .and_then(Value::as_array)
                    .map(|tags| {
                        tags.iter()
                            .filter_map(Value::as_str)
                            .collect::<Vec<_>>()
                            .join(", ")
                    })
                    .unwrap_or_default()
            } else {
                body
            };
            let published_at = item
                .get("creation_date")
                .and_then(Value::as_i64)
                .and_then(format_unix_utc);
            Some(SearchResultItem {
                title,
                url,
                snippet: truncate_chars(&snippet, 500),
                published_at,
                source_engine: Some(WebSearchEngine::Stackoverflow.as_str().to_string()),
            })
        })
        .take(max)
        .collect())
}

fn format_unix_utc(seconds: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(seconds, 0)
        .map(|dt| dt.to_rfc3339_opts(chrono::SecondsFormat::Secs, true))
}

// ---------------------------------------------------------------------------
// crates.io / npm
// ---------------------------------------------------------------------------

async fn search_crates(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let limit = params.max_results.clamp(1, MAX_RESULTS_CAP);
    let fetch_limit = if params.recency.is_some() {
        limit.saturating_mul(2).min(MAX_RESULTS_CAP * 2)
    } else {
        limit
    };
    let q = truncate_query_words(&rewrite_crates_query(&params.query), API_QUERY_CAP);
    let mut url =
        Url::parse("https://crates.io/api/v1/crates").map_err(|e| format!("URL error: {e}"))?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("q", &q);
        qp.append_pair("per_page", &fetch_limit.to_string());
        qp.append_pair("page", "1");
        if params.recency.is_some() {
            qp.append_pair("sort", "recent-updates");
        }
    }

    let resp = client
        .get(url)
        .header(ACCEPT, "application/json")
        .header(USER_AGENT, API_USER_AGENT)
        .send()
        .await;
    let val = read_api_json(resp, "crates.io").await?;
    let items = parse_crates_results(&val, fetch_limit)?;
    let items = retain_recent(items, recency_cutoff(params.recency));
    Ok(items.into_iter().take(limit).collect())
}

fn rewrite_crates_query(raw: &str) -> String {
    const DROP_TOKENS: &[&str] = &[
        "crates.io",
        "crate",
        "crates",
        "cargo",
        "package",
        "packages",
        "install",
        "add",
        "find",
        "best",
        "good",
        "the",
        "a",
        "an",
        "for",
        "with",
        "that",
        "to",
        "open-source",
        "opensource",
        "包",
    ];
    const DROP_PAIRS: &[(&str, &str)] = &[("open", "source")];
    const ZH_PHRASES: &[&str] = &["cargo包", "crates包", "安装"];
    clean_or_original(
        raw,
        &QueryCleanup {
            drop_tokens: DROP_TOKENS,
            zh_phrases: ZH_PHRASES,
            drop_pairs: DROP_PAIRS,
        },
    )
}

fn parse_crates_results(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let crates = val
        .get("crates")
        .and_then(Value::as_array)
        .ok_or_else(|| "crates.io response missing `crates` array.".to_string())?;
    Ok(crates
        .iter()
        .filter_map(|item| {
            let name = item.get("name").and_then(Value::as_str)?.trim();
            if name.is_empty() {
                return None;
            }
            let description = item
                .get("description")
                .and_then(Value::as_str)
                .map(collapse_whitespace)
                .unwrap_or_default();
            let mut parts = Vec::new();
            if !description.is_empty() {
                parts.push(description);
            }
            if let Some(version) = item
                .get("max_version")
                .or_else(|| item.get("newest_version"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(format!("v{version}"));
            }
            if let Some(downloads) = item.get("downloads").and_then(Value::as_u64) {
                parts.push(format!("{downloads} downloads"));
            }
            let published_at = item
                .get("updated_at")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            Some(SearchResultItem {
                title: name.to_string(),
                url: format!("https://crates.io/crates/{name}"),
                snippet: truncate_chars(&parts.join(" · "), 500),
                published_at,
                source_engine: Some(WebSearchEngine::Crates.as_str().to_string()),
            })
        })
        .take(max)
        .collect())
}

async fn search_npm(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let limit = params.max_results.clamp(1, MAX_RESULTS_CAP);
    let fetch_limit = if params.recency.is_some() {
        limit.saturating_mul(2).min(MAX_RESULTS_CAP * 2)
    } else {
        limit
    };
    let q = truncate_query_words(&rewrite_npm_query(&params.query), API_QUERY_CAP);
    let mut url = Url::parse("https://registry.npmjs.org/-/v1/search")
        .map_err(|e| format!("URL error: {e}"))?;
    {
        let mut qp = url.query_pairs_mut();
        qp.append_pair("text", &q);
        qp.append_pair("size", &fetch_limit.to_string());
        qp.append_pair("from", "0");
    }

    let resp = client
        .get(url)
        .header(ACCEPT, "application/json")
        .send()
        .await;
    let val = read_api_json(resp, "npm").await?;
    let items = parse_npm_results(&val, fetch_limit)?;
    let items = retain_recent(items, recency_cutoff(params.recency));
    Ok(items.into_iter().take(limit).collect())
}

fn rewrite_npm_query(raw: &str) -> String {
    const DROP_TOKENS: &[&str] = &[
        "npm",
        "npmjs",
        "npmjs.com",
        "package",
        "packages",
        "install",
        "find",
        "best",
        "good",
        "the",
        "a",
        "an",
        "for",
        "with",
        "that",
        "to",
        "open-source",
        "opensource",
        "包",
    ];
    const DROP_PAIRS: &[(&str, &str)] = &[("open", "source")];
    const ZH_PHRASES: &[&str] = &["npm包", "npm 包", "安装"];
    clean_or_original(
        raw,
        &QueryCleanup {
            drop_tokens: DROP_TOKENS,
            zh_phrases: ZH_PHRASES,
            drop_pairs: DROP_PAIRS,
        },
    )
}

fn parse_npm_results(val: &Value, max: usize) -> Result<Vec<SearchResultItem>, String> {
    let objects = val
        .get("objects")
        .and_then(Value::as_array)
        .ok_or_else(|| "npm response missing `objects` array.".to_string())?;
    Ok(objects
        .iter()
        .filter_map(|item| {
            let package = item.get("package")?;
            let name = package.get("name").and_then(Value::as_str)?.trim();
            if name.is_empty() {
                return None;
            }
            let url = package
                .get("links")
                .and_then(|links| links.get("npm"))
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|url| url.starts_with("http://") || url.starts_with("https://"))
                .map(ToString::to_string)
                .unwrap_or_else(|| format!("https://www.npmjs.com/package/{name}"));
            let description = package
                .get("description")
                .and_then(Value::as_str)
                .map(collapse_whitespace)
                .unwrap_or_default();
            let mut parts = Vec::new();
            if !description.is_empty() {
                parts.push(description);
            }
            if let Some(version) = package
                .get("version")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
            {
                parts.push(format!("v{version}"));
            }
            let published_at = package
                .get("date")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(ToString::to_string);
            Some(SearchResultItem {
                title: name.to_string(),
                url,
                snippet: truncate_chars(&parts.join(" · "), 500),
                published_at,
                source_engine: Some(WebSearchEngine::Npm.as_str().to_string()),
            })
        })
        .take(max)
        .collect())
}

// ---------------------------------------------------------------------------
// PyPI（官方 JSON API 只支持精确包名，不支持全文搜索）
// ---------------------------------------------------------------------------

async fn search_pypi(
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let package = pypi_package_name(&params.query).ok_or_else(|| {
        "PyPI search requires an exact package name (for example `pypi requests` or `pip install requests`)."
            .to_string()
    })?;
    let url = Url::parse(&format!("https://pypi.org/pypi/{package}/json"))
        .map_err(|e| format!("URL error: {e}"))?;
    let resp = client
        .get(url)
        .header(ACCEPT, "application/json")
        .send()
        .await;
    let val = read_api_json(resp, "PyPI").await?;
    let item = parse_pypi_project(&val, &package)?;
    Ok(retain_recent(vec![item], recency_cutoff(params.recency)))
}

fn pypi_package_name(query: &str) -> Option<String> {
    let trimmed = query.trim();
    if trimmed.is_empty() {
        return None;
    }
    let lower = trimmed.to_ascii_lowercase();
    for prefix in [
        "https://pypi.org/project/",
        "http://pypi.org/project/",
        "https://pypi.org/pypi/",
        "http://pypi.org/pypi/",
        "pypi.org/project/",
        "pypi.org/pypi/",
    ] {
        if lower.starts_with(prefix) {
            let rest = &trimmed[prefix.len()..];
            let candidate = rest.split(['/', '?', '#']).next().unwrap_or("");
            return validate_pypi_name(candidate);
        }
    }

    let cleaned = trimmed.replace("pip安装", "pip ").replace("安装", " ");
    let tokens: Vec<&str> = cleaned.split_whitespace().collect();
    let mut candidates = Vec::new();
    let mut i = 0;
    while i < tokens.len() {
        let norm = normalized_token(tokens[i]);
        if norm.is_empty() || norm.starts_with('-') {
            i += 1;
            continue;
        }
        if norm == "pip" || norm == "pip3" {
            i += 1;
            if i < tokens.len() && normalized_token(tokens[i]) == "install" {
                i += 1;
            }
            continue;
        }
        if matches!(
            norm.as_str(),
            "pypi" | "install" | "package" | "packages" | "project" | "site:pypi.org" | "pypi.org"
        ) {
            i += 1;
            continue;
        }
        if let Some(rest) = norm.strip_prefix("pypi:") {
            if !rest.is_empty() {
                candidates.push(rest.to_string());
            }
            i += 1;
            continue;
        }
        candidates.push(tokens[i].to_string());
        i += 1;
    }
    if candidates.len() != 1 {
        return None;
    }
    validate_pypi_name(&candidates[0])
}

fn validate_pypi_name(raw: &str) -> Option<String> {
    let name = raw.trim().trim_matches(|c: char| {
        matches!(
            c,
            ',' | ';' | ':' | '!' | '?' | '(' | ')' | '[' | ']' | '"' | '\''
        )
    });
    if name.is_empty() || name.len() > 100 {
        return None;
    }
    let bytes = name.as_bytes();
    if !bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
    {
        return None;
    }
    if !bytes[0].is_ascii_alphanumeric() || !bytes[bytes.len() - 1].is_ascii_alphanumeric() {
        return None;
    }
    Some(name.to_ascii_lowercase())
}

fn is_generic_pypi_name(name: &str) -> bool {
    matches!(
        name,
        "python"
            | "python3"
            | "pip"
            | "pip3"
            | "pypi"
            | "rust"
            | "cargo"
            | "crates"
            | "npm"
            | "node"
            | "nodejs"
            | "javascript"
            | "typescript"
            | "react"
            | "vue"
            | "framework"
            | "library"
            | "package"
            | "install"
    )
}

fn parse_pypi_project(val: &Value, package: &str) -> Result<SearchResultItem, String> {
    let info = val
        .get("info")
        .ok_or_else(|| "PyPI response missing `info` object.".to_string())?;
    let name = info
        .get("name")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(package);
    let version = info
        .get("version")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let summary = info
        .get("summary")
        .and_then(Value::as_str)
        .map(collapse_whitespace)
        .unwrap_or_default();
    let mut parts = Vec::new();
    if !summary.is_empty() {
        parts.push(summary);
    }
    if let Some(version) = version {
        parts.push(format!("v{version}"));
    }
    let published_at = val
        .get("urls")
        .and_then(Value::as_array)
        .and_then(|urls| urls.first())
        .and_then(|release| release.get("upload_time_iso_8601"))
        .and_then(Value::as_str)
        .or_else(|| info.get("upload_time_iso_8601").and_then(Value::as_str))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string);
    Ok(SearchResultItem {
        title: format!("{name} · PyPI"),
        url: format!("https://pypi.org/project/{package}/"),
        snippet: truncate_chars(&parts.join(" · "), 500),
        published_at,
        source_engine: Some(WebSearchEngine::Pypi.as_str().to_string()),
    })
}

// ---------------------------------------------------------------------------
// 查询/领域识别与公共工具
// ---------------------------------------------------------------------------

async fn read_api_json(
    response: Result<reqwest::Response, reqwest::Error>,
    label: &str,
) -> Result<Value, String> {
    let resp = response.map_err(|e| format!("{label} request error: {e}"))?;
    let (status, text) = read_bounded_text(resp).await?;
    if !status.is_success() {
        return Err(format!(
            "{label} HTTP {status}: {}",
            truncate_chars(&text, 240)
        ));
    }
    serde_json::from_str(&text).map_err(|e| format!("Invalid {label} JSON: {e}"))
}

fn recency_days(recency: Option<Recency>) -> Option<i64> {
    match recency {
        Some(Recency::Day) => Some(1),
        Some(Recency::Week) => Some(7),
        Some(Recency::Month) => Some(30),
        Some(Recency::Year) => Some(365),
        None => None,
    }
}

fn recency_cutoff(recency: Option<Recency>) -> Option<chrono::DateTime<chrono::Utc>> {
    recency_days(recency).map(|days| chrono::Utc::now() - chrono::Duration::days(days))
}

fn within_cutoff(
    published_at: Option<&str>,
    cutoff: Option<&chrono::DateTime<chrono::Utc>>,
) -> bool {
    let Some(cutoff) = cutoff else {
        return true;
    };
    published_at
        .and_then(|value| chrono::DateTime::parse_from_rfc3339(value).ok())
        .is_some_and(|date| date.with_timezone(&chrono::Utc) >= *cutoff)
}

fn retain_recent(
    items: Vec<SearchResultItem>,
    cutoff: Option<chrono::DateTime<chrono::Utc>>,
) -> Vec<SearchResultItem> {
    let Some(cutoff) = cutoff else {
        return items;
    };
    items
        .into_iter()
        .filter(|item| within_cutoff(item.published_at.as_deref(), Some(&cutoff)))
        .collect()
}

fn truncate_query_words(query: &str, max_chars: usize) -> String {
    if query.chars().count() <= max_chars {
        return query.to_string();
    }
    let mut out = String::new();
    let mut used = 0usize;
    for word in query.split_whitespace() {
        let sep = usize::from(!out.is_empty());
        let len = word.chars().count();
        if used + sep + len > max_chars {
            break;
        }
        if sep == 1 {
            out.push(' ');
        }
        out.push_str(word);
        used += sep + len;
    }
    if out.is_empty() {
        query.chars().take(max_chars).collect()
    } else {
        out
    }
}

fn append_qualifiers(query: &str, qualifiers: &[String], max_chars: usize) -> String {
    let suffix = qualifiers.join(" ");
    if suffix.is_empty() {
        return truncate_query_words(query, max_chars);
    }
    let suffix_chars = suffix.chars().count();
    if suffix_chars >= max_chars {
        return truncate_query_words(&suffix, max_chars);
    }
    let base = truncate_query_words(query, max_chars - suffix_chars - 1);
    if base.is_empty() {
        suffix
    } else {
        format!("{base} {suffix}")
    }
}

fn collapse_whitespace(text: &str) -> String {
    text.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn normalized_token(token: &str) -> String {
    token
        .trim_matches(|c: char| {
            !(c.is_alphanumeric() || matches!(c, '_' | '-' | '.' | ':' | '/' | '+' | '#' | '@'))
        })
        .to_lowercase()
}

struct QueryCleanup<'a> {
    drop_tokens: &'a [&'a str],
    zh_phrases: &'a [&'a str],
    drop_pairs: &'a [(&'a str, &'a str)],
}

fn clean_query(raw: &str, cleanup: &QueryCleanup<'_>) -> String {
    let mut text = raw.trim().to_string();
    for phrase in cleanup.zh_phrases {
        if text.contains(phrase) {
            text = text.replace(phrase, " ");
        }
    }
    let raw_tokens: Vec<&str> = text.split_whitespace().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < raw_tokens.len() {
        let norm = normalized_token(raw_tokens[i]);
        if norm.is_empty() {
            i += 1;
            continue;
        }
        if let Some(next) = raw_tokens.get(i + 1) {
            let next_norm = normalized_token(next);
            let is_pair = cleanup
                .drop_pairs
                .iter()
                .any(|&(left, right)| left == norm.as_str() && right == next_norm.as_str());
            if is_pair {
                i += 2;
                continue;
            }
        }
        if !cleanup.drop_tokens.contains(&norm.as_str()) {
            out.push(raw_tokens[i]);
        }
        i += 1;
    }
    collapse_whitespace(&out.join(" "))
}

fn clean_or_original(raw: &str, cleanup: &QueryCleanup<'_>) -> String {
    let cleaned = clean_query(raw, cleanup);
    if cleaned.is_empty() {
        collapse_whitespace(raw)
    } else {
        cleaned
    }
}

fn include_domains_has(domains: &[String], host: &str) -> bool {
    domains.iter().any(|domain| {
        let domain = domain.trim().trim_end_matches('/').to_ascii_lowercase();
        domain == host || domain == format!("www.{host}")
    })
}

fn push_unique(out: &mut Vec<WebSearchEngine>, engine: WebSearchEngine) {
    if !out.contains(&engine) {
        out.push(engine);
    }
}

fn contains_keyword(text: &str, keyword: &str) -> bool {
    if keyword.is_empty() {
        return false;
    }
    let mut start = 0;
    while let Some(rel) = text[start..].find(keyword) {
        let idx = start + rel;
        let end = idx + keyword.len();
        let is_boundary = |ch: Option<char>| match ch {
            Some(c) => !(c.is_ascii_alphanumeric() || c == '_'),
            None => true,
        };
        if is_boundary(text[..idx].chars().next_back()) && is_boundary(text[end..].chars().next()) {
            return true;
        }
        start = end;
    }
    false
}

fn has_any_keyword(text: &str, keywords: &[&str]) -> bool {
    keywords
        .iter()
        .any(|keyword| contains_keyword(text, keyword))
}

fn has_error_signal(q: &str) -> bool {
    let text = q.replace("error handling", " ").replace("错误处理", " ");
    has_any_keyword(
        &text,
        &[
            "error",
            "errors",
            "exception",
            "traceback",
            "stack trace",
            "panic",
            "panicked",
            "crash",
            "crashes",
            "bug",
            "failed",
            "failure",
            "failing",
            "cannot find",
            "undefined reference",
            "segmentation fault",
            "segfault",
            "报错",
            "错误",
            "异常",
            "崩溃",
            "失败",
            "无法",
            "修复",
        ],
    )
}

fn has_issue_signal(q: &str) -> bool {
    has_any_keyword(
        q,
        &[
            "issue",
            "issues",
            "bug report",
            "issue tracker",
            "github issue",
            "github issues",
            "github问题",
            "github 问题",
            "github上的问题",
            "问题列表",
        ],
    )
}

fn has_howto_signal(q: &str) -> bool {
    has_any_keyword(
        q,
        &[
            "how to",
            "how do i",
            "how can i",
            "how does",
            "why does",
            "why is",
            "best practice",
            "tutorial",
            "怎么",
            "如何",
            "为什么",
            "用法",
            "示例",
        ],
    )
}

fn has_package_discovery_signal(q: &str) -> bool {
    has_any_keyword(
        q,
        &[
            "library",
            "libraries",
            "framework",
            "frameworks",
            "sdk",
            "cli",
            "tool",
            "tools",
            "plugin",
            "plugins",
            "package",
            "packages",
            "crate",
            "crates",
            "module",
            "modules",
            "库",
            "框架",
            "插件",
            "工具",
            "包",
            "依赖",
            "选型",
        ],
    )
}

fn has_rust_context(q: &str) -> bool {
    has_any_keyword(
        q,
        &[
            "rust",
            "cargo",
            "rustc",
            "crates.io",
            "crate",
            "crates",
            "tokio",
            "serde",
            "reqwest",
            "tauri",
            "axum",
            "actix",
            "tonic",
            "diesel",
            "sqlx",
            "clap",
            "anyhow",
            "thiserror",
            "rustls",
            "wasm-bindgen",
            "wasmtime",
            "wgpu",
            "bevy",
            "egui",
        ],
    )
}

fn has_js_context(q: &str) -> bool {
    has_any_keyword(
        q,
        &[
            "javascript",
            "typescript",
            "node",
            "nodejs",
            "node.js",
            "npm",
            "pnpm",
            "yarn",
            "deno",
            "bun",
            "react",
            "reactjs",
            "next.js",
            "nextjs",
            "vue",
            "vuejs",
            "nuxt",
            "svelte",
            "angular",
            "webpack",
            "vite",
            "rollup",
            "esbuild",
            "express",
            "nestjs",
            "electron",
            "tailwind",
            "jquery",
            "redux",
            "zustand",
            "axios",
        ],
    )
}

fn has_python_context(q: &str) -> bool {
    has_any_keyword(
        q,
        &[
            "python",
            "python3",
            "pip",
            "pip3",
            "pypi",
            "django",
            "flask",
            "fastapi",
            "pandas",
            "numpy",
            "pytest",
            "poetry",
            "conda",
            "virtualenv",
            "pydantic",
            "scipy",
            "matplotlib",
        ],
    )
}

fn has_generic_dev_context(q: &str) -> bool {
    has_any_keyword(
        q,
        &[
            "java",
            "kotlin",
            "scala",
            "golang",
            "c++",
            "c#",
            "dotnet",
            ".net",
            "ruby",
            "php",
            "swift",
            "dart",
            "flutter",
            "android",
            "ios",
            "sql",
            "postgres",
            "postgresql",
            "mysql",
            "redis",
            "docker",
            "kubernetes",
            "k8s",
            "git",
            "linux",
            "bash",
            "shell",
            "graphql",
            "grpc",
            "webassembly",
            "wasm",
            "api",
            "sdk",
            "compiler",
            "function",
            "method",
            "class",
            "code",
            "programming",
            "developer",
            "library",
            "framework",
            "package",
            "plugin",
            "cli",
            "websearch",
            "mcp",
            "documentation",
            "docs",
            "函数",
            "编程",
            "代码",
            "开发",
            "接口",
            "文档",
            "教程",
            "依赖",
        ],
    )
}

fn has_code_error_marker(q: &str) -> bool {
    if has_any_keyword(
        q,
        &[
            "stack trace",
            "traceback",
            "panicked at",
            "thread 'main' panicked",
            "segmentation fault",
            "undefined reference",
            "cannot find",
            "cannot borrow",
            "mismatched types",
            "syntaxerror",
            "typeerror",
            "referenceerror",
            "exception in thread",
        ],
    ) {
        return true;
    }
    q.split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .any(|token| {
            let lower = token.to_ascii_lowercase();
            let digits = lower.strip_prefix('e').or_else(|| lower.strip_prefix("ts"));
            digits.is_some_and(|rest| {
                (3..=5).contains(&rest.len()) && rest.bytes().all(|b| b.is_ascii_digit())
            })
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn search_params(query: &str, include_domains: &[&str]) -> SearchParams {
        SearchParams {
            query: query.to_string(),
            engine_override: None,
            max_results: 5,
            recency: None,
            include_domains: include_domains.iter().map(|s| s.to_string()).collect(),
            exclude_domains: Vec::new(),
            deep: false,
        }
    }

    #[test]
    fn rewrites_github_queries_for_broad_discovery() {
        let broad = "github ddgs searxng open source metasearch result ranking fusion parallel search engines";
        assert_eq!(
            rewrite_github_repo_query(broad, true),
            "ddgs searxng metasearch"
        );
        assert_eq!(
            rewrite_github_repo_query("有没有优秀的WebSearch开源项目", true),
            "WebSearch"
        );
        assert_eq!(
            rewrite_github_repo_query("Rust web search 项目", false),
            "Rust web search"
        );
        assert_eq!(
            rewrite_github_repo_query("react hooks error in:title", true),
            "react hooks error in:title"
        );

        assert_eq!(
            rewrite_github_issue_query("github issue tokio panic"),
            "tokio panic"
        );
        assert_eq!(
            rewrite_github_issue_query("github actions 403 error"),
            "github actions 403 error"
        );
        assert_eq!(
            append_qualifiers("tokio panic", &["is:issue".to_string()], API_QUERY_CAP),
            "tokio panic is:issue"
        );
        assert_eq!(rewrite_npm_query("npm package marked"), "marked");
        assert_eq!(rewrite_crates_query("cargo add tokio"), "tokio");
        assert_eq!(
            rewrite_stackoverflow_query("stackoverflow rust tokio error"),
            "rust tokio error"
        );
    }

    #[test]
    fn routes_auto_developer_domains() {
        assert_eq!(
            routes(&search_params("有没有好用的 Rust JSON 解析库", &[])),
            vec![WebSearchEngine::Crates, WebSearchEngine::Github]
        );
        assert_eq!(
            routes(&search_params("tokio spawn lifetime error E0597", &[])),
            vec![
                WebSearchEngine::Stackoverflow,
                WebSearchEngine::GithubIssues
            ]
        );
        assert_eq!(
            routes(&search_params("github actions 403 error", &[])),
            vec![WebSearchEngine::GithubIssues]
        );
        assert_eq!(
            routes(&search_params("npm package marked", &[])),
            vec![WebSearchEngine::Npm, WebSearchEngine::Github]
        );
        assert_eq!(
            routes(&search_params("pip install requests", &[])),
            vec![WebSearchEngine::Pypi]
        );
        assert!(routes(&search_params("requests", &[])).is_empty());
        assert!(routes(&search_params("北京有哪些好吃的餐厅", &[])).is_empty());
        assert_eq!(
            routes(&search_params("有没有优秀的WebSearch开源项目", &[])),
            vec![WebSearchEngine::Github]
        );
    }

    #[test]
    fn routes_respect_include_domains() {
        assert_eq!(
            routes(&search_params(
                "ddgs searxng open source metasearch",
                &["github.com"]
            )),
            vec![WebSearchEngine::Github]
        );
        assert_eq!(
            routes(&search_params(
                "tokio spawn lifetime error",
                &["github.com"]
            )),
            vec![WebSearchEngine::GithubIssues]
        );
        assert_eq!(
            routes(&search_params("requests", &["pypi.org"])),
            vec![WebSearchEngine::Pypi]
        );
        assert!(routes(&search_params("http client", &["pypi.org"])).is_empty());
    }

    #[test]
    fn parses_github_and_stackoverflow_payloads() {
        let repos = json!({
            "items": [{
                "full_name": "deedy5/ddgs",
                "html_url": "https://github.com/deedy5/ddgs",
                "description": "A metasearch library",
                "language": "Python",
                "stargazers_count": 3137,
                "pushed_at": "2026-10-23T01:02:03Z"
            }]
        });
        let items = parse_github_repositories(&repos, 3).unwrap();
        assert_eq!(items[0].title, "deedy5/ddgs");
        assert_eq!(items[0].url, "https://github.com/deedy5/ddgs");
        assert_eq!(items[0].source_engine.as_deref(), Some("github"));
        assert!(items[0].snippet.contains("A metasearch library"));
        assert!(items[0].snippet.contains("Python"));
        assert!(items[0].snippet.contains("3137"));
        assert_eq!(
            items[0].published_at.as_deref(),
            Some("2026-10-23T01:02:03Z")
        );

        let issues = json!({
            "items": [{
                "title": "Panic in runtime",
                "html_url": "https://github.com/tokio-rs/tokio/issues/1",
                "body": "panicked at src/lib.rs\nsecond line",
                "updated_at": "2026-12-01T00:00:00Z",
                "repository_url": "https://api.github.com/repos/tokio-rs/tokio"
            }]
        });
        let items = parse_github_issues(&issues, 3).unwrap();
        assert_eq!(items[0].title, "Panic in runtime");
        assert_eq!(items[0].source_engine.as_deref(), Some("github_issues"));
        assert!(items[0].snippet.contains("tokio-rs/tokio"));
        assert!(items[0]
            .snippet
            .contains("panicked at src/lib.rs second line"));
        assert_eq!(
            items[0].published_at.as_deref(),
            Some("2026-12-01T00:00:00Z")
        );

        let so = json!({
            "items": [{
                "title": "How to share state",
                "link": "https://stackoverflow.com/questions/1",
                "body": "<p>Use <code>Arc</code> &amp; Mutex.</p>",
                "creation_date": 0,
                "tags": ["rust"]
            }]
        });
        let items = parse_stackoverflow_results(&so, 3).unwrap();
        assert_eq!(items[0].title, "How to share state");
        assert_eq!(items[0].source_engine.as_deref(), Some("stackoverflow"));
        assert_eq!(items[0].snippet, "Use Arc & Mutex.");
        assert_eq!(
            items[0].published_at.as_deref(),
            Some("1970-01-01T00:00:00Z")
        );
    }

    #[test]
    fn parses_registry_payloads_and_extracts_pypi_names() {
        let crates = json!({
            "crates": [{
                "name": "reqwest",
                "description": "higher level HTTP client",
                "max_version": "0.12.0",
                "downloads": 12345,
                "updated_at": "2026-12-01T00:00:00Z"
            }]
        });
        let items = parse_crates_results(&crates, 3).unwrap();
        assert_eq!(items[0].title, "reqwest");
        assert_eq!(items[0].url, "https://crates.io/crates/reqwest");
        assert_eq!(items[0].source_engine.as_deref(), Some("crates"));
        assert!(items[0].snippet.contains("higher level HTTP client"));
        assert!(items[0].snippet.contains("v0.12.0"));
        assert!(items[0].snippet.contains("12345"));

        let npm = json!({
            "objects": [{
                "package": {
                    "name": "marked",
                    "description": "A markdown parser",
                    "version": "18.4.2",
                    "date": "2026-12-15T03:30:52.131Z",
                    "links": {"npm": "https://www.npmjs.com/package/marked"}
                }
            }]
        });
        let items = parse_npm_results(&npm, 3).unwrap();
        assert_eq!(items[0].title, "marked");
        assert_eq!(items[0].url, "https://www.npmjs.com/package/marked");
        assert_eq!(items[0].source_engine.as_deref(), Some("npm"));
        assert!(items[0].snippet.contains("A markdown parser"));
        assert!(items[0].snippet.contains("v18.4.2"));

        let pypi = json!({
            "info": {
                "name": "requests",
                "summary": "Python HTTP for Humans.",
                "version": "2.34.2"
            },
            "urls": [{"upload_time_iso_8601": "2026-05-14T19:25:26.443000Z"}]
        });
        let item = parse_pypi_project(&pypi, "requests").unwrap();
        assert_eq!(item.title, "requests · PyPI");
        assert_eq!(item.url, "https://pypi.org/project/requests/");
        assert_eq!(item.source_engine.as_deref(), Some("pypi"));
        assert!(item.snippet.contains("Python HTTP for Humans."));
        assert!(item.snippet.contains("v2.34.2"));
        assert_eq!(
            item.published_at.as_deref(),
            Some("2026-05-14T19:25:26.443000Z")
        );

        assert_eq!(
            pypi_package_name("pypi requests").as_deref(),
            Some("requests")
        );
        assert_eq!(
            pypi_package_name("pip install -U Django").as_deref(),
            Some("django")
        );
        assert_eq!(
            pypi_package_name("https://pypi.org/project/requests/").as_deref(),
            Some("requests")
        );
        assert_eq!(
            pypi_package_name("pypi:scikit-learn").as_deref(),
            Some("scikit-learn")
        );
        assert!(pypi_package_name("http client").is_none());
        assert!(pypi_package_name("pypi http client").is_none());
        assert!(pypi_package_name("../evil").is_none());
    }

    #[test]
    fn filters_results_by_recency_cutoff() {
        let cutoff = chrono::DateTime::parse_from_rfc3339("2026-01-01T00:00:00Z")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert!(within_cutoff(Some("2026-02-01T00:00:00Z"), Some(&cutoff)));
        assert!(!within_cutoff(Some("2025-12-01T00:00:00Z"), Some(&cutoff)));
        assert!(!within_cutoff(None, Some(&cutoff)));
        assert!(within_cutoff(None, None));
    }
}
