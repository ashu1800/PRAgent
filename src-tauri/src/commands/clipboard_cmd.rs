use crate::error::{AppError, AppResult};
use crate::llm::ImageAttachment;
use crate::tools::web::{validate_public_http_url, PublicWebDns, MAX_REDIRECTS};
use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};

/// Upper bound for a single clipboard image payload (~64 MiB decoded). Keeps a
/// malformed or hostile payload from pinning memory while decoding.
const MAX_IMAGE_BYTES: usize = 64 * 1024 * 1024;

/// Copies an image to the system clipboard as bitmap data so it can be pasted
/// into other applications (chat clients, office documents, design tools).
///
/// Either `data` (raw base64 or a full `data:image/...;base64,` URL) or `url`
/// is required. Remote URLs are fetched here instead of in the webview so CORS
/// rules do not block images embedded in a reply.
#[tauri::command]
pub async fn copy_image_to_clipboard(data: Option<String>, url: Option<String>) -> AppResult<()> {
    let bytes = match (data, url) {
        (Some(data), _) => decode_image_payload(&data)?,
        (None, Some(url)) => download_image(&url).await?.1,
        (None, None) => return Err(AppError::InvalidArg("缺少图片数据".into())),
    };
    tokio::task::spawn_blocking(move || write_bitmap(&bytes))
        .await
        .map_err(|error| AppError::Internal(error.to_string()))?
}

#[tauri::command]
pub async fn preview_remote_image(url: String) -> AppResult<ImageAttachment> {
    let (mime_type, bytes) = download_image(&url).await?;
    Ok(ImageAttachment {
        data: BASE64.encode(bytes),
        mime_type,
        name: None,
    })
}

/// Markdown can initiate this request without a click. Apply the same public-host
/// rules as web_fetch, including DNS resolution and each redirect.
async fn download_image(url: &str) -> AppResult<(String, Vec<u8>)> {
    let url = validate_public_http_url(url).map_err(AppError::InvalidArg)?;
    let mut response = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .dns_resolver(std::sync::Arc::new(PublicWebDns))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > MAX_REDIRECTS
                || validate_public_http_url(attempt.url().as_str()).is_err()
            {
                return attempt.stop();
            }
            attempt.follow()
        }))
        .build()
        .map_err(AppError::Http)?
        .get(url)
        .send()
        .await?;
    if !response.status().is_success() {
        return Err(AppError::InvalidArg(format!(
            "图片下载失败: HTTP {}",
            response.status()
        )));
    }
    if let Some(length) = response.content_length() {
        if length as usize > MAX_IMAGE_BYTES {
            return Err(AppError::InvalidArg("图片数据过大".into()));
        }
    }
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .split(';')
        .next()
        .unwrap_or_default()
        .trim()
        .to_ascii_lowercase();
    if !content_type.starts_with("image/") {
        return Err(AppError::InvalidArg("该地址不是图片".into()));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure_image_len(bytes.len() + chunk.len())?;
        bytes.extend_from_slice(&chunk);
    }
    ensure_image_len(bytes.len())?;
    Ok((content_type, bytes))
}

/// Rejects empty or oversized decoded image data on either input path.
fn ensure_image_len(len: usize) -> AppResult<()> {
    if len == 0 {
        return Err(AppError::InvalidArg("图片数据为空".into()));
    }
    if len > MAX_IMAGE_BYTES {
        return Err(AppError::InvalidArg("图片数据过大".into()));
    }
    Ok(())
}

/// Decodes either raw base64 or a full data URL, tolerating embedded whitespace.
fn decode_image_payload(data: &str) -> AppResult<Vec<u8>> {
    let payload = data.trim();
    let payload = match payload.find(";base64,") {
        Some(index) => &payload[index + ";base64,".len()..],
        None => payload,
    };
    // Most payloads carry no whitespace; only copy when it must be stripped.
    let compact: String;
    let encoded: &[u8] = if payload.chars().any(char::is_whitespace) {
        compact = payload.chars().filter(|ch| !ch.is_whitespace()).collect();
        compact.as_bytes()
    } else {
        payload.as_bytes()
    };
    let decoded = BASE64
        .decode(encoded)
        .map_err(|_| AppError::InvalidArg("图片数据不是有效的 base64".into()))?;
    ensure_image_len(decoded.len())?;
    Ok(decoded)
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn write_bitmap(bytes: &[u8]) -> AppResult<()> {
    let image = image::load_from_memory(bytes)
        .map_err(|error| AppError::InvalidArg(format!("无法解析图片: {error}")))?;
    let rgba = image.to_rgba8();
    let (width, height) = rgba.dimensions();
    let data = arboard::ImageData {
        width: width as usize,
        height: height as usize,
        bytes: std::borrow::Cow::Owned(rgba.into_raw()),
    };
    arboard::Clipboard::new()
        .and_then(|mut clipboard| clipboard.set_image(data))
        .map_err(|error| AppError::Tool(format!("无法写入剪贴板: {error}")))
}

#[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
fn write_bitmap(_bytes: &[u8]) -> AppResult<()> {
    Err(AppError::Tool("当前平台不支持复制图片".into()))
}

#[tauri::command]
pub async fn composer_clipboard_paths(window: tauri::WebviewWindow) -> AppResult<Vec<String>> {
    if window.label() != "main" || !window.is_focused().unwrap_or(false) {
        return Ok(Vec::new());
    }
    #[cfg(any(windows, target_os = "macos", target_os = "linux"))]
    return tokio::task::spawn_blocking(read_paths)
        .await
        .map_err(|error| AppError::Internal(error.to_string()))?;

    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    Ok(Vec::new())
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn read_paths() -> AppResult<Vec<String>> {
    let result = arboard::Clipboard::new().and_then(|mut clipboard| clipboard.get().file_list());
    match result {
        Ok(paths) => Ok(clipboard_paths(paths)),
        Err(arboard::Error::ContentNotAvailable) => Ok(Vec::new()),
        Err(error) => Err(AppError::Tool(error.to_string())),
    }
}

#[cfg(any(windows, target_os = "macos", target_os = "linux"))]
fn clipboard_paths(paths: Vec<std::path::PathBuf>) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    paths
        .into_iter()
        .filter(|path| path.is_absolute())
        .filter_map(|path| path.into_os_string().into_string().ok())
        .filter(|path| {
            path.len() <= 4096
                && !path.contains(|ch: char| ch == '"' || ch.is_control())
                && seen.insert(path.clone())
        })
        .take(32)
        .collect()
}

#[cfg(test)]
mod image_tests {
    use super::{decode_image_payload, MAX_IMAGE_BYTES};
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};

    #[test]
    fn decodes_raw_base64_and_data_urls() {
        let raw = BASE64.encode([0x89u8, 0x50, 0x4e, 0x47]);
        assert_eq!(
            decode_image_payload(&raw).unwrap(),
            [0x89, 0x50, 0x4e, 0x47]
        );
        assert_eq!(
            decode_image_payload(&format!("data:image/png;base64,{raw}")).unwrap(),
            [0x89, 0x50, 0x4e, 0x47]
        );
        assert_eq!(
            decode_image_payload(&format!("  data:image/jpeg;base64,{raw}\n")).unwrap(),
            [0x89, 0x50, 0x4e, 0x47]
        );
    }

    #[test]
    fn rejects_empty_and_invalid_payloads() {
        assert!(decode_image_payload("   ").is_err());
        assert!(decode_image_payload("not-base64!!").is_err());
        let oversized = BASE64.encode(vec![0u8; MAX_IMAGE_BYTES + 1]);
        assert!(decode_image_payload(&oversized).is_err());
    }

    #[tokio::test]
    async fn rejects_non_http_image_urls_without_network_access() {
        assert!(super::download_image("file:///etc/passwd").await.is_err());
        assert!(super::download_image("data:image/png;base64,AAEC")
            .await
            .is_err());
        assert!(super::download_image("  ").await.is_err());
        assert!(super::preview_remote_image("http://127.0.0.1/a.png".into())
            .await
            .is_err());
    }

    #[test]
    fn tolerates_whitespace_inside_the_payload() {
        let raw = BASE64.encode([1u8, 2, 3, 4, 5, 6]);
        let spaced = format!("{}\n{}", &raw[..4], &raw[4..]);
        assert_eq!(decode_image_payload(&spaced).unwrap(), [1, 2, 3, 4, 5, 6]);
    }
}

#[cfg(all(test, any(windows, target_os = "macos", target_os = "linux")))]
mod tests {
    use super::clipboard_paths;
    use std::path::PathBuf;

    #[test]
    fn keeps_unique_absolute_paths_without_reading_or_expanding_them() {
        let root = std::env::temp_dir();
        let file = root.join("文档 示例.txt");
        let folder = root.join("项目 目录");
        let paths = vec![
            file.clone(),
            PathBuf::from("relative/file"),
            folder.clone(),
            file.clone(),
            root.join("ab\ncd"),
            root.join("ab\"cd"),
        ];
        assert_eq!(
            clipboard_paths(paths),
            [file.to_str().unwrap(), folder.to_str().unwrap()]
        );
        assert_eq!(
            clipboard_paths((0..50).map(|index| root.join(index.to_string())).collect()).len(),
            32
        );
    }
}
