//! 插件面板 `ui.html` 的响应头策略：按页面中静态内联脚本生成 SHA-256 白名单。
//! 使用脚本哈希而不是 nonce，无需改写已纳入摘要校验的文件内容；运行时插入的脚本、
//! 内联事件处理器、`javascript:` 与 eval 仍被 CSP 拒绝。

use std::borrow::Cow;

use base64::Engine as _;
use sha2::{Digest, Sha256};

const RAW_TEXT_ELEMENTS: &[&str] = &[
    "style", "textarea", "title", "xmp", "iframe", "noembed", "noframes", "noscript",
];

pub(crate) fn content_security_policy(html: &str) -> String {
    let normalized = normalize_html(html);
    let mut hashes: Vec<String> = Vec::new();
    for script in inline_scripts(&normalized) {
        let hash = script_hash(&script);
        if !hashes.contains(&hash) {
            hashes.push(hash);
        }
    }
    let script_src = if hashes.is_empty() {
        "'none'".to_string()
    } else {
        hashes.join(" ")
    };
    format!(
        "default-src 'none'; script-src {script_src}; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none';"
    )
}

fn script_hash(script: &str) -> String {
    let digest = Sha256::digest(script.as_bytes());
    format!(
        "'sha256-{}'",
        base64::engine::general_purpose::STANDARD.encode(digest)
    )
}

fn normalize_html(input: &str) -> Cow<'_, str> {
    let input = input.strip_prefix('\u{feff}').unwrap_or(input);
    if !input.contains('\r') {
        return Cow::Borrowed(input);
    }
    let mut out = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch == '\r' {
            if chars.peek() == Some(&'\n') {
                chars.next();
            }
            out.push('\n');
        } else {
            out.push(ch);
        }
    }
    Cow::Owned(out)
}

fn inline_scripts(html: &str) -> Vec<String> {
    let bytes = html.as_bytes();
    let mut scripts = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'<' {
            i += 1;
            continue;
        }
        if html[i..].starts_with("<!--") {
            i = skip_comment(bytes, i + 4);
            continue;
        }
        let Some(&next) = bytes.get(i + 1) else {
            break;
        };
        match next {
            b'!' | b'?' => i = skip_bogus_comment(bytes, i + 2),
            b'/' => i = skip_tag(bytes, i + 2),
            byte if byte.is_ascii_alphabetic() => {
                let name_start = i + 1;
                let mut name_end = name_start;
                while name_end < bytes.len() && !is_tag_name_end(bytes[name_end]) {
                    name_end += 1;
                }
                let name = html[name_start..name_end].to_ascii_lowercase();
                let (after_tag, has_src) = parse_tag_attributes(html, name_end);
                if name == "script" {
                    let (content_end, after_close) = scan_script_data(html, after_tag);
                    if !has_src {
                        scripts.push(html[after_tag..content_end].to_string());
                    }
                    i = after_close;
                } else if RAW_TEXT_ELEMENTS.contains(&name.as_str()) {
                    i = skip_raw_text(html, after_tag, &name);
                } else if name == "plaintext" {
                    break;
                } else {
                    i = after_tag;
                }
            }
            _ => i += 1,
        }
    }
    scripts
}

fn is_tag_name_end(byte: u8) -> bool {
    byte.is_ascii_whitespace() || matches!(byte, b'/' | b'>')
}

fn starts_with_ignore_ascii_case(html: &str, index: usize, needle: &str) -> bool {
    let bytes = html.as_bytes();
    let Some(end) = index.checked_add(needle.len()) else {
        return false;
    };
    bytes
        .get(index..end)
        .is_some_and(|value| value.eq_ignore_ascii_case(needle.as_bytes()))
}

fn skip_bogus_comment(bytes: &[u8], mut i: usize) -> usize {
    while i < bytes.len() && bytes[i] != b'>' {
        i += 1;
    }
    (i + 1).min(bytes.len())
}

fn skip_comment(bytes: &[u8], mut i: usize) -> usize {
    if bytes.get(i) == Some(&b'>') {
        return i + 1;
    }
    if bytes.get(i) == Some(&b'-') && bytes.get(i + 1) == Some(&b'>') {
        return i + 2;
    }
    while i + 2 < bytes.len() {
        if bytes[i] == b'-' && bytes[i + 1] == b'-' {
            if bytes[i + 2] == b'>' {
                return i + 3;
            }
            if bytes.get(i + 2) == Some(&b'!') && bytes.get(i + 3) == Some(&b'>') {
                return i + 4;
            }
        }
        i += 1;
    }
    bytes.len()
}

/// 跳过标签直到 `>`，忽略引号内的 `>`；返回标签后的位置。
fn skip_tag(bytes: &[u8], mut i: usize) -> usize {
    let mut quote = None;
    while i < bytes.len() {
        let byte = bytes[i];
        if let Some(open) = quote {
            if byte == open {
                quote = None;
            }
        } else if byte == b'"' || byte == b'\'' {
            quote = Some(byte);
        } else if byte == b'>' {
            return i + 1;
        }
        i += 1;
    }
    bytes.len()
}

fn parse_tag_attributes(html: &str, mut i: usize) -> (usize, bool) {
    let bytes = html.as_bytes();
    let mut has_src = false;
    while i < bytes.len() {
        loop {
            let Some(&byte) = bytes.get(i) else {
                return (bytes.len(), has_src);
            };
            if byte.is_ascii_whitespace() || byte == b'/' {
                i += 1;
                continue;
            }
            if byte == b'>' {
                return (i + 1, has_src);
            }
            break;
        }
        let name_start = i;
        while i < bytes.len() && !is_tag_name_end(bytes[i]) && bytes[i] != b'=' {
            i += 1;
        }
        if i == name_start {
            i += 1;
            continue;
        }
        if html[name_start..i].eq_ignore_ascii_case("src") {
            has_src = true;
        }
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        if bytes.get(i) != Some(&b'=') {
            continue;
        }
        i += 1;
        while bytes.get(i).is_some_and(u8::is_ascii_whitespace) {
            i += 1;
        }
        match bytes.get(i) {
            Some(&quote @ (b'"' | b'\'')) => {
                i += 1;
                while i < bytes.len() && bytes[i] != quote {
                    i += 1;
                }
                if i < bytes.len() {
                    i += 1;
                }
            }
            Some(_) => {
                while i < bytes.len() && !bytes[i].is_ascii_whitespace() && bytes[i] != b'>' {
                    i += 1;
                }
            }
            None => break,
        }
    }
    (bytes.len(), has_src)
}

fn skip_raw_text(html: &str, start: usize, name: &str) -> usize {
    let bytes = html.as_bytes();
    let mut i = start;
    while i < bytes.len() {
        if bytes[i] == b'<' && bytes.get(i + 1) == Some(&b'/') {
            let name_start = i + 2;
            if let Some(name_end) = name_start.checked_add(name.len()) {
                if name_end <= bytes.len()
                    && bytes[name_start..name_end].eq_ignore_ascii_case(name.as_bytes())
                    && (name_end == bytes.len() || is_tag_name_end(bytes[name_end]))
                {
                    return skip_tag(bytes, name_end);
                }
            }
        }
        i += 1;
    }
    bytes.len()
}

/// 按 HTML 脚本数据状态查找 `</script>`，正确处理注释式转义与嵌套 `<script>`。
/// 返回脚本内容结束位置和闭合标签之后的位置。
fn scan_script_data(html: &str, start: usize) -> (usize, usize) {
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum Mode {
        Data,
        Escaped,
        DoubleEscaped,
    }

    let bytes = html.as_bytes();
    let len = bytes.len();
    let mut mode = Mode::Data;
    let mut i = start;
    while i < len {
        if mode != Mode::Data
            && bytes[i] == b'-'
            && bytes.get(i + 1) == Some(&b'-')
            && bytes.get(i + 2) == Some(&b'>')
        {
            mode = Mode::Data;
            i += 3;
            continue;
        }
        if bytes[i] == b'<' {
            if mode == Mode::Data
                && bytes.get(i + 1) == Some(&b'!')
                && bytes.get(i + 2) == Some(&b'-')
                && bytes.get(i + 3) == Some(&b'-')
            {
                mode = Mode::Escaped;
                i += 4;
                continue;
            }
            if bytes.get(i + 1) == Some(&b'/')
                && starts_with_ignore_ascii_case(html, i + 2, "script")
            {
                let name_end = i + 2 + "script".len();
                if name_end == len || bytes.get(name_end).is_some_and(|&b| is_tag_name_end(b)) {
                    if mode == Mode::DoubleEscaped {
                        mode = Mode::Escaped;
                        i = name_end;
                        continue;
                    }
                    return (i, skip_tag(bytes, name_end));
                }
            }
            if mode == Mode::Escaped && starts_with_ignore_ascii_case(html, i + 1, "script") {
                let name_end = i + 1 + "script".len();
                if name_end == len || bytes.get(name_end).is_some_and(|&b| is_tag_name_end(b)) {
                    mode = Mode::DoubleEscaped;
                    i = name_end;
                    continue;
                }
            }
        }
        i += 1;
    }
    (len, len)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn script_src(policy: &str) -> &str {
        policy
            .split("; ")
            .find_map(|directive| directive.strip_prefix("script-src "))
            .expect("script-src directive")
    }

    #[test]
    fn builtin_plugin_ui_scripts_are_allowlisted_by_hash() {
        for html in [
            include_str!("../../../plugins/progress-rules/ui.html"),
            include_str!("../../../plugins/instructions/ui.html"),
        ] {
            let start = html.find("<script>").expect("script start") + "<script>".len();
            let end = html.rfind("</script>").expect("script end");
            let policy = content_security_policy(html);
            let script = html[start..end].replace("\r\n", "\n");
            assert_eq!(script_src(&policy), script_hash(&script));
            assert!(!policy.contains("script-src 'unsafe-inline'"));
            assert!(policy.contains("style-src 'unsafe-inline'"));
            assert!(policy.contains("connect-src 'none'"));
        }
    }

    #[test]
    fn inline_scripts_are_hashed_and_non_scripts_are_skipped() {
        let html = r#"<!doctype html>
<!-- <script>hidden()</script> -->
<style>/* <script>nope()</script> */</style>
<textarea><script>alsoNope()</script></textarea>
<button onclick="blocked()">x</button>
<script>first()</script>
<SCRIPT type="module" data-note="a > b">second()</SCRIPT >
<script src="https://example.com/a.js">externalIgnored()</script>
<script>first()</script>
"#;
        let policy = content_security_policy(html);
        assert_eq!(
            script_src(&policy),
            format!("{} {}", script_hash("first()"), script_hash("second()"))
        );
    }

    #[test]
    fn script_content_hash_follows_html_newline_normalization() {
        let lf = "<script>\nconst a = 1;\n</script>";
        let crlf = "\u{feff}<script>\r\nconst a = 1;\r\n</script>";
        assert_eq!(
            script_src(&content_security_policy(lf)),
            script_hash("\nconst a = 1;\n")
        );
        assert_eq!(content_security_policy(lf), content_security_policy(crlf));
    }

    #[test]
    fn script_entities_are_not_decoded_for_hashing() {
        let policy = content_security_policy("<script>a &amp;&amp; b</script>");
        assert_eq!(script_src(&policy), script_hash("a &amp;&amp; b"));
    }

    #[test]
    fn escaped_script_nesting_matches_browser_end_tag_rules() {
        let html = "<script><!-- <script> nested() </script> still() </script>";
        let expected = "<!-- <script> nested() </script> still() ";
        assert_eq!(
            script_src(&content_security_policy(html)),
            script_hash(expected)
        );
    }

    #[test]
    fn pages_without_inline_scripts_allow_no_scripts() {
        let policy = content_security_policy("<button onclick=\"blocked()\">x</button>");
        assert_eq!(
            policy,
            "default-src 'none'; script-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; connect-src 'none';"
        );
    }

    #[test]
    fn script_hash_uses_standard_base64_sha256() {
        assert_eq!(
            script_hash(""),
            "'sha256-47DEQpj8HBSa+/TImW+5JCeuQeRkm5NMpJWZG3hSuFU='"
        );
    }
}
