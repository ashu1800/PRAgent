use super::{Error, Result};
use crate::tools::truncate_utf8_prefix;
use rusqlite::{params, Connection};
use serde_json::Value;
use std::fmt::Write;

const LIMIT: usize = 16 * 1024;
const BODY_LIMIT: usize = LIMIT - 240;

pub(super) struct Request<'a> {
    pub id: Option<&'a str>,
    query: Option<&'a str>,
    literal: bool,
    offset: usize,
    column: usize,
    limit: usize,
    context: usize,
}

impl<'a> Request<'a> {
    pub(super) fn parse(args: &'a Value) -> Result<Self> {
        if args.as_object().is_none_or(|map| {
            map.keys().any(|key| {
                !matches!(
                    key.as_str(),
                    "query" | "result_id" | "offset" | "limit" | "context" | "column" | "literal"
                )
            })
        }) {
            return Err(Error::Invalid(
                "Expected query, literal, result_id, offset, column, limit or context.",
            ));
        }
        let string = |key: &str| -> Result<Option<&'a str>> {
            match &args[key] {
                Value::Null => Ok(None),
                Value::String(s) if s.len() <= 512 && !s.contains(['\0', '\r', '\n']) => {
                    Ok((!s.trim().is_empty()).then_some(s))
                }
                _ => Err(Error::Invalid(
                    "Pass single-line text up to 512 bytes for query and result_id.",
                )),
            }
        };
        let number = |key: &str, default: usize, min: u64, max: u64| -> Result<usize> {
            if args[key].is_null() {
                return Ok(default);
            }
            args[key]
                .as_u64()
                .filter(|v| (min..=max).contains(v))
                .map(|v| v as usize)
                .ok_or(Error::Invalid(
                    "Use positive integer offset and column, limit 1..100 and context 0..10.",
                ))
        };
        let id = string("result_id")?;
        let query = string("query")?;
        if id.is_none() && query.is_none() {
            return Err(Error::Invalid(
                "Pass query to search or result_id to read a saved result.",
            ));
        }
        let column = number("column", 1, 1, u32::MAX.into())?;
        if query.is_some() && column != 1 {
            return Err(Error::Invalid(
                "column only applies to reading a result without a query.",
            ));
        }
        let literal = match args["literal"] {
            Value::Null => false,
            Value::Bool(value) if query.is_some() => value,
            _ => return Err(Error::Invalid("Use a boolean literal flag with a query.")),
        };
        Ok(Self {
            id,
            query,
            literal,
            column,
            offset: number("offset", 1, 1, u32::MAX.into())?,
            limit: number("limit", 20, 1, 100)?,
            context: number("context", 1, 0, 10)?,
        })
    }

    pub(super) fn run(&self, db: &Connection) -> Result<String> {
        match self.query {
            Some(query) => self.find(db, query),
            None => self.page(db),
        }
    }

    fn page(&self, db: &Connection) -> Result<String> {
        let (seq, id, tool, lines): (i64, String, String, usize) =
            db.query_row("SELECT seq,id,tool,lines FROM visible", [], |r| {
                Ok((
                    r.get(0)?,
                    r.get(1)?,
                    r.get(2)?,
                    r.get::<_, u32>(3)? as usize,
                ))
            })?;
        if self.offset > lines {
            return Err(Error::Invalid("Offset is beyond the saved output."));
        }
        let last = lines.min(self.offset.saturating_add(self.limit - 1));
        let mut out = format!("[{id} {tool}, {lines} lines]\n");
        let mut next = self.offset;
        let mut column = self.column;
        visit(db, seq, self.offset, last, |n, line| {
            let byte = if column == 1 {
                0
            } else {
                line.char_indices()
                    .nth(column - 1)
                    .map(|(i, _)| i)
                    .ok_or(Error::Invalid("Column is beyond the end of this line."))?
            };
            let prefix = format!("{n}| ");
            let budget = BODY_LIMIT.saturating_sub(out.len() + prefix.len() + 1);
            if budget < 4 {
                return Ok(false);
            }
            let text = &line[byte..];
            let shown = truncate_utf8_prefix(text, budget);
            let _ = writeln!(out, "{prefix}{shown}");
            if shown.len() < text.len() {
                column += shown.chars().count();
                return Ok(false);
            }
            column = 1;
            next = n + 1;
            Ok(true)
        })?;
        if next <= lines {
            let _ = write!(
                out,
                "[More: context_search with result_id=\"{id}\", offset={next}, column={column}]"
            );
        } else {
            out.push_str("[End of result]");
        }
        Ok(out)
    }

    fn find(&self, db: &Connection, query: &str) -> Result<String> {
        // FTS5 trigram indexes substrings in identifiers and Chinese words. A
        // 1–2 character query cannot produce a trigram, so scan the scoped rows.
        // Quoting every term keeps punctuation and FTS operators literal.
        let words: Vec<_> = if self.literal {
            vec![query]
        } else {
            query.split_whitespace().collect()
        };
        if words.len() > 8 {
            return Err(Error::Invalid(
                "Use up to 8 terms or literal=true for an exact phrase.",
            ));
        }
        let terms = words
            .iter()
            .filter(|s| s.chars().count() >= 3)
            .map(|s| format!("\"{}\"", s.replace('"', "\"\"")))
            .collect::<Vec<_>>()
            .join(" AND ");
        let needles: Vec<_> = words
            .iter()
            .map(|word| {
                regex::RegexBuilder::new(&regex::escape(word))
                    .case_insensitive(!self.literal)
                    .build()
                    .map_err(|_| Error::Invalid("Invalid query text."))
            })
            .collect::<Result<_>>()?;
        // Stream newest snapshots in stable line order. Sorting the bodies by
        // global BM25 rank would buffer large outputs and let other sessions
        // affect both the score and the position of a paged hit.
        let sql = "SELECT v.seq,v.id,v.tool,v.lines,c.first_line,c.body
                   FROM visible v CROSS JOIN chunks c INDEXED BY by_line
                   WHERE c.result=v.seq";
        let filter = if terms.is_empty() {
            ""
        } else {
            " AND c.rowid IN (SELECT rowid FROM words WHERE words MATCH ?1)"
        };
        let mut stmt = db.prepare(&format!("{sql}{filter} ORDER BY v.seq DESC,c.last_line"))?;
        let mut rows = if terms.is_empty() {
            stmt.query([])?
        } else {
            stmt.query([terms])?
        };
        let mut out = String::new();
        let mut count = 0;
        let mut shown = 0;
        while let Some(row) = rows.next()? {
            let seq: i64 = row.get(0)?;
            let id: String = row.get(1)?;
            let tool: String = row.get(2)?;
            let lines = row.get::<_, u32>(3)? as usize;
            let first = row.get::<_, u32>(4)? as usize;
            let body: String = row.get(5)?;
            for (idx, line) in body.lines().enumerate() {
                let Some(hit) = needles[0].find(line) else {
                    continue;
                };
                if !needles[1..].iter().all(|word| word.is_match(line)) {
                    continue;
                }
                count += 1;
                if count < self.offset {
                    continue;
                }
                if shown == self.limit || out.len() >= BODY_LIMIT {
                    break;
                }
                let n = first + idx;
                let mut item = format!("[{id} {tool}, line {n}]\n");
                visit(
                    db,
                    seq,
                    n.saturating_sub(self.context).max(1),
                    n.saturating_add(self.context).min(lines),
                    |num, source| {
                        let excerpt = if num == n {
                            // Always show the match, including when it is in the
                            // middle of a single multi-megabyte JSON line.
                            let at = source.floor_char_boundary(hit.start().saturating_sub(220));
                            let prefix = if at > 0 { "…" } else { "" };
                            let s = truncate_utf8_prefix(&source[at..], 1024);
                            format!(
                                "{prefix}{s}{}",
                                if at + s.len() < source.len() {
                                    "…"
                                } else {
                                    ""
                                }
                            )
                        } else {
                            let s = truncate_utf8_prefix(source, 420);
                            format!("{s}{}", if s.len() < source.len() { "…" } else { "" })
                        };
                        let _ = writeln!(item, "{num}| {excerpt}");
                        Ok(true)
                    },
                )?;
                if out.len() + item.len() > BODY_LIMIT {
                    break;
                }
                shown += 1;
                out.push_str(&item);
            }
            if count >= self.offset + shown {
                break;
            }
        }
        if count == 0 {
            return Ok("No matching lines in the saved results.".into());
        }
        if shown == 0 {
            return Err(Error::Invalid("Offset is beyond the matching lines."));
        }
        if count >= self.offset + shown {
            let _ = write!(
                out,
                "[More matches: repeat this query with offset={}]",
                self.offset + shown
            );
        }
        Ok(out)
    }
}

/// Iterate a bounded range without loading the entire snapshot into memory.
fn visit(
    db: &Connection,
    seq: i64,
    first: usize,
    last: usize,
    mut line: impl FnMut(usize, &str) -> Result<bool>,
) -> Result<()> {
    let mut stmt=db.prepare_cached("SELECT first_line,body FROM chunks WHERE result=? AND last_line>=? AND first_line<=? ORDER BY last_line")?;
    let mut rows = stmt.query(params![seq, first as i64, last as i64])?;
    while let Some(row) = rows.next()? {
        let start = row.get::<_, u32>(0)? as usize;
        let body: String = row.get(1)?;
        for (i, text) in body.lines().enumerate() {
            let n = start + i;
            if n >= first && (n > last || !line(n, text)?) {
                return Ok(());
            }
        }
    }
    Ok(())
}
