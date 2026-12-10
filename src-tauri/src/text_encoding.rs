//! Lenient text decoding for files that are not strict UTF-8.
//!
//! Source files and logs produced on Chinese Windows are frequently encoded as
//! GB18030 (a superset of GBK/GB2312) and may lack a byte-order mark. UTF-16 is
//! also common for files saved by "Unicode" text editors. This module decodes
//! those where safe and reports a binary verdict otherwise, so tools such as
//! `read` and `grep` do not reject readable text just because it is not UTF-8.

use std::borrow::Cow;

use encoding_rs::{Encoding, GB18030, UTF_16BE, UTF_16LE, UTF_8, WINDOWS_1252};

/// A successfully decoded text payload.
pub struct DecodedText {
    pub text: String,
    /// Canonical encoding label, e.g. `utf-8`, `utf-16le`, `gb18030`.
    pub encoding: &'static str,
    /// True when some byte sequences could not be represented and were
    /// replaced with U+FFFD.
    pub had_errors: bool,
}

impl DecodedText {
    pub fn is_utf8(&self) -> bool {
        self.encoding == "utf-8"
    }
}

const UTF8_BOM: &[u8] = &[0xEF, 0xBB, 0xBF];
const UTF16LE_BOM: &[u8] = &[0xFF, 0xFE];
const UTF16BE_BOM: &[u8] = &[0xFE, 0xFF];

/// Public BOM byte constants for tools that need to write or sniff encodings.
pub const UTF8_BOM_BYTES: &[u8] = UTF8_BOM;
pub const UTF16LE_BOM_BYTES: &[u8] = UTF16LE_BOM;
pub const UTF16BE_BOM_BYTES: &[u8] = UTF16BE_BOM;

/// Decode bytes as text, or return `None` when the content looks binary.
///
/// Order of attempts:
/// 1. Explicit BOMs (UTF-8, UTF-16LE, UTF-16BE).
/// 2. Strict UTF-8.
/// 3. BOM-less UTF-16 sniffing (NUL-byte parity heuristic).
/// 4. Binary rejection (NUL bytes / excessive control bytes).
/// 5. GB18030 when the result is nearly clean, otherwise Windows-1252.
pub fn decode_text(bytes: &[u8]) -> Option<DecodedText> {
    if bytes.is_empty() {
        return Some(DecodedText {
            text: String::new(),
            encoding: "utf-8",
            had_errors: false,
        });
    }

    if let Some(rest) = bytes.strip_prefix(UTF8_BOM) {
        return Some(decode_with(UTF_8, rest, "utf-8"));
    }
    if let Some(rest) = bytes.strip_prefix(UTF16LE_BOM) {
        return Some(decode_with(UTF_16LE, rest, "utf-16le"));
    }
    if let Some(rest) = bytes.strip_prefix(UTF16BE_BOM) {
        return Some(decode_with(UTF_16BE, rest, "utf-16be"));
    }

    // UTF-16 text is byte sequences of ASCII plus NUL high bytes, which is also
    // valid (if NUL-riddled) UTF-8, so sniff it before the strict UTF-8 path.
    if bytes.contains(&0) {
        if let Some((encoding, label)) = sniff_bomless_utf16(bytes) {
            return Some(decode_with(encoding, bytes, label));
        }
    }

    if let Ok(s) = std::str::from_utf8(bytes) {
        return Some(DecodedText {
            text: s.to_string(),
            encoding: "utf-8",
            had_errors: false,
        });
    }

    if looks_binary(bytes) {
        return None;
    }

    // GB18030 is the Windows default code page for Simplified Chinese and a
    // superset of GBK, so it covers the overwhelming majority of these files.
    let (text, had_errors) = GB18030.decode_without_bom_handling(bytes);
    if !had_errors || replacement_ratio(&text) <= 0.001 {
        return Some(DecodedText {
            text: text.into_owned(),
            encoding: "gb18030",
            had_errors,
        });
    }

    // Legacy single-byte text (e.g. Latin-1/CP1252) decodes losslessly here.
    let (latin, _) = WINDOWS_1252.decode_without_bom_handling(bytes);
    Some(DecodedText {
        text: latin.into_owned(),
        encoding: "windows-1252",
        had_errors: false,
    })
}

/// Decode a single line, borrowing when it is already valid UTF-8.
///
/// Used by line-oriented tools (`grep`) so legacy-encoded files still match.
pub fn decode_line(bytes: &[u8]) -> Cow<'_, str> {
    // UTF-16LE/BE bytes are also valid UTF-8 (they are full of NUL bytes), so the
    // borrow shortcut below would return the raw code units. Decode those first.
    if bytes.starts_with(UTF16LE_BOM)
        || bytes.starts_with(UTF16BE_BOM)
        || (bytes.contains(&0) && sniff_bomless_utf16(bytes).is_some())
    {
        return match decode_text(bytes) {
            Some(decoded) => Cow::Owned(decoded.text),
            None => String::from_utf8_lossy(bytes),
        };
    }
    if let Ok(s) = std::str::from_utf8(bytes) {
        return Cow::Borrowed(s);
    }
    match decode_text(bytes) {
        Some(decoded) => Cow::Owned(decoded.text),
        None => String::from_utf8_lossy(bytes),
    }
}

fn decode_with(encoding: &'static Encoding, bytes: &[u8], label: &'static str) -> DecodedText {
    let (text, had_errors) = encoding.decode_without_bom_handling(bytes);
    DecodedText {
        text: text.into_owned(),
        encoding: label,
        had_errors,
    }
}

fn replacement_ratio(text: &str) -> f64 {
    let total = text.chars().count();
    if total == 0 {
        return 0.0;
    }
    let bad = text.chars().filter(|&c| c == '\u{FFFD}').count();
    bad as f64 / total as f64
}

/// Heuristic for UTF-16 text without a BOM: ASCII characters leave a NUL in the
/// high byte, so one parity of the byte stream is NUL-heavy.
fn sniff_bomless_utf16(bytes: &[u8]) -> Option<(&'static Encoding, &'static str)> {
    let sample_len = (bytes.len().min(4096)) & !1;
    if sample_len == 0 {
        return None;
    }
    let sample = &bytes[..sample_len];
    let mut zero_even = 0usize;
    let mut zero_odd = 0usize;
    for (i, &b) in sample.iter().enumerate() {
        if b == 0 {
            if i % 2 == 0 {
                zero_even += 1;
            } else {
                zero_odd += 1;
            }
        }
    }
    // ASCII text leaves a NUL in one parity for nearly every code unit, but CJK
    // text only leaves NULs for newlines/spaces (often <1%). Requiring both a
    // nonzero NUL count and a near-zero opposite parity keeps binary blobs out
    // while recognizing common CJK logs.
    let (encoding, label, zeros, opposite) = if zero_odd >= 2 && zero_even * 2 <= zero_odd {
        (UTF_16LE, "utf-16le", zero_odd, zero_even)
    } else if zero_even >= 2 && zero_odd * 2 <= zero_even {
        (UTF_16BE, "utf-16be", zero_even, zero_odd)
    } else {
        return None;
    };
    if opposite * 2 > zeros {
        return None;
    }
    let (text, had_errors) = encoding.decode_without_bom_handling(sample);
    if had_errors {
        return None;
    }
    let chars = text.chars().count();
    if chars == 0 {
        return None;
    }
    let controls = text
        .chars()
        .filter(|&c| c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\u{c}'))
        .count();
    if controls * 100 > chars {
        return None;
    }
    Some((encoding, label))
}

/// Conservative binary check: NUL bytes are a strong signal, and a text file
/// should keep control characters (other than tab/newline/CR/form-feed) rare.
pub fn looks_binary(bytes: &[u8]) -> bool {
    if bytes.contains(&0) {
        return true;
    }
    let sample = &bytes[..bytes.len().min(8192)];
    let suspicious = sample
        .iter()
        .filter(|&&b| b < 0x20 && !matches!(b, b'\t' | b'\n' | b'\r' | 0x0c | 0x1b))
        .count();
    suspicious * 100 > sample.len() * 2
}

/// Binary file sniff suitable for line-oriented search (`grep`): accepts explicit UTF-16 BOM
/// or BOM-less UTF-16 text, while rejecting NUL-heavy or control-byte-heavy random binary blobs.
pub fn is_likely_binary_sample(bytes: &[u8]) -> bool {
    if bytes.starts_with(UTF16LE_BOM) || bytes.starts_with(UTF16BE_BOM) {
        return false;
    }
    if bytes.contains(&0) && sniff_bomless_utf16(bytes).is_some() {
        return false;
    }
    looks_binary(bytes)
}

/// True when the sample decodes as UTF-16 (explicit BOM or a convincing BOM-less
/// sniff). Line-oriented tools such as `grep` use this to switch to whole-file
/// decoding so line splitting agrees with `read`.
pub fn is_utf16_sample(bytes: &[u8]) -> bool {
    matches!(
        decode_text(bytes),
        Some(decoded) if decoded.encoding == "utf-16le" || decoded.encoding == "utf-16be"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_gbk_chinese_text() {
        // "保存注册数量失败" in GBK/GB18030.
        let bytes = [
            0xB1, 0xA3, 0xB4, 0xE6, 0xD7, 0xA2, 0xB2, 0xE1, 0xCA, 0xFD, 0xC1, 0xBF, 0xCA, 0xA7,
            0xB0, 0xDC,
        ];
        let decoded = decode_text(&bytes).expect("gbk text should decode");
        assert_eq!(decoded.text, "保存注册数量失败");
        assert_eq!(decoded.encoding, "gb18030");
        assert!(!decoded.had_errors);
    }

    #[test]
    fn prefers_utf8_without_extra_work() {
        let decoded = decode_text("中文 content".as_bytes()).unwrap();
        assert_eq!(decoded.encoding, "utf-8");
        assert_eq!(decoded.text, "中文 content");
    }

    #[test]
    fn strips_utf8_bom() {
        let mut bytes = UTF8_BOM.to_vec();
        bytes.extend_from_slice("hello".as_bytes());
        let decoded = decode_text(&bytes).unwrap();
        assert_eq!(decoded.text, "hello");
        assert_eq!(decoded.encoding, "utf-8");
    }

    #[test]
    fn decodes_utf16_with_and_without_bom() {
        let mut le = UTF16LE_BOM.to_vec();
        for unit in "log 日志".encode_utf16() {
            le.extend_from_slice(&unit.to_le_bytes());
        }
        let decoded = decode_text(&le).unwrap();
        assert_eq!(decoded.text, "log 日志");
        assert_eq!(decoded.encoding, "utf-16le");

        let mut be: Vec<u8> = Vec::new();
        for unit in "log 日志".encode_utf16() {
            be.extend_from_slice(&unit.to_be_bytes());
        }
        let decoded = decode_text(&be).unwrap();
        assert_eq!(decoded.text, "log 日志");
        assert_eq!(decoded.encoding, "utf-16be");
    }

    #[test]
    fn falls_back_to_windows_1252_for_latin1_text() {
        let bytes = b"caf\xE9";
        let decoded = decode_text(bytes).unwrap();
        assert_eq!(decoded.text, "café");
        assert_eq!(decoded.encoding, "windows-1252");
    }

    #[test]
    fn rejects_binary_payloads() {
        let png = [
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
            b'D', b'R',
        ];
        assert!(decode_text(&png).is_none());
    }

    #[test]
    fn decode_line_borrows_valid_utf8() {
        let line = "plain ascii".as_bytes();
        assert!(matches!(decode_line(line), Cow::Borrowed("plain ascii")));
    }

    #[test]
    fn decode_line_handles_gbk_and_utf16_bytes() {
        let gbk_line = [0xD6, 0xD0, 0xCE, 0xC4]; // "中文" in GBK/GB18030
        assert_eq!(decode_line(&gbk_line), "中文");

        let mut utf16_line = Vec::new();
        for unit in "needle".encode_utf16() {
            utf16_line.extend_from_slice(&unit.to_le_bytes());
        }
        assert_eq!(decode_line(&utf16_line), "needle");
    }

    #[test]
    fn utf16_sample_detection_agrees_with_decode_text() {
        let mut le = UTF16LE_BOM.to_vec();
        for unit in "needle 日志".encode_utf16() {
            le.extend_from_slice(&unit.to_le_bytes());
        }
        assert!(is_utf16_sample(&le));

        // BOM-less UTF-16BE: NUL-parity sniff must still detect it.
        let mut be: Vec<u8> = Vec::new();
        for unit in "needle 日志".encode_utf16() {
            be.extend_from_slice(&unit.to_be_bytes());
        }
        assert!(is_utf16_sample(&be));

        assert!(!is_utf16_sample(b"plain utf-8 text"));

        let png = [
            0x89, b'P', b'N', b'G', 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, b'I', b'H',
            b'D', b'R',
        ];
        assert!(!is_utf16_sample(&png));
    }

    #[test]
    fn bommless_cjk_utf16_log_is_detected() {
        let mut le = Vec::new();
        for unit in "中文日志\n第二行\n".encode_utf16() {
            le.extend_from_slice(&unit.to_le_bytes());
        }
        assert!(is_utf16_sample(&le));
        assert_eq!(
            decode_text(&le).map(|decoded| decoded.text).as_deref(),
            Some("中文日志\n第二行\n")
        );
    }
}
