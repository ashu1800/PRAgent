//! `cua.getApp` 的窗口匹配。令牌直接复核；查名称、PID 时不能用半份列表证明唯一。
use serde_json::{json, Value};

const INVALID: &str = "INVALID_WINDOW: pass a window token, non-empty title/process, positive PID or {pid, title, process}";

enum Filter {
    Name(String),
    Fields {
        pid: Option<u32>,
        title: Option<String>,
        process: Option<String>,
    },
}

fn term(value: &Value) -> Result<String, String> {
    value
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_lowercase)
        .ok_or_else(|| INVALID.into())
}

fn pid(value: &Value) -> Result<u32, String> {
    value
        .as_u64()
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v > 0)
        .ok_or_else(|| INVALID.into())
}

fn stem(name: &str) -> &str {
    if cfg!(windows) {
        name.strip_suffix(".exe").unwrap_or(name)
    } else {
        name
    }
}

impl Filter {
    fn parse(value: &Value) -> Result<Self, String> {
        if value.is_string() {
            let name = term(value)?;
            if stem(&name).is_empty() {
                return Err(INVALID.into());
            }
            return Ok(Self::Name(name));
        }
        let pid = if value.is_number() {
            Some(pid(value)?)
        } else {
            value.get("pid").map(pid).transpose()?
        };
        let title = value.get("title").map(term).transpose()?;
        let process = value.get("process").map(term).transpose()?;
        if pid.is_none() && title.is_none() && process.is_none() {
            return Err(INVALID.into());
        }
        Ok(Self::Fields {
            pid,
            title,
            process,
        })
    }

    // 保留名称查询的优先级：完整标题 > 完整进程名 > 包含匹配。组合条件必须全部成立。
    fn rank(&self, row: &Value) -> u8 {
        let title = row["title"].as_str().unwrap_or_default().to_lowercase();
        let process = row["process"].as_str().unwrap_or_default().to_lowercase();
        match self {
            Self::Name(q) if title == *q => 3,
            Self::Name(q) if process == *q || stem(&process) == stem(q) => 2,
            Self::Name(q) => u8::from(title.contains(q) || process.contains(stem(q))),
            Self::Fields {
                pid,
                title: t,
                process: p,
            } => u8::from(
                pid.is_none_or(|v| row["pid"].as_u64() == Some(u64::from(v)))
                    && t.as_ref().is_none_or(|s| title.contains(s))
                    && p.as_ref().is_none_or(|s| process.contains(s)),
            ),
        }
    }
}

pub(in crate::tools::computer) fn resolve<T>(
    identifier: &Value,
    list: impl FnOnce() -> Result<(Vec<Value>, usize), String>,
    get: impl FnOnce(&str) -> Result<T, String>,
) -> Result<T, String> {
    if let Some(token) = identifier.get("window") {
        return get(token
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .ok_or(INVALID)?);
    }
    if let Some(token) = identifier.as_str().map(str::trim) {
        if uuid::Uuid::try_parse(token).is_ok() {
            return get(token);
        }
    }
    let filter = Filter::parse(identifier)?;
    let (rows, total) = list()?;
    if rows.len() != total {
        return Err(
            "INCOMPLETE_WINDOW_LIST: pass the exact window token from cua.listWindows()".into(),
        );
    }
    let mut best = 0;
    let mut hits = Vec::new();
    for row in &rows {
        let score = filter.rank(row);
        if score > best {
            best = score;
            hits.clear();
        }
        if score > 0 && score == best {
            hits.push(row);
        }
    }
    match hits.as_slice() {
        [] => Err(
            "No matching running window found. Call cua.listWindows() or cua.launchApp().".into(),
        ),
        [row] => get(row["window"].as_str().ok_or(INVALID)?),
        _ => {
            let candidates: Vec<Value> = hits.iter().take(8).map(|r| json!({
                "window":r["window"], "pid":r["pid"], "process":r["process"], "title":r["title"], "foreground":r["foreground"]
            })).collect();
            Err(format!(
                "AMBIGUOUS_WINDOW: {} matching windows; pass an exact token. Candidates: {}",
                hits.len(),
                Value::Array(candidates)
            ))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn explicit_tokens_never_enumerate_or_fall_back_to_titles() {
        let id = uuid::Uuid::new_v4().to_string();
        for value in [json!(&id), json!({"window":id})] {
            let result = resolve(
                &value,
                || panic!("must not enumerate"),
                |tok| {
                    assert_eq!(tok, id);
                    Err::<(), _>("expired".to_string())
                },
            );
            assert_eq!(result.unwrap_err(), "expired");
        }
        for bad in [
            json!({}),
            json!(0),
            json!(-1),
            json!({"pid":4294967297u64}),
            json!({"pid":"5"}),
            json!({"process":"  "}),
            json!({"window":false}),
            json!({"title":null,"pid":10}),
        ] {
            assert!(resolve::<()>(&bad, || panic!(), |_| panic!())
                .unwrap_err()
                .starts_with("INVALID_WINDOW"));
        }
    }

    #[test]
    fn window_selection_is_unique_and_uses_all_fields() {
        let rows = vec![
            json!({"window":"a","pid":12,"title":"新文档","process":"Writer"}),
            json!({"window":"b","pid":12,"title":"日报","process":"Writer"}),
            json!({"window":"c","pid":23,"title":"日报 - 预览","process":"Viewer"}),
        ];
        let find = |v: Value| resolve(&v, || Ok((rows.clone(), 3)), |s| Ok(s.to_string()));
        for ambiguous in [
            json!(12),
            json!({"pid":12}),
            json!("WRITER"),
            json!({"title":"日报"}),
        ] {
            assert!(find(ambiguous).unwrap_err().starts_with("AMBIGUOUS_WINDOW"));
        }
        assert_eq!(
            find(json!({"pid":12,"process":"writ","title":"日报"})).unwrap(),
            "b"
        );
        assert!(find(json!({"pid":12,"title":"预览"})).is_err());
        assert_eq!(find(json!("日报")).unwrap(), "b");
        assert_eq!(find(json!(23)).unwrap(), "c");
        assert!(resolve::<()>(&json!(23), || Ok((rows, 4)), |_| panic!())
            .unwrap_err()
            .starts_with("INCOMPLETE_WINDOW_LIST"));
    }
}
