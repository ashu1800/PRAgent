#[cfg(not(windows))]
use crate::error::AppError;
use crate::error::AppResult;

const DPAPI_PREFIX: &str = "dpapi:v1:";

#[cfg(windows)]
mod dpapi {
    use super::*;
    use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
    use core::ffi::c_void;
    use std::ptr;

    #[repr(C)]
    struct DataBlob {
        cb_data: u32,
        pb_data: *mut u8,
    }

    #[link(name = "crypt32")]
    extern "system" {
        fn CryptProtectData(
            data_in: *const DataBlob,
            data_descr: *const u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;

        fn CryptUnprotectData(
            data_in: *const DataBlob,
            data_descr: *mut *mut u16,
            optional_entropy: *const DataBlob,
            reserved: *mut c_void,
            prompt_struct: *mut c_void,
            flags: u32,
            data_out: *mut DataBlob,
        ) -> i32;
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn LocalFree(hmem: *mut c_void) -> *mut c_void;
    }

    const CRYPTPROTECT_UI_FORBIDDEN: u32 = 0x1;

    pub fn protect(plain: &str) -> std::io::Result<String> {
        let mut bytes = plain.as_bytes().to_vec();
        let input = DataBlob {
            cb_data: u32::try_from(bytes.len()).map_err(std::io::Error::other)?,
            pb_data: bytes.as_mut_ptr(),
        };
        let mut output = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        if unsafe {
            CryptProtectData(
                &input,
                ptr::null(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut output,
            )
        } == 0
        {
            return Err(std::io::Error::last_os_error());
        }
        let cipher = unsafe { std::slice::from_raw_parts(output.pb_data, output.cb_data as usize) };
        let encoded = format!("{DPAPI_PREFIX}{}", BASE64.encode(cipher));
        unsafe { LocalFree(output.pb_data.cast()) };
        Ok(encoded)
    }

    pub fn unprotect(encoded: &str) -> Option<String> {
        let b64 = encoded.strip_prefix(DPAPI_PREFIX)?;
        let mut cipher = BASE64.decode(b64).ok()?;
        let in_blob = DataBlob {
            cb_data: u32::try_from(cipher.len()).ok()?,
            pb_data: cipher.as_mut_ptr(),
        };
        let mut out_blob = DataBlob {
            cb_data: 0,
            pb_data: ptr::null_mut(),
        };
        let ok = unsafe {
            CryptUnprotectData(
                &in_blob,
                ptr::null_mut(),
                ptr::null(),
                ptr::null_mut(),
                ptr::null_mut(),
                CRYPTPROTECT_UI_FORBIDDEN,
                &mut out_blob,
            )
        };
        if ok == 0 || out_blob.pb_data.is_null() {
            return None;
        }
        let slice =
            unsafe { std::slice::from_raw_parts(out_blob.pb_data, out_blob.cb_data as usize) };
        let plain = String::from_utf8(slice.to_vec()).ok();
        unsafe {
            LocalFree(out_blob.pb_data.cast());
        }
        plain
    }
}

const KEYRING_PREFIX: &str = "keyring:v1:";

pub(crate) fn is_protected(value: &str) -> bool {
    value.starts_with(DPAPI_PREFIX) || value.starts_with(KEYRING_PREFIX)
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn keyring_entry(id: &str) -> AppResult<keyring::Entry> {
    keyring::Entry::new("com.pragent.desktop", id).map_err(|_| keyring_unavailable())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn keyring_unavailable() -> AppError {
    #[cfg(target_os = "macos")]
    let service = "macOS 登录钥匙串";
    #[cfg(target_os = "linux")]
    let service = "Linux Secret Service";
    AppError::InvalidArg(format!(
        "无法访问 {service}。请确认服务已启动并解锁钥匙串。"
    ))
}

pub(crate) fn read_secret(value: &str) -> Option<String> {
    if value.starts_with(DPAPI_PREFIX) {
        #[cfg(windows)]
        return dpapi::unprotect(value);
        #[cfg(not(windows))]
        return None;
    }
    if let Some(_id) = value.strip_prefix(KEYRING_PREFIX) {
        #[cfg(any(target_os = "macos", target_os = "linux"))]
        if let Ok(secret) = keyring_entry(_id)
            .and_then(|entry| entry.get_password().map_err(|_| keyring_unavailable()))
        {
            return Some(secret);
        }
        tracing::warn!("无法读取系统凭据库中的 PRAgent 凭据");
        return None;
    }
    Some(value.to_owned())
}

pub(crate) fn remove_secret(_value: &str) {
    #[cfg(any(target_os = "macos", target_os = "linux"))]
    if let Some(id) = _value.strip_prefix(KEYRING_PREFIX) {
        if keyring_entry(id).is_ok_and(|entry| {
            matches!(
                entry.delete_credential(),
                Ok(()) | Err(keyring::Error::NoEntry)
            )
        }) {
            return;
        }
        tracing::warn!("无法删除系统凭据库中的旧 PRAgent 凭据");
    }
}

// 新旧凭据使用不同引用。只有文件提交成功后才回收旧凭据，写失败则回收本次新建项。
#[derive(Default)]
pub(crate) struct SecretWrites(Vec<String>);

impl SecretWrites {
    pub(crate) fn protect(&mut self, value: &str) -> AppResult<String> {
        #[cfg(windows)]
        return Ok(dpapi::protect(value)?);

        #[cfg(any(target_os = "macos", target_os = "linux"))]
        {
            let id = uuid::Uuid::new_v4().to_string();
            keyring_entry(&id)?
                .set_password(value)
                .map_err(|_| keyring_unavailable())?;
            let reference = format!("{KEYRING_PREFIX}{id}");
            self.0.push(reference.clone());
            Ok(reference)
        }
        #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
        Err(AppError::InvalidArg("此系统不支持保存本地凭据".into()))
    }

    pub(crate) fn commit(mut self) {
        self.0.clear();
    }
}

impl Drop for SecretWrites {
    fn drop(&mut self) {
        for reference in &self.0 {
            remove_secret(reference);
        }
    }
}
