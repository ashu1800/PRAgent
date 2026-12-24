//! Pure-Rust PDF text extraction for the `read` tool.
//!
//! Extraction is deliberately defensive: PDFs are untrusted input and the parser stack behind
//! `pdf-extract`/`lopdf` contains `unwrap`/`expect` calls on malformed files. Every page is
//! therefore extracted inside `catch_unwind`, output is bounded both per page and overall, and
//! the whole operation has a wall-clock budget checked between pages.

use std::fmt;
use std::io::{self, Read, Write};
use std::panic::{catch_unwind, AssertUnwindSafe};
use std::path::Path;
use std::time::{Duration, Instant};

use flate2::read::{DeflateDecoder, ZlibDecoder};
use pdf_extract::{output_doc_page, ConvertToFmt, Document, PlainTextOutput};
use weezl::{decode::Decoder as LzwDecoder, BitOrder};

/// Maximum number of PDF pages that are extracted per `read` call.
pub const MAX_PDF_PAGES: usize = 200;
/// Maximum size of the extracted text for a single page (bounds memory for huge content streams).
pub const MAX_PDF_PAGE_BYTES: usize = 1024 * 1024;
/// Maximum size of the extracted text for the whole document.
pub const MAX_PDF_TEXT_BYTES: usize = 8 * 1024 * 1024;
/// Wall-clock budget for extraction, checked between pages.
pub const PDF_EXTRACT_TIMEOUT: Duration = Duration::from_secs(20);
/// The PDF header may be preceded by up to 1024 bytes of junk according to common readers.
const PDF_HEADER_SEARCH_WINDOW: usize = 1024;
/// Upper bound on the decompressed bytes of any single PDF stream.
const MAX_PDF_STREAM_DECOMPRESSED_BYTES: usize = 32 * 1024 * 1024;
/// Upper bound on the PNG predictor row size lopdf allocates while decoding a stream.
const MAX_PDF_PREDICTOR_ROW_BYTES: usize = 8 * 1024 * 1024;
/// Upper bound on the sum of decompressed stream sizes across the document.
const MAX_PDF_TOTAL_DECOMPRESSED_BYTES: usize = 128 * 1024 * 1024;
/// Dictionary lookback when locating a stream's `<< ... >>` block.
const MAX_PDF_STREAM_DICT_LOOKBACK: usize = 64 * 1024;

/// Extracted PDF text plus metadata for pagination notes/details.
#[derive(Debug, Default)]
pub struct PdfExtraction {
    /// Text formatted with a `--- page N ---` marker before each page that yielded text.
    pub text: String,
    /// Total number of pages declared by the document's page tree.
    pub total_pages: usize,
    /// Number of pages that were parsed without an error or panic.
    pub pages_extracted: usize,
    /// Parsed pages that produced no extractable text (e.g. scanned images or blank pages).
    pub pages_without_text: usize,
    /// 1-based page numbers that failed to parse or panicked and were skipped.
    pub failed_pages: Vec<u32>,
    /// True when the document has more than [`MAX_PDF_PAGES`] pages.
    pub page_limit_reached: bool,
    /// True when per-page or overall text limits cut off extracted content.
    pub extraction_truncated: bool,
    /// True when the wall-clock budget stopped extraction after some pages succeeded.
    pub timed_out: bool,
}

/// User-facing reasons why a PDF could not be turned into text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum PdfError {
    Empty,
    NotPdf,
    Encrypted,
    Corrupt(String),
    NoText { pages: usize },
    Timeout,
    Panicked,
    DecompressionLimit,
}

impl PdfError {
    pub fn message(&self) -> String {
        match self {
            PdfError::Empty => "PDF file is empty (0 bytes); no text can be extracted.".to_string(),
            PdfError::NotPdf => {
                "file does not contain a valid `%PDF-` header; it is not a readable PDF (corrupt or mislabeled .pdf).".to_string()
            }
            PdfError::Encrypted => {
                "PDF is encrypted/password-protected; PDF text extraction unavailable. Decrypt the file first or inspect it with another tool.".to_string()
            }
            PdfError::Corrupt(reason) => format!(
                "PDF text extraction failed: the file is corrupt or unsupported ({reason})."
            ),
            PdfError::NoText { pages } => format!(
                "No extractable text found in the PDF ({pages} page(s) parsed). It may be a scanned/image-only PDF (OCR required) or contain only images/vector graphics; PDF text extraction unavailable."
            ),
            PdfError::Timeout => format!(
                "PDF text extraction timed out after {} seconds; the document may be too complex or malformed. PDF text extraction unavailable.",
                PDF_EXTRACT_TIMEOUT.as_secs()
            ),
            PdfError::Panicked => {
                "PDF text extraction failed: the PDF is malformed and triggered a parser panic. PDF text extraction unavailable.".to_string()
            }
            PdfError::DecompressionLimit => {
                "PDF text extraction refused: compressed streams expand beyond the safe memory limit (possible decompression bomb).".to_string()
            }
        }
    }
}

/// True when `path` has a `.pdf` extension (case-insensitive).
pub fn is_pdf_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("pdf"))
}

/// True when a `%PDF-` header appears where readers expect it (start of file, allowing up to
/// 1024 leading bytes of junk).
pub fn has_pdf_magic(bytes: &[u8]) -> bool {
    let head = &bytes[..bytes.len().min(PDF_HEADER_SEARCH_WINDOW)];
    head.windows(5).any(|window| window == b"%PDF-")
}

/// Decide whether `read` should treat this file as a PDF instead of as UTF-8/binary text.
///
/// Files with a `.pdf` extension always go through the PDF path so they can get a clear error
/// instead of binary gibberish. Files with other extensions are sniffed only at byte 0 so plain
/// text that merely mentions `%PDF-` is not misclassified.
pub fn should_extract_pdf(path: &Path, bytes: &[u8]) -> bool {
    is_pdf_path(path) || bytes.starts_with(b"%PDF-")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamFilter {
    Flate,
    Lzw,
    Ascii85,
}

/// Bounded preflight that rejects decompression bombs before `lopdf` is allowed to inflate
/// untrusted streams into memory. It uses bounded `flate2`/`weezl` decoders and never keeps
/// more than one bounded intermediate buffer.
fn preflight_pdf_streams(bytes: &[u8]) -> Result<(), PdfError> {
    let mut total_decoded = 0usize;
    let mut cursor = 0usize;
    while let Some(stream_pos) = find_stream_keyword(bytes, cursor) {
        cursor = stream_pos + b"stream".len();
        let Some(data_start) = stream_data_start(bytes, stream_pos) else {
            continue;
        };
        let Some((dict_start, dict_end)) = stream_dict_bounds(bytes, stream_pos) else {
            continue;
        };
        let dict = &bytes[dict_start..dict_end];
        let data_end = match parse_direct_length(dict) {
            Some(length)
                if data_start
                    .checked_add(length)
                    .is_some_and(|end| end <= bytes.len()) =>
            {
                data_start + length
            }
            _ => find_subslice(bytes, data_start, b"endstream").unwrap_or(bytes.len()),
        };
        check_stream_expansion(dict, &bytes[data_start..data_end], &mut total_decoded)?;
        cursor = find_subslice(bytes, data_end, b"endstream")
            .map(|pos| pos + b"endstream".len())
            .unwrap_or(data_end)
            .max(cursor);
    }
    Ok(())
}

fn check_stream_expansion(
    dict: &[u8],
    data: &[u8],
    total_decoded: &mut usize,
) -> Result<(), PdfError> {
    let filters = supported_filter_prefix(dict);
    if filters.is_empty() {
        return Ok(());
    }
    check_predictor_dimensions(dict)?;
    let remaining_total = MAX_PDF_TOTAL_DECOMPRESSED_BYTES.saturating_sub(*total_decoded);
    if remaining_total == 0 {
        return Err(PdfError::DecompressionLimit);
    }
    let budget = MAX_PDF_STREAM_DECOMPRESSED_BYTES.min(remaining_total);
    let mut current: Option<Vec<u8>> = None;
    let mut produced = 0usize;
    for filter in filters {
        let input = current.as_deref().unwrap_or(data);
        match decode_stream_filter(filter, input, budget, dict)? {
            Some(out) => {
                produced = produced.max(out.len());
                current = Some(out);
            }
            None => break,
        }
    }
    *total_decoded = total_decoded.saturating_add(produced);
    if *total_decoded > MAX_PDF_TOTAL_DECOMPRESSED_BYTES {
        return Err(PdfError::DecompressionLimit);
    }
    Ok(())
}

fn decode_stream_filter(
    filter: StreamFilter,
    input: &[u8],
    limit: usize,
    dict: &[u8],
) -> Result<Option<Vec<u8>>, PdfError> {
    match filter {
        StreamFilter::Flate => decode_flate_bounded(input, limit),
        StreamFilter::Lzw => decode_lzw_bounded(input, limit, lzw_early_change(dict)),
        StreamFilter::Ascii85 => decode_ascii85_bounded(input, limit),
    }
}

fn decode_flate_bounded(input: &[u8], limit: usize) -> Result<Option<Vec<u8>>, PdfError> {
    let mut output = Vec::new();
    let mut decoder = ZlibDecoder::new(input);
    let read = (&mut decoder)
        .take(limit as u64 + 1)
        .read_to_end(&mut output);
    if output.len() > limit {
        return Err(PdfError::DecompressionLimit);
    }
    if read.is_err() {
        // Mirrors lopdf's retry with raw deflate when the zlib header/checksum is corrupt.
        if !output.is_empty() {
            return Ok(Some(output));
        }
        if input.len() > 2 {
            output.clear();
            let mut raw = DeflateDecoder::new(&input[2..]);
            let _ = (&mut raw).take(limit as u64 + 1).read_to_end(&mut output);
            if output.len() > limit {
                return Err(PdfError::DecompressionLimit);
            }
            if !output.is_empty() {
                return Ok(Some(output));
            }
        }
        return Ok(None);
    }
    Ok(Some(output))
}

struct LimitedVecWriter<'a> {
    out: &'a mut Vec<u8>,
    limit: usize,
    exceeded: bool,
}

impl Write for LimitedVecWriter<'_> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        if self.out.len().saturating_add(buf.len()) > self.limit {
            self.exceeded = true;
            return Err(io::Error::new(
                io::ErrorKind::Other,
                "PDF stream expansion limit exceeded",
            ));
        }
        self.out.extend_from_slice(buf);
        Ok(buf.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn decode_lzw_bounded(
    input: &[u8],
    limit: usize,
    early_change: bool,
) -> Result<Option<Vec<u8>>, PdfError> {
    let mut output = Vec::new();
    let exceeded = {
        let mut writer = LimitedVecWriter {
            out: &mut output,
            limit,
            exceeded: false,
        };
        let mut decoder = if early_change {
            LzwDecoder::with_tiff_size_switch(BitOrder::Msb, 8)
        } else {
            LzwDecoder::new(BitOrder::Msb, 8)
        };
        let _ = decoder.into_stream(&mut writer).decode_all(input);
        writer.exceeded
    };
    if exceeded {
        return Err(PdfError::DecompressionLimit);
    }
    Ok((!output.is_empty()).then_some(output))
}

fn decode_ascii85_bounded(input: &[u8], limit: usize) -> Result<Option<Vec<u8>>, PdfError> {
    let input = match find_subslice(input, 0, b"~>") {
        Some(end) => &input[..end],
        None => input,
    };
    let mut output = Vec::new();
    let mut buffer: u32 = 0;
    let mut count = 0u32;
    for &ch in input {
        if ch == b'z' {
            if count != 0 {
                return Ok(None);
            }
            if output.len() + 4 > limit {
                return Err(PdfError::DecompressionLimit);
            }
            output.extend_from_slice(&[0, 0, 0, 0]);
            continue;
        }
        if ch.is_ascii_whitespace() {
            continue;
        }
        if !(b'!'..=b'u').contains(&ch) {
            break;
        }
        let Some(next) = buffer.checked_mul(85) else {
            return Ok(None);
        };
        let Some(next) = next.checked_add((ch - b'!') as u32) else {
            return Ok(None);
        };
        buffer = next;
        count += 1;
        if count == 5 {
            if output.len() + 4 > limit {
                return Err(PdfError::DecompressionLimit);
            }
            output.extend_from_slice(&buffer.to_be_bytes());
            buffer = 0;
            count = 0;
        }
    }
    if count > 0 {
        let mut padding = 5 - count;
        while padding > 0 {
            let Some(next) = buffer.checked_mul(85) else {
                return Ok(None);
            };
            let Some(next) = next.checked_add(84) else {
                return Ok(None);
            };
            buffer = next;
            padding -= 1;
        }
        let bytes = buffer.to_be_bytes();
        let extra = count as usize - 1;
        if output.len() + extra > limit {
            return Err(PdfError::DecompressionLimit);
        }
        output.extend_from_slice(&bytes[..extra]);
    }
    Ok(Some(output))
}

fn supported_filter_prefix(dict: &[u8]) -> Vec<StreamFilter> {
    let Some(pos) = find_dict_key(dict, b"Filter") else {
        return Vec::new();
    };
    let rest = trim_pdf_ws(&dict[pos..]);
    let mut names = Vec::new();
    if rest.first() == Some(&b'[') {
        let mut cursor = trim_pdf_ws(&rest[1..]);
        loop {
            let Some(first) = cursor.first().copied() else {
                return Vec::new();
            };
            if first == b']' {
                break;
            }
            if first != b'/' {
                // lopdf fails to read the array as names, so it never decompresses anything.
                return Vec::new();
            }
            let (name, next) = split_pdf_name(cursor);
            names.push(classify_filter(name));
            cursor = trim_pdf_ws(next);
        }
    } else if rest.first() == Some(&b'/') {
        let (name, _) = split_pdf_name(rest);
        names.push(classify_filter(name));
    } else {
        return Vec::new();
    }
    names
        .into_iter()
        .take_while(|filter| filter.is_some())
        .flatten()
        .collect()
}

fn classify_filter(name: &[u8]) -> Option<StreamFilter> {
    match name {
        b"FlateDecode" | b"Fl" => Some(StreamFilter::Flate),
        b"LZWDecode" | b"LZW" => Some(StreamFilter::Lzw),
        b"ASCII85Decode" | b"A85" => Some(StreamFilter::Ascii85),
        _ => None,
    }
}

fn lzw_early_change(dict: &[u8]) -> bool {
    let Some(params) = decode_parms_dict(dict) else {
        return true;
    };
    find_dict_key(params, b"EarlyChange")
        .and_then(|pos| parse_direct_int(&params[pos..]))
        .map_or(true, |value| value != 0)
}

fn decode_parms_dict(dict: &[u8]) -> Option<&[u8]> {
    let pos = find_dict_key(dict, b"DecodeParms")?;
    let rest = trim_pdf_ws(&dict[pos..]);
    parse_direct_dict(rest)
}

fn parse_direct_dict(input: &[u8]) -> Option<&[u8]> {
    if input.len() < 4 || &input[..2] != b"<<" {
        return None;
    }
    let mut depth = 0i32;
    let mut index = 0usize;
    while index + 1 < input.len() {
        let pair = &input[index..index + 2];
        if pair == b"<<" {
            depth += 1;
            index += 2;
        } else if pair == b">>" {
            depth -= 1;
            index += 2;
            if depth == 0 {
                return Some(&input[..index]);
            }
        } else {
            index += 1;
        }
    }
    None
}

fn check_predictor_dimensions(dict: &[u8]) -> Result<(), PdfError> {
    let Some(params) = decode_parms_dict(dict) else {
        return Ok(());
    };
    let Some(predictor) =
        find_dict_key(params, b"Predictor").and_then(|pos| parse_direct_int(&params[pos..]))
    else {
        return Ok(());
    };
    if !(10..=15).contains(&predictor) {
        return Ok(());
    }
    let columns = find_dict_key(params, b"Columns")
        .and_then(|pos| parse_direct_int(&params[pos..]))
        .unwrap_or(1)
        .max(1) as usize;
    let colors = find_dict_key(params, b"Colors")
        .and_then(|pos| parse_direct_int(&params[pos..]))
        .unwrap_or(1)
        .max(1) as usize;
    let bits = find_dict_key(params, b"BitsPerComponent")
        .and_then(|pos| parse_direct_int(&params[pos..]))
        .unwrap_or(8)
        .max(8) as usize;
    let row_bytes = columns.saturating_mul(colors).saturating_mul(bits / 8);
    if row_bytes > MAX_PDF_PREDICTOR_ROW_BYTES {
        return Err(PdfError::DecompressionLimit);
    }
    Ok(())
}

fn find_stream_keyword(bytes: &[u8], from: usize) -> Option<usize> {
    let mut pos = from;
    while let Some(at) = find_subslice(bytes, pos, b"stream") {
        let before_ok = at == 0 || !is_pdf_name_char(bytes[at - 1]);
        let after_ok = bytes
            .get(at + b"stream".len())
            .is_some_and(|byte| matches!(*byte, b' ' | b'\t' | b'\r' | b'\n'));
        if before_ok && after_ok {
            return Some(at);
        }
        pos = at + b"stream".len();
    }
    None
}

fn stream_data_start(bytes: &[u8], stream_pos: usize) -> Option<usize> {
    let mut pos = stream_pos + b"stream".len();
    while matches!(bytes.get(pos), Some(b' ' | b'\t')) {
        pos += 1;
    }
    match bytes.get(pos).copied() {
        Some(b'\r') if bytes.get(pos + 1) == Some(&b'\n') => Some(pos + 2),
        Some(b'\r') | Some(b'\n') => Some(pos + 1),
        _ => None,
    }
}

fn stream_dict_bounds(bytes: &[u8], stream_pos: usize) -> Option<(usize, usize)> {
    let mut dict_end = stream_pos;
    while dict_end > 0 && (bytes[dict_end - 1].is_ascii_whitespace() || bytes[dict_end - 1] == 0) {
        dict_end -= 1;
    }
    if dict_end < 2 || &bytes[dict_end - 2..dict_end] != b">>" {
        return None;
    }
    let floor = stream_pos.saturating_sub(MAX_PDF_STREAM_DICT_LOOKBACK);
    let mut depth = 0i32;
    let mut index = dict_end;
    while index > floor {
        if index >= 2 {
            let pair = &bytes[index - 2..index];
            if pair == b">>" {
                depth += 1;
                index -= 2;
                continue;
            }
            if pair == b"<<" {
                depth -= 1;
                if depth == 0 {
                    return Some((index - 2, dict_end));
                }
                index -= 2;
                continue;
            }
        }
        index -= 1;
    }
    None
}

fn parse_direct_length(dict: &[u8]) -> Option<usize> {
    let pos = find_dict_key(dict, b"Length")?;
    let value = parse_direct_int(&dict[pos..])?;
    usize::try_from(value).ok()
}

fn parse_direct_int(rest: &[u8]) -> Option<i64> {
    let rest = trim_pdf_ws(rest);
    let mut index = 0usize;
    if rest.first() == Some(&b'-') {
        index = 1;
    }
    let digits_start = index;
    while rest.get(index).is_some_and(u8::is_ascii_digit) {
        index += 1;
    }
    if index == digits_start {
        return None;
    }
    let value = std::str::from_utf8(&rest[..index])
        .ok()?
        .parse::<i64>()
        .ok()?;
    let after = trim_pdf_ws(&rest[index..]);
    // A second integer means an indirect reference such as `/Length 12 0 R`.
    if after
        .first()
        .is_some_and(|byte| byte.eq_ignore_ascii_case(&b'R') || byte.is_ascii_digit())
    {
        return None;
    }
    Some(value)
}

fn find_dict_key(dict: &[u8], key: &[u8]) -> Option<usize> {
    let mut index = 0usize;
    while index + 1 + key.len() <= dict.len() {
        if dict[index] == b'/' && &dict[index + 1..index + 1 + key.len()] == key {
            let after = dict.get(index + 1 + key.len()).copied();
            if after.map_or(true, |byte| !is_pdf_name_char(byte)) {
                return Some(index + 1 + key.len());
            }
        }
        index += 1;
    }
    None
}

fn split_pdf_name(input: &[u8]) -> (&[u8], &[u8]) {
    let mut end = 1usize;
    while end < input.len() && is_pdf_name_char(input[end]) {
        end += 1;
    }
    (&input[1..end], &input[end..])
}

fn is_pdf_name_char(byte: u8) -> bool {
    !byte.is_ascii_whitespace()
        && byte != 0
        && !matches!(
            byte,
            b'(' | b')' | b'<' | b'>' | b'[' | b']' | b'{' | b'}' | b'/' | b'%'
        )
}

fn trim_pdf_ws(mut bytes: &[u8]) -> &[u8] {
    while let [first, rest @ ..] = bytes {
        if first.is_ascii_whitespace() || *first == 0 {
            bytes = rest;
        } else {
            break;
        }
    }
    bytes
}

fn find_subslice(bytes: &[u8], from: usize, needle: &[u8]) -> Option<usize> {
    if from > bytes.len() || needle.is_empty() {
        return None;
    }
    bytes
        .get(from..)?
        .windows(needle.len())
        .position(|window| window == needle)
        .map(|relative| from + relative)
}

pub fn extract_pdf_text(bytes: &[u8]) -> Result<PdfExtraction, PdfError> {
    if bytes.is_empty() {
        return Err(PdfError::Empty);
    }
    if !has_pdf_magic(bytes) {
        return Err(PdfError::NotPdf);
    }
    // `lopdf`/`pdf-extract` have panicked on malformed documents in the past; isolate the whole
    // extraction so a panic becomes an ordinary tool error instead of poisoning the worker.
    match catch_unwind(AssertUnwindSafe(|| extract_pdf_text_inner(bytes))) {
        Ok(result) => result,
        Err(_) => Err(PdfError::Panicked),
    }
}

fn extract_pdf_text_inner(bytes: &[u8]) -> Result<PdfExtraction, PdfError> {
    preflight_pdf_streams(bytes)?;
    let doc = Document::load_mem(bytes).map_err(|err| PdfError::Corrupt(err.to_string()))?;
    if doc.is_encrypted() {
        // `lopdf` already authenticated documents whose user password is empty while loading;
        // anything still marked encrypted requires a password we do not have.
        return Err(PdfError::Encrypted);
    }
    let pages = doc.get_pages();
    if pages.is_empty() {
        return Err(PdfError::Corrupt("document contains no pages".to_string()));
    }

    let total_pages = pages.len();
    let page_limit_reached = total_pages > MAX_PDF_PAGES;
    let started = Instant::now();
    let mut extraction = PdfExtraction {
        total_pages,
        page_limit_reached,
        ..PdfExtraction::default()
    };
    let mut failed_or_empty_pages = 0usize;
    let mut last_error: Option<String> = None;

    for (&page_num, _) in pages.iter().take(MAX_PDF_PAGES) {
        if started.elapsed() > PDF_EXTRACT_TIMEOUT {
            // Keep pages extracted before the deadline instead of discarding usable text.
            extraction.timed_out = true;
            extraction.extraction_truncated = true;
            break;
        }

        let mut page_text = String::new();
        let mut writer = BoundedTextWriter {
            buf: &mut page_text,
            limit: MAX_PDF_PAGE_BYTES,
            truncated: false,
        };
        let result = catch_unwind(AssertUnwindSafe(|| {
            let mut output = PlainTextOutput::new(&mut writer);
            output_doc_page(&doc, &mut output, page_num)
        }));
        let page_was_truncated = writer.truncated;

        match result {
            Ok(Ok(())) => {
                extraction.pages_extracted += 1;
            }
            Ok(Err(err)) => {
                failed_or_empty_pages += 1;
                last_error = Some(err.to_string());
                extraction.failed_pages.push(page_num);
                continue;
            }
            Err(_) => {
                failed_or_empty_pages += 1;
                last_error = Some("parser panicked".to_string());
                extraction.failed_pages.push(page_num);
                continue;
            }
        }

        let cleaned = clean_page_text(&page_text);
        let page_text_truncated = page_was_truncated && !cleaned.is_empty();
        if cleaned.is_empty() {
            if !page_was_truncated {
                extraction.pages_without_text += 1;
            }
            continue;
        }
        if page_text_truncated {
            extraction.extraction_truncated = true;
        }

        let marker = format!("--- page {page_num} ---");
        let separator = if extraction.text.is_empty() {
            ""
        } else {
            "\n\n"
        };
        let needed = separator.len() + marker.len() + 1;
        if extraction.text.len() + needed >= MAX_PDF_TEXT_BYTES {
            extraction.extraction_truncated = true;
            break;
        }
        extraction.text.push_str(separator);
        extraction.text.push_str(&marker);
        extraction.text.push('\n');
        let remaining = MAX_PDF_TEXT_BYTES - extraction.text.len();
        if cleaned.len() > remaining {
            push_prefix_on_char_boundary(&mut extraction.text, &cleaned, remaining);
            extraction.extraction_truncated = true;
            break;
        }
        extraction.text.push_str(&cleaned);
    }

    if extraction.pages_extracted == 0 {
        if extraction.timed_out {
            return Err(PdfError::Timeout);
        }
        let reason = if extraction.failed_pages.is_empty() {
            format!("no pages could be decoded ({failed_or_empty_pages} page(s) failed)")
        } else {
            format!(
                "none of the {} page(s) could be decoded: {}",
                extraction.failed_pages.len(),
                last_error.unwrap_or_else(|| "unknown PDF error".to_string())
            )
        };
        return Err(PdfError::Corrupt(reason));
    }

    if extraction.text.trim().is_empty() {
        if extraction.timed_out {
            return Err(PdfError::Timeout);
        }
        return Err(PdfError::NoText {
            pages: extraction.pages_extracted,
        });
    }

    Ok(extraction)
}

/// A `fmt::Write` sink that stops appending after `limit` bytes, so a pathological page cannot
/// allocate unbounded text. It reports success after truncating so the extractor keeps running.
struct BoundedTextWriter<'a> {
    buf: &'a mut String,
    limit: usize,
    truncated: bool,
}

impl fmt::Write for BoundedTextWriter<'_> {
    fn write_str(&mut self, s: &str) -> fmt::Result {
        if self.buf.len() >= self.limit {
            if !s.is_empty() {
                self.truncated = true;
            }
            return Ok(());
        }
        let remaining = self.limit - self.buf.len();
        if s.len() <= remaining {
            self.buf.push_str(s);
        } else {
            let mut end = remaining;
            while end > 0 && !s.is_char_boundary(end) {
                end -= 1;
            }
            self.buf.push_str(&s[..end]);
            self.truncated = true;
        }
        Ok(())
    }
}

impl<'a, 'b> ConvertToFmt for &'a mut BoundedTextWriter<'b> {
    type Writer = &'a mut BoundedTextWriter<'b>;

    fn convert(self) -> Self::Writer {
        self
    }
}

fn push_prefix_on_char_boundary(out: &mut String, text: &str, max_bytes: usize) {
    let mut end = max_bytes.min(text.len());
    while end > 0 && !text.is_char_boundary(end) {
        end -= 1;
    }
    out.push_str(&text[..end]);
}

/// Normalize one page's extracted text: unify line endings, drop control characters, trim trailing
/// whitespace and collapse runs of blank lines (PDF text output is often very noisy).
fn clean_page_text(raw: &str) -> String {
    let mut normalized = String::with_capacity(raw.len());
    let mut chars = raw.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                normalized.push('\n');
            }
            '\n' | '\t' => normalized.push(ch),
            '\u{000B}' | '\u{000C}' => normalized.push('\n'),
            c if c.is_control() => {}
            c => normalized.push(c),
        }
    }

    let mut out = String::with_capacity(normalized.len());
    let mut pending_blank = false;
    for line in normalized.lines() {
        let trimmed = line.trim_end();
        if trimmed.trim().is_empty() {
            pending_blank = !out.is_empty();
            continue;
        }
        if !out.is_empty() {
            out.push('\n');
            if pending_blank {
                out.push('\n');
            }
        }
        pending_blank = false;
        out.push_str(trimmed);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn detects_pdf_extension_case_insensitively() {
        assert!(is_pdf_path(Path::new("report.pdf")));
        assert!(is_pdf_path(Path::new("REPORT.PDF")));
        assert!(is_pdf_path(Path::new("C:/tmp/Mixed.PdF")));
        assert!(!is_pdf_path(Path::new("report.pdf.txt")));
        assert!(!is_pdf_path(Path::new("report.txt")));
        assert!(!is_pdf_path(Path::new("pdf")));
    }

    #[test]
    fn detects_pdf_magic_and_routing() {
        assert!(has_pdf_magic(b"%PDF-1.7\n..."));
        assert!(has_pdf_magic(b"%PDF-1.4"));
        assert!(!has_pdf_magic(b"hello world"));
        assert!(!has_pdf_magic(b""));

        // Junk before the header is tolerated by PDF readers, up to the search window.
        let mut with_junk = vec![b'x'; 100];
        with_junk.extend_from_slice(b"%PDF-1.4\n");
        assert!(has_pdf_magic(&with_junk));
        let mut beyond_window = vec![b'x'; PDF_HEADER_SEARCH_WINDOW];
        beyond_window.extend_from_slice(b"%PDF-1.4\n");
        assert!(!has_pdf_magic(&beyond_window));

        assert!(should_extract_pdf(Path::new("a.pdf"), b"not a pdf"));
        assert!(should_extract_pdf(Path::new("a.bin"), b"%PDF-1.4\n"));
        assert!(!should_extract_pdf(Path::new("a.txt"), b"text"));
        // Plain text that merely mentions the magic later in the file must not be rerouted.
        assert!(!should_extract_pdf(
            Path::new("a.txt"),
            b"the header is %PDF-1.4"
        ));
    }

    #[test]
    fn rejects_empty_and_non_pdf_inputs() {
        assert_eq!(extract_pdf_text(b"").unwrap_err(), PdfError::Empty);
        let err = extract_pdf_text(b"just some plain text, not a pdf").unwrap_err();
        assert_eq!(err, PdfError::NotPdf);
        assert!(err.message().contains("%PDF-"));
    }

    #[test]
    fn reports_corrupt_pdf_gracefully() {
        let err = extract_pdf_text(b"%PDF-1.4\nthis is not a valid pdf body").unwrap_err();
        assert!(
            matches!(err, PdfError::Corrupt(_)),
            "expected Corrupt, got {err:?}"
        );
        assert!(err.message().contains("PDF text extraction failed"));

        // Structurally broken page tree should not escape as a panic.
        let broken = b"%PDF-1.4\ntrailer\n<< /Root 99 0 R >>\n%%EOF\n";
        let err = extract_pdf_text(broken).unwrap_err();
        assert!(
            matches!(err, PdfError::Corrupt(_) | PdfError::NoText { .. }),
            "unexpected error: {err:?}"
        );
    }

    #[test]
    fn reports_encrypted_pdf_gracefully() {
        let bytes = fixtures::build_encrypted_looking_pdf();
        let err = extract_pdf_text(&bytes).unwrap_err();
        assert_eq!(err, PdfError::Encrypted, "message: {}", err.message());
        assert!(err.message().contains("encrypted"));
    }

    #[test]
    fn extracts_text_with_page_markers() {
        let bytes = fixtures::build_test_pdf(&["Hello PDF!", "Second page"]);
        let extraction = extract_pdf_text(&bytes).unwrap();
        assert_eq!(extraction.total_pages, 2);
        assert_eq!(extraction.pages_extracted, 2);
        assert!(extraction.failed_pages.is_empty());
        assert!(!extraction.page_limit_reached);
        assert!(!extraction.extraction_truncated);
        assert!(
            extraction.text.contains("--- page 1 ---"),
            "text: {:?}",
            extraction.text
        );
        assert!(
            extraction.text.contains("--- page 2 ---"),
            "text: {:?}",
            extraction.text
        );
        let compact: String = extraction
            .text
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        assert!(compact.contains("HelloPDF!"), "text: {:?}", extraction.text);
        assert!(
            compact.contains("Secondpage"),
            "text: {:?}",
            extraction.text
        );
        assert!(extraction.text.find("--- page 1 ---") < extraction.text.find("--- page 2 ---"));
    }

    #[test]
    fn scanned_or_image_only_pdf_reports_no_text() {
        let bytes = fixtures::build_test_pdf_without_text(1);
        let err = extract_pdf_text(&bytes).unwrap_err();
        assert_eq!(
            err,
            PdfError::NoText { pages: 1 },
            "message: {}",
            err.message()
        );
        assert!(err.message().contains("scanned"));
    }

    #[test]
    fn page_markers_skip_empty_pages_but_keep_real_numbers() {
        let bytes =
            fixtures::build_test_pdf_mixed(&[Some("Only page one"), None, Some("Page three")]);
        let extraction = extract_pdf_text(&bytes).unwrap();
        assert_eq!(extraction.total_pages, 3);
        assert_eq!(extraction.pages_extracted, 3);
        assert_eq!(extraction.pages_without_text, 1);
        assert!(extraction.text.contains("--- page 1 ---"));
        assert!(!extraction.text.contains("--- page 2 ---"));
        assert!(extraction.text.contains("--- page 3 ---"));
    }

    #[test]
    fn clean_page_text_normalizes_controls_and_blank_lines() {
        assert_eq!(clean_page_text("a\r\nb\r\n\r\n\r\nc  \n"), "a\nb\n\nc");
        assert_eq!(clean_page_text("\0\x01  \n\t\nx"), "x");
        assert_eq!(clean_page_text("   \n\n"), "");
    }

    fn flate_pdf(decoded: &[u8]) -> Vec<u8> {
        use flate2::write::ZlibEncoder;
        use flate2::Compression;
        use std::io::Write as _;

        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::fast());
        encoder.write_all(decoded).unwrap();
        let compressed = encoder.finish().unwrap();
        let mut out = b"%PDF-1.4\n1 0 obj\n<< /Length ".to_vec();
        out.extend_from_slice(compressed.len().to_string().as_bytes());
        out.extend_from_slice(b" /Filter /FlateDecode >>\nstream\n");
        out.extend_from_slice(&compressed);
        out.extend_from_slice(b"\nendstream\nendobj\n%%EOF\n");
        out
    }

    #[test]
    fn rejects_flate_decompression_bombs_before_parsing() {
        let decoded = vec![0u8; MAX_PDF_STREAM_DECOMPRESSED_BYTES + 1];
        let bytes = flate_pdf(&decoded);
        let err = extract_pdf_text(&bytes).unwrap_err();
        assert_eq!(err, PdfError::DecompressionLimit);
        assert!(err.message().contains("decompression bomb"));
    }

    #[test]
    fn preflight_accepts_reasonable_compressed_streams() {
        let bytes = flate_pdf(b"small compressed payload");
        assert!(preflight_pdf_streams(&bytes).is_ok());
    }
}

/// Minimal hand-written PDF fixtures (no binary files checked in). Shared with `read.rs` tests.
#[cfg(test)]
pub(crate) mod fixtures {
    fn pdf_escape(text: &str) -> String {
        let mut escaped = String::with_capacity(text.len());
        for ch in text.chars() {
            match ch {
                '(' | ')' | '\\' => {
                    escaped.push('\\');
                    escaped.push(ch);
                }
                _ => escaped.push(ch),
            }
        }
        escaped
    }

    /// Build a tiny valid single/multi-page PDF where each `Some(text)` page draws `text` with
    /// Helvetica, and `None` pages have no text operators.
    fn build_pdf(pages: &[Option<&str>]) -> Vec<u8> {
        build_pdf_with_trailer(pages, None)
    }

    pub(crate) fn build_test_pdf(page_texts: &[&str]) -> Vec<u8> {
        let pages: Vec<Option<&str>> = page_texts.iter().map(|t| Some(*t)).collect();
        build_pdf(&pages)
    }

    pub(crate) fn build_test_pdf_without_text(page_count: usize) -> Vec<u8> {
        let pages: Vec<Option<&str>> = vec![None; page_count];
        build_pdf(&pages)
    }

    pub(crate) fn build_test_pdf_mixed(pages: &[Option<&str>]) -> Vec<u8> {
        build_pdf(pages)
    }

    fn build_pdf_with_trailer(pages: &[Option<&str>], encrypt_obj: Option<&str>) -> Vec<u8> {
        assert!(!pages.is_empty());
        let n = pages.len();
        let font_id = 3 + n * 2; // 1 = catalog, 2 = pages, then page/content pairs
        let catalog_id = 1;
        let pages_id = 2;

        let mut bodies: Vec<(usize, String)> = Vec::new();
        bodies.push((
            catalog_id,
            format!("<< /Type /Catalog /Pages {pages_id} 0 R >>"),
        ));
        let kids: Vec<String> = (0..n).map(|i| format!("{} 0 R", 3 + i * 2)).collect();
        bodies.push((
            pages_id,
            format!("<< /Type /Pages /Kids [{}] /Count {n} >>", kids.join(" ")),
        ));
        for i in 0..n {
            let page_id = 3 + i * 2;
            let content_id = page_id + 1;
            bodies.push((
                page_id,
                format!(
                    "<< /Type /Page /Parent {pages_id} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 {font_id} 0 R >> >> /Contents {content_id} 0 R >>"
                ),
            ));
            let stream = match pages[i] {
                Some(text) => format!("BT /F1 24 Tf 72 720 Td ({}) Tj ET", pdf_escape(text)),
                None => String::new(),
            };
            bodies.push((
                content_id,
                format!(
                    "<< /Length {} >>\nstream\n{}\nendstream",
                    stream.len(),
                    stream
                ),
            ));
        }
        bodies.push((
            font_id,
            "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>".to_string(),
        ));

        let mut out = b"%PDF-1.4\n".to_vec();
        let mut offsets: Vec<(usize, usize)> = Vec::new();
        for (id, body) in &bodies {
            offsets.push((*id, out.len()));
            out.extend_from_slice(format!("{id} 0 obj\n{body}\nendobj\n").as_bytes());
        }
        let encrypt_id = if let Some(encrypt_body) = encrypt_obj {
            let id = font_id + 1;
            offsets.push((id, out.len()));
            out.extend_from_slice(format!("{id} 0 obj\n{encrypt_body}\nendobj\n").as_bytes());
            Some(id)
        } else {
            None
        };

        let xref_offset = out.len();
        let size = offsets.last().map(|(id, _)| *id).unwrap_or(0) + 1;
        out.extend_from_slice(format!("xref\n0 {size}\n").as_bytes());
        out.extend_from_slice(b"0000000000 65535 f \n");
        for id in 1..size {
            let offset = offsets
                .iter()
                .find(|(obj_id, _)| *obj_id == id)
                .map(|(_, offset)| *offset)
                .unwrap_or(0);
            out.extend_from_slice(format!("{offset:010} 00000 n \n").as_bytes());
        }
        let mut trailer = format!("<< /Size {size} /Root {catalog_id} 0 R");
        if let Some(encrypt_id) = encrypt_id {
            // 32-byte /O and /U values for V=1/R=2, plus a file /ID needed to derive the key.
            trailer.push_str(&format!(
                " /Encrypt {encrypt_id} 0 R /ID [<00000000000000000000000000000000> <00000000000000000000000000000000>]"
            ));
        }
        trailer.push_str(" >>");
        out.extend_from_slice(
            format!("trailer\n{trailer}\nstartxref\n{xref_offset}\n%%EOF\n").as_bytes(),
        );
        out
    }

    pub(crate) fn build_encrypted_looking_pdf() -> Vec<u8> {
        // A valid document with a Standard V=1/R=2 encryption dictionary whose /O and /U hashes
        // are bogus, so lopdf loads it as encrypted but cannot authenticate the empty password.
        let zero_hex = "00".repeat(32);
        let encrypt_body =
            format!("<< /Filter /Standard /V 1 /R 2 /O <{zero_hex}> /U <{zero_hex}> /P -4 >>");
        build_pdf_with_trailer(&[Some("secret")], Some(&encrypt_body))
    }
}
