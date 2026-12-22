//! 仅在显式 deep 模式预读。正文复用 web_fetch 缓存及公开地址检查。
use super::*;
use futures::stream::{FuturesUnordered, StreamExt};

// 用中英文技术术语词组补足跨语言匹配，不下载模型或向第三方发送正文。
fn concepts(terms: &[String], text: &str) -> f64 {
    const GROUPS: &[&[&str]] = &[
        &["仓库", "项目", "repository", "repo", "repositories"],
        &["搜索", "检索", "search", "metasearch", "retrieval"],
        &["重排", "排序", "rank", "ranking", "rerank"],
        &["文档", "documentation", "docs", "reference"],
        &["教程", "入门", "tutorial", "guide"],
        &["并发", "并行", "concurrency", "parallel"],
        &["错误", "报错", "异常", "exception", "error", "panic"],
        &["示例", "例子", "sample", "example"],
        &["依赖", "dependency", "dependencies"],
        &["安装", "install", "installation"],
        &["开源", "open source", "open-source"],
        &["免费", "free", "keyless"],
    ];
    let text = text.to_lowercase();
    let mut relevant = 0;
    let mut matched = 0;
    for group in GROUPS {
        if terms.iter().any(|term| group.contains(&term.as_str())) {
            relevant += 1;
            if group.iter().any(|word| text.contains(word)) {
                matched += 1;
            }
        }
    }
    f64::from(matched) / f64::from(relevant.max(1))
}

fn passage(terms: &[String], body: &str) -> Option<(f64, String)> {
    let mut best = 0.0;
    let mut excerpt = String::new();
    let chars = body.chars().take(16_000).collect::<Vec<_>>();
    for chunk in chars.chunks(450) {
        let text = chunk
            .iter()
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ");
        let score = rank::coverage(terms, &text) + 0.35 * concepts(terms, &text);
        if score > best && text.chars().count() >= 20 {
            best = score;
            excerpt = text;
        }
    }
    (best > 0.0).then_some((best, excerpt))
}

pub(super) async fn enrich(
    hits: &mut [rank::Hit],
    params: &SearchParams,
    cfg: &WebSearchRuntimeConfig,
    cancel: &CancellationToken,
) {
    let terms = rank::keywords(&params.query);
    let mut pending = FuturesUnordered::new();
    for (index, hit) in hits.iter().take(3).enumerate() {
        let url = hit.item.url.clone();
        pending.push(async move {
            let page = tokio::time::timeout(
                Duration::from_secs(4),
                load_page(&url, false, cfg, cancel.clone(), Some(params)),
            )
            .await;
            (index, page)
        });
    }
    while let Some((index, result)) = pending.next().await {
        if let Ok(Ok(page)) = result {
            let hit = &mut hits[index];
            if let Some((score, text)) = passage(&terms, &page.text) {
                hit.score += score;
                let coverage = rank::coverage(&terms, &text);
                if coverage >= rank::coverage(&terms, &hit.item.snippet) {
                    hit.item.snippet = text;
                    hit.coverage = hit.coverage.max(coverage);
                }
            }
        }
    }
    for hit in hits.iter_mut() {
        hit.score += 0.5 * concepts(&terms, &format!("{} {}", hit.item.title, hit.item.snippet));
    }
    hits.sort_by(|a, b| b.score.total_cmp(&a.score));
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn extracts_the_relevant_bilingual_passage() {
        let text = format!(
            "{}Tokio concurrency guide for Rust applications",
            "a".repeat(450)
        );
        let (score, excerpt) = passage(&rank::keywords("Tokio 并发教程"), &text).unwrap();
        assert!(excerpt.starts_with("Tokio"));
        assert!(score > 0.5);
    }
}
