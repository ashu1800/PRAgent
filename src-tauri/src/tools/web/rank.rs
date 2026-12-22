//! 先过滤、合并，再按多个来源的排名和查询匹配度排序。输入按调度优先级排列。
use super::*;
use chrono::{NaiveDate, Utc};

#[derive(Clone, Debug)]
pub(super) struct Hit {
    pub item: SearchResultItem,
    pub sources: Vec<WebSearchEngine>,
    pub score: f64,
    pub coverage: f64,
}

pub(super) fn allows(host: &str, params: &SearchParams) -> bool {
    let matches = |d: &String| host == d || host.strip_suffix(d).is_some_and(|s| s.ends_with('.'));
    (params.include_domains.is_empty() || params.include_domains.iter().any(matches))
        && !params.exclude_domains.iter().any(matches)
}

fn canonical(mut url: Url) -> String {
    // 不改变展示链接、路径大小写、版本号和有意义的查询参数。
    if !url
        .fragment()
        .is_some_and(|f| f.starts_with('/') || f.starts_with('!'))
    {
        url.set_fragment(None);
    }
    if let Some(q) = url.query() {
        let kept = q
            .split('&')
            .filter(|pair| {
                let key = pair
                    .split('=')
                    .next()
                    .unwrap_or_default()
                    .to_ascii_lowercase();
                !key.starts_with("utm_") && !matches!(key.as_str(), "gclid" | "fbclid" | "msclkid")
            })
            .collect::<Vec<_>>()
            .join("&");
        url.set_query((!kept.is_empty()).then_some(&kept));
    }
    if url.query().is_none() && url.fragment().is_none() {
        url.as_str().trim_end_matches('/').to_owned()
    } else {
        url.to_string()
    }
}

pub(super) fn is_han(c: char) -> bool {
    ('\u{3400}'..='\u{9fff}').contains(&c)
}

// 中文按相邻双字切分，保留错误码和函数名中的数字。
fn tokens(text: &str) -> Vec<String> {
    let mut words = Vec::new();
    let mut buf = String::new();
    let mut han = false;
    for c in text.chars().chain([' ']) {
        if !c.is_alphanumeric() || is_han(c) != han {
            if han && buf.chars().count() > 1 {
                words.extend(
                    buf.chars()
                        .collect::<Vec<_>>()
                        .windows(2)
                        .map(|w| w.iter().collect::<String>()),
                );
            } else if !buf.is_empty() {
                words.push(buf.to_lowercase());
            }
            buf.clear();
        }
        han = is_han(c);
        if c.is_alphanumeric() {
            buf.push(c);
        }
    }
    words
}

pub(super) fn keywords(query: &str) -> Vec<String> {
    let mut seen = HashSet::new();
    // 先去掉口语化的查询前缀，避免切词时产生大量与主题无关的双字词。
    let cleaned = [
        "有没有",
        "开源项目",
        "开源仓库",
        "帮我找",
        "优秀的",
        "推荐几个",
        "请问",
        "有哪些",
        "怎么",
        "如何",
    ]
    .iter()
    .fold(query.to_owned(), |text, part| text.replace(part, " "));
    let mut terms = tokens(if cleaned.trim().is_empty() {
        query
    } else {
        &cleaned
    });
    terms.retain(|t| seen.insert(t.clone()));
    let filtered: Vec<_> = terms
        .iter()
        .filter(|w| {
            !matches!(
                w.as_str(),
                "the"
                    | "and"
                    | "for"
                    | "with"
                    | "how"
                    | "what"
                    | "why"
                    | "from"
                    | "into"
                    | "to"
                    | "of"
                    | "in"
                    | "on"
                    | "a"
                    | "is"
                    | "github"
                    | "com"
                    | "site"
                    | "如何"
                    | "怎么"
                    | "请问"
                    | "一个"
                    | "找找"
                    | "项目"
                    | "仓库"
                    | "最新"
            )
        })
        .cloned()
        .collect();
    if filtered.is_empty() {
        terms
    } else {
        filtered
    }
}

pub(super) fn coverage(terms: &[String], text: &str) -> f64 {
    if terms.is_empty() {
        return 1.0;
    }
    let text = text.to_lowercase();
    // API 名称常以连写、空格或短横线出现（WebSearch / Web Search / web-search）。
    let compact = text.replace([' ', '-', '_'], "");
    let matched = terms
        .iter()
        .filter(|word| {
            if word.is_ascii() && word.len() <= 3 {
                text.split(|c: char| !c.is_ascii_alphanumeric())
                    .any(|s| s == *word)
            } else {
                text.contains(word.as_str()) || (word.is_ascii() && compact.contains(word.as_str()))
            }
        })
        .count();
    matched as f64 / terms.len() as f64
}

fn freshness(item: &SearchResultItem, recency: Option<Recency>) -> Option<f64> {
    let Some(range) = recency else {
        return Some(0.0);
    };
    let Some(date) = item
        .published_at
        .as_deref()
        .and_then(|s| s.get(..10))
        .and_then(|s| NaiveDate::parse_from_str(s, "%Y-%m-%d").ok())
    else {
        return Some(0.0);
    };
    let days = match range {
        Recency::Day => 1,
        Recency::Week => 7,
        Recency::Month => 31,
        Recency::Year => 366,
    };
    let age = (Utc::now().date_naive() - date).num_days();
    (age <= days).then_some(0.3)
}

pub(super) fn fuse(
    params: &SearchParams,
    batches: &[(WebSearchEngine, Vec<SearchResultItem>)],
) -> Vec<Hit> {
    let terms = keywords(&params.query);
    let mut hits: Vec<Hit> = Vec::new();
    let repo_terms = if batches.iter().any(|(e, _)| *e == WebSearchEngine::Github) {
        keywords(&developer::rewrite_github_repo_query(&params.query, true))
    } else {
        vec![]
    };
    let mut by_url = HashMap::<String, usize>::new();
    for (engine, items) in batches {
        for (idx, item) in items.iter().enumerate() {
            let Ok(url) = validate_public_http_url(&item.url) else {
                continue;
            };
            let host = url.host_str().unwrap_or_default();
            if !allows(host, params) || !url.username().is_empty() || url.password().is_some() {
                continue;
            }
            let Some(date_bonus) = freshness(item, params.recency) else {
                continue;
            };
            if matches!(
                url.path().trim_end_matches('/'),
                "/login" | "/signup" | "/signin" | "/register"
            ) && !params
                .query
                .to_ascii_lowercase()
                .contains(&url.path()[1..].to_ascii_lowercase())
                && !params.query.contains(['登', '注'])
            {
                continue;
            }
            if host == "github.com"
                && matches!(url.path().trim_end_matches('/'), "" | "/github" | "/search")
                && terms.len() > 1
            {
                continue;
            }
            let key = canonical(url.clone());
            // 归一化加权 RRF。同一个引擎对同一 URL 只投一次票。
            let weight = if matches!(
                engine,
                WebSearchEngine::Github
                    | WebSearchEngine::GithubIssues
                    | WebSearchEngine::Stackoverflow
                    | WebSearchEngine::Crates
                    | WebSearchEngine::Npm
                    | WebSearchEngine::Pypi
            ) {
                1.2
            } else {
                1.0
            };
            let vote = weight * 61.0 / (61 + idx) as f64;
            let title = coverage(&terms, &item.title);
            let text = format!("{} {} {}{}", item.title, item.snippet, host, url.path());
            let mut topic = coverage(&terms, &text);
            // 仓库介绍通常只覆盖长查询中的部分特征，兼顾原始查询和实际提交的检索词。
            if *engine == WebSearchEngine::Github && !repo_terms.is_empty() {
                topic = topic.max(0.75 * coverage(&repo_terms, &text));
            }
            if let Some(&i) = by_url.get(&key) {
                let hit = &mut hits[i];
                if !hit.sources.contains(engine) {
                    hit.sources.push(*engine);
                    hit.score += vote;
                }
                if topic > hit.coverage
                    || (topic == hit.coverage && item.snippet.len() > hit.item.snippet.len())
                {
                    hit.score += (topic - hit.coverage) * 3.0;
                    hit.coverage = topic;
                    hit.item.snippet = truncate_chars(&item.snippet, 600);
                }
                if hit.item.published_at.is_none() {
                    hit.item.published_at.clone_from(&item.published_at);
                }
                continue;
            }
            if topic == 0.0 {
                continue;
            }
            let official = host.starts_with("docs.")
                || matches!(
                    host,
                    "docs.rs"
                        | "doc.rust-lang.org"
                        | "developer.mozilla.org"
                        | "learn.microsoft.com"
                        | "pkg.go.dev"
                );
            let mut item = item.clone();
            item.source_engine = Some(engine.as_str().to_owned());
            item.title = truncate_chars(&item.title, 300);
            item.snippet = truncate_chars(&item.snippet, 600);
            by_url.insert(key, hits.len());
            hits.push(Hit {
                item,
                sources: vec![*engine],
                coverage: topic,
                score: vote + topic * 3.0 + title + date_bonus + if official { 0.35 } else { 0.0 },
            });
        }
    }
    hits.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut titles = HashSet::new();
    let mut hosts = HashMap::new();
    let mut top = Vec::new();
    for mut hit in hits {
        let url = Url::parse(&hit.item.url).expect("validated result URL");
        let host = url.host_str().unwrap_or_default().to_owned();
        let title = hit
            .item
            .title
            .split_whitespace()
            .collect::<String>()
            .to_lowercase();
        let title_len = title.chars().count();
        if (title_len >= 12 || (title_len >= 6 && title.chars().any(is_han)))
            && !titles.insert((host.clone(), title))
        {
            continue;
        }
        let count = hosts.entry(host).or_insert(0);
        *count += 1;
        // 多样性只在分数相近时起作用。不同仓库、不同包拥有独立维护者。
        if *count > 2
            && params.include_domains.len() != 1
            && !matches!(
                hit.sources[0],
                WebSearchEngine::Github
                    | WebSearchEngine::GithubIssues
                    | WebSearchEngine::Npm
                    | WebSearchEngine::Crates
            )
        {
            hit.score -= 0.35;
        }
        top.push(hit);
    }
    top.sort_by(|a, b| b.score.total_cmp(&a.score));
    top
}

pub(super) fn weak(hits: &[Hit]) -> bool {
    !hits.iter().take(3).any(|h| h.coverage >= 0.4)
}
