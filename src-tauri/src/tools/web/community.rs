//! 技术社区的公开文章搜索。只返回站内文章链接，不沿用统计参数和高亮标签。
use super::*;
use WebSearchEngine as E;

pub(super) fn site(engine: E) -> Option<&'static str> {
    match engine {
        E::Juejin => Some("juejin.cn"),
        E::Csdn => Some("csdn.net"),
        _ => None,
    }
}

pub(super) async fn search(
    engine: E,
    client: &Client,
    params: &SearchParams,
) -> Result<Vec<SearchResultItem>, String> {
    let req = match engine {
        E::Juejin => client.post("https://api.juejin.cn/search_api/v1/search").json(&json!({
            "key_word":params.query, "id_type":2, "limit":params.max_results, "cursor":"0", "sort_type":0, "search_type":0
        })),
        E::Csdn => client.get("https://so.csdn.net/api/v3/search").query(&[("q",params.query.as_str()),("t","blog"),("p","1"),("s","0")]),
        _ => return Err("Unknown community search engine".into()),
    };
    let response = req
        .header(ACCEPT, "application/json")
        .send()
        .await
        .map_err(|e| e.without_url().to_string())?;
    let (status, body) = read_bounded_text(response).await?;
    if !status.is_success() {
        return Err(format!("HTTP {status}"));
    }
    let data: Value =
        serde_json::from_str(&body).map_err(|e| format!("Invalid search response: {e}"))?;
    parse(engine, &data, params.max_results)
}

fn parse(engine: E, data: &Value, limit: usize) -> Result<Vec<SearchResultItem>, String> {
    let field = if engine == E::Juejin {
        "data"
    } else {
        "result_vos"
    };
    let rows = data[field]
        .as_array()
        .ok_or_else(|| format!("Expected `{field}` list"))?;
    Ok(rows
        .iter()
        .filter_map(|row| {
            let (url, title, summary, published_at) = match engine {
                E::Juejin => {
                    let info = &row["result_model"]["article_info"];
                    let id = info["article_id"].as_str()?;
                    if id.is_empty() || !id.bytes().all(|c| c.is_ascii_digit()) {
                        return None;
                    }
                    let date = info["ctime"]
                        .as_str()
                        .and_then(|s| s.parse().ok())
                        .and_then(|t| chrono::DateTime::from_timestamp(t, 0))
                        .map(|t| t.to_rfc3339());
                    (
                        format!("https://juejin.cn/post/{id}"),
                        &info["title"],
                        &info["brief_content"],
                        date,
                    )
                }
                E::Csdn => {
                    let mut url = validate_public_http_url(row["url"].as_str()?).ok()?;
                    if !url.host_str()?.ends_with(".csdn.net")
                        || !url.path().contains("/article/details/")
                    {
                        return None;
                    }
                    url.set_query(None);
                    (
                        url.to_string(),
                        &row["title"],
                        &row["description"],
                        row["create_time_str"].as_str().map(str::to_owned),
                    )
                }
                _ => return None,
            };
            Some(SearchResultItem {
                title: clean_html_inline(title.as_str()?),
                url,
                snippet: truncate_chars(
                    &clean_html_inline(summary.as_str().unwrap_or_default()),
                    500,
                ),
                published_at,
                source_engine: Some(engine.as_str().into()),
            })
        })
        .take(limit)
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parses_articles_and_rejects_unrelated_links() {
        let page = json!({"result_vos":[{"title":"Unrelated", "url":"https://notcsdn.net/article/details/123"},
            {"title":"<em>Rust</em> 所有权", "url":"https://blog.csdn.net/user/article/details/123?request_id=tracking"}]});
        let hits = parse(E::Csdn, &page, 3).unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].title, "Rust 所有权");
        assert_eq!(
            hits[0].url,
            "https://blog.csdn.net/user/article/details/123"
        );
        let page = json!({"data":[{"result_model":{"article_info":{"article_id":"123", "title":"Vue3 响应式原理", "ctime":"1712345678"}}}]});
        let hits = parse(E::Juejin, &page, 3).unwrap();
        assert_eq!(hits[0].url, "https://juejin.cn/post/123");
        assert!(hits[0].published_at.is_some());
    }
}
