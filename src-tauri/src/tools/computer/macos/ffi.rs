//! macOS 原生桌面框架安全 FFI 封装：CoreFoundation / CoreGraphics / ApplicationServices (AXUIElement)。
//! 仅使用 macOS 10.15+ ABI 稳定的系统框架，无额外第三方 crate 依赖；所有 CF/AX/CG 对象由 RAII 持有并释放。

use std::ffi::{c_char, c_void};
use std::ptr;

pub(super) type CFTypeRef = *const c_void;
pub(super) type CFArrayRef = *const c_void;
pub(super) type CFDictionaryRef = *const c_void;
pub(super) type CFStringRef = *const c_void;
pub(super) type CFNumberRef = *const c_void;
pub(super) type CFBooleanRef = *const c_void;
pub(super) type CFAllocatorRef = *const c_void;
pub(super) type CFIndex = isize;
pub(super) type CFTypeID = usize;
pub(super) type CFStringEncoding = u32;

pub(super) type CGWindowID = u32;
pub(super) type CGWindowListOption = u32;
pub(super) type CGEventRef = *mut c_void;
pub(super) type CGEventSourceRef = *const c_void;
pub(super) type CGEventType = u32;
pub(super) type CGMouseButton = u32;
pub(super) type CGEventTapLocation = u32;
pub(super) type CGEventFlags = u64;
pub(super) type CGEventField = u32;
pub(super) type CGScrollEventUnit = u32;
pub(super) type CGDirectDisplayID = u32;
pub(super) type CGKeyCode = u16;
pub(super) type UniChar = u16;

pub(super) type AXUIElementRef = *const c_void;
pub(super) type AXValueRef = *const c_void;
pub(super) type AXError = i32;
pub(super) type AXValueType = u32;

pub(super) const K_CF_STRING_ENCODING_UTF8: CFStringEncoding = 0x0800_0100;
pub(super) const K_CF_NUMBER_SINT64_TYPE: i32 = 4;
pub(super) const K_CF_NUMBER_FLOAT64_TYPE: i32 = 6;

pub(super) const K_CG_WINDOW_LIST_OPTION_ALL: CGWindowListOption = 0;
pub(super) const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: CGWindowListOption = 1 << 0;
pub(super) const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: CGWindowListOption = 1 << 4;

pub(super) const K_CG_HID_EVENT_TAP: CGEventTapLocation = 0;
pub(super) const K_CG_EVENT_LEFT_MOUSE_DOWN: CGEventType = 1;
pub(super) const K_CG_EVENT_LEFT_MOUSE_UP: CGEventType = 2;
pub(super) const K_CG_EVENT_RIGHT_MOUSE_DOWN: CGEventType = 3;
pub(super) const K_CG_EVENT_RIGHT_MOUSE_UP: CGEventType = 4;
pub(super) const K_CG_EVENT_MOUSE_MOVED: CGEventType = 5;
pub(super) const K_CG_EVENT_LEFT_MOUSE_DRAGGED: CGEventType = 6;
pub(super) const K_CG_EVENT_RIGHT_MOUSE_DRAGGED: CGEventType = 7;
pub(super) const K_CG_EVENT_OTHER_MOUSE_DOWN: CGEventType = 25;
pub(super) const K_CG_EVENT_OTHER_MOUSE_UP: CGEventType = 26;
pub(super) const K_CG_EVENT_OTHER_MOUSE_DRAGGED: CGEventType = 27;

pub(super) const K_CG_MOUSE_BUTTON_LEFT: CGMouseButton = 0;
pub(super) const K_CG_MOUSE_BUTTON_RIGHT: CGMouseButton = 1;
pub(super) const K_CG_MOUSE_BUTTON_CENTER: CGMouseButton = 2;

pub(super) const K_CG_SCROLL_EVENT_UNIT_LINE: CGScrollEventUnit = 1;
pub(super) const K_CG_MOUSE_EVENT_CLICK_STATE: CGEventField = 1;

pub(super) const K_CG_EVENT_FLAG_MASK_SHIFT: CGEventFlags = 0x0002_0000;
pub(super) const K_CG_EVENT_FLAG_MASK_CONTROL: CGEventFlags = 0x0004_0000;
pub(super) const K_CG_EVENT_FLAG_MASK_ALTERNATE: CGEventFlags = 0x0008_0000;
pub(super) const K_CG_EVENT_FLAG_MASK_COMMAND: CGEventFlags = 0x0010_0000;

pub(super) const K_AX_ERROR_SUCCESS: AXError = 0;
const K_AX_ERROR_FAILURE: AXError = -25200;
const K_AX_ERROR_ATTRIBUTE_UNSUPPORTED: AXError = -25205;
const K_AX_ERROR_NO_VALUE: AXError = -25212;
pub(super) const K_AX_VALUE_TYPE_CG_POINT: AXValueType = 1;
pub(super) const K_AX_VALUE_TYPE_CG_SIZE: AXValueType = 2;

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct CGPoint {
    pub(super) x: f64,
    pub(super) y: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct CGSize {
    pub(super) width: f64,
    pub(super) height: f64,
}

#[repr(C)]
#[derive(Debug, Clone, Copy, Default)]
pub(super) struct CGRect {
    pub(super) origin: CGPoint,
    pub(super) size: CGSize,
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    pub(super) fn CFRelease(cf: CFTypeRef);
    pub(super) fn CFRetain(cf: CFTypeRef) -> CFTypeRef;
    pub(super) fn CFGetTypeID(cf: CFTypeRef) -> CFTypeID;

    pub(super) fn CFStringGetTypeID() -> CFTypeID;
    pub(super) fn CFStringCreateWithBytes(
        alloc: CFAllocatorRef,
        bytes: *const u8,
        num_bytes: CFIndex,
        encoding: CFStringEncoding,
        is_external_representation: u8,
    ) -> CFStringRef;
    pub(super) fn CFStringGetLength(the_string: CFStringRef) -> CFIndex;
    pub(super) fn CFStringGetMaximumSizeForEncoding(
        length: CFIndex,
        encoding: CFStringEncoding,
    ) -> CFIndex;
    pub(super) fn CFStringGetCString(
        the_string: CFStringRef,
        buffer: *mut c_char,
        buffer_size: CFIndex,
        encoding: CFStringEncoding,
    ) -> u8;

    pub(super) fn CFNumberGetTypeID() -> CFTypeID;
    pub(super) fn CFNumberGetValue(
        number: CFNumberRef,
        the_type: i32,
        value_ptr: *mut c_void,
    ) -> u8;

    pub(super) fn CFBooleanGetTypeID() -> CFTypeID;
    pub(super) fn CFBooleanGetValue(boolean: CFBooleanRef) -> u8;

    pub(super) fn CFArrayGetTypeID() -> CFTypeID;
    pub(super) fn CFArrayGetCount(the_array: CFArrayRef) -> CFIndex;
    pub(super) fn CFArrayGetValueAtIndex(the_array: CFArrayRef, idx: CFIndex) -> CFTypeRef;

    pub(super) fn CFDictionaryGetTypeID() -> CFTypeID;
    pub(super) fn CFDictionaryGetValue(the_dict: CFDictionaryRef, key: CFTypeRef) -> CFTypeRef;
}

#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    pub(super) fn CGWindowListCopyWindowInfo(
        option: CGWindowListOption,
        relative_to_window: CGWindowID,
    ) -> CFArrayRef;
    pub(super) fn CGRectMakeWithDictionaryRepresentation(
        dict: CFDictionaryRef,
        rect: *mut CGRect,
    ) -> u8;
    pub(super) fn CGMainDisplayID() -> CGDirectDisplayID;
    pub(super) fn CGDisplayBounds(display: CGDirectDisplayID) -> CGRect;
    pub(super) fn CGPreflightScreenCaptureAccess() -> u8;
    pub(super) fn CGRequestScreenCaptureAccess() -> u8;

    pub(super) fn CGEventCreateMouseEvent(
        source: CGEventSourceRef,
        mouse_type: CGEventType,
        mouse_cursor_position: CGPoint,
        mouse_button: CGMouseButton,
    ) -> CGEventRef;
    pub(super) fn CGEventCreateKeyboardEvent(
        source: CGEventSourceRef,
        virtual_key: CGKeyCode,
        key_down: u8,
    ) -> CGEventRef;
    pub(super) fn CGEventCreateScrollWheelEvent(
        source: CGEventSourceRef,
        units: CGScrollEventUnit,
        wheel_count: u32,
        wheel1: i32,
        ...
    ) -> CGEventRef;
    pub(super) fn CGEventKeyboardSetUnicodeString(
        event: CGEventRef,
        string_length: usize,
        unicode_string: *const UniChar,
    );
    pub(super) fn CGEventSetFlags(event: CGEventRef, flags: CGEventFlags);
    pub(super) fn CGEventSetIntegerValueField(event: CGEventRef, field: CGEventField, value: i64);
    pub(super) fn CGEventPost(tap: CGEventTapLocation, event: CGEventRef);
    pub(super) fn CGEventPostToPid(pid: i32, event: CGEventRef);
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    pub(super) fn AXIsProcessTrusted() -> u8;
    pub(super) fn AXUIElementGetTypeID() -> CFTypeID;
    pub(super) fn AXValueGetTypeID() -> CFTypeID;
    pub(super) fn AXUIElementCreateApplication(pid: i32) -> AXUIElementRef;
    pub(super) fn AXUIElementCopyAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: *mut CFTypeRef,
    ) -> AXError;
    pub(super) fn AXUIElementSetAttributeValue(
        element: AXUIElementRef,
        attribute: CFStringRef,
        value: CFTypeRef,
    ) -> AXError;
    pub(super) fn AXUIElementPerformAction(element: AXUIElementRef, action: CFStringRef)
        -> AXError;
    pub(super) fn AXValueGetValue(
        value: AXValueRef,
        the_type: AXValueType,
        value_ptr: *mut c_void,
    ) -> u8;
}

/// RAII 包装：析构时自动调用 `CFRelease`。
pub(super) struct CfOwned(CFTypeRef);

impl CfOwned {
    pub(super) unsafe fn from_owned(ptr: CFTypeRef) -> Option<Self> {
        (!ptr.is_null()).then_some(Self(ptr))
    }

    pub(super) fn as_ptr(&self) -> CFTypeRef {
        self.0
    }
}

impl Drop for CfOwned {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { CFRelease(self.0) };
        }
    }
}

pub(super) fn cf_string(s: &str) -> Option<CfOwned> {
    unsafe {
        let ptr = CFStringCreateWithBytes(
            ptr::null(),
            s.as_ptr(),
            s.len() as CFIndex,
            K_CF_STRING_ENCODING_UTF8,
            0,
        );
        CfOwned::from_owned(ptr)
    }
}

pub(super) unsafe fn read_cf_string(ptr: CFTypeRef) -> Option<String> {
    if ptr.is_null() || CFGetTypeID(ptr) != CFStringGetTypeID() {
        return None;
    }
    let len = CFStringGetLength(ptr);
    let max_size = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8) + 1;
    let mut buf = vec![0u8; max_size.max(1) as usize];
    if CFStringGetCString(
        ptr,
        buf.as_mut_ptr() as *mut c_char,
        buf.len() as CFIndex,
        K_CF_STRING_ENCODING_UTF8,
    ) == 0
    {
        return None;
    }
    let end = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
    // CFString 允许内嵌 NUL。不能将 C 字符串的前缀当作完整标识或完整读回值。
    let text = String::from_utf8(buf[..end].to_vec()).ok()?;
    (text.encode_utf16().count() == len as usize).then_some(text)
}

pub(super) unsafe fn read_cf_i64(ptr: CFTypeRef) -> Option<i64> {
    if ptr.is_null() || CFGetTypeID(ptr) != CFNumberGetTypeID() {
        return None;
    }
    let mut out = 0i64;
    (CFNumberGetValue(
        ptr,
        K_CF_NUMBER_SINT64_TYPE,
        &mut out as *mut i64 as *mut c_void,
    ) != 0)
        .then_some(out)
}

pub(super) unsafe fn read_cf_bool(ptr: CFTypeRef) -> Option<bool> {
    if ptr.is_null() || CFGetTypeID(ptr) != CFBooleanGetTypeID() {
        return None;
    }
    Some(CFBooleanGetValue(ptr) != 0)
}

pub(super) unsafe fn dict_get(dict: CFDictionaryRef, key: &str) -> CFTypeRef {
    let Some(k) = cf_string(key) else {
        return ptr::null();
    };
    CFDictionaryGetValue(dict, k.as_ptr())
}

/// 只有不支持的可选属性或无值才是正常缺失。通信失败、元素失效不能证明子树为空。
pub(super) unsafe fn ax_attr_checked(
    element: AXUIElementRef,
    attr: &str,
) -> Result<Option<CfOwned>, AXError> {
    let name = cf_string(attr).ok_or(K_AX_ERROR_FAILURE)?;
    let mut out: CFTypeRef = ptr::null();
    match AXUIElementCopyAttributeValue(element, name.as_ptr(), &mut out) {
        K_AX_ERROR_SUCCESS => CfOwned::from_owned(out).map(Some).ok_or(K_AX_ERROR_FAILURE),
        K_AX_ERROR_ATTRIBUTE_UNSUPPORTED | K_AX_ERROR_NO_VALUE => Ok(None),
        err => Err(err),
    }
}

pub(super) unsafe fn ax_attr(element: AXUIElementRef, attr: &str) -> Option<CfOwned> {
    ax_attr_checked(element, attr).ok().flatten()
}

pub(super) unsafe fn ax_point(element: AXUIElementRef, attr: &str) -> Option<CGPoint> {
    let val = ax_attr(element, attr)?;
    if CFGetTypeID(val.as_ptr()) != AXValueGetTypeID() {
        return None;
    }
    let mut pt = CGPoint::default();
    (AXValueGetValue(
        val.as_ptr(),
        K_AX_VALUE_TYPE_CG_POINT,
        &mut pt as *mut CGPoint as *mut c_void,
    ) != 0)
        .then_some(pt)
}

pub(super) unsafe fn ax_size(element: AXUIElementRef, attr: &str) -> Option<CGSize> {
    let val = ax_attr(element, attr)?;
    if CFGetTypeID(val.as_ptr()) != AXValueGetTypeID() {
        return None;
    }
    let mut sz = CGSize::default();
    (AXValueGetValue(
        val.as_ptr(),
        K_AX_VALUE_TYPE_CG_SIZE,
        &mut sz as *mut CGSize as *mut c_void,
    ) != 0)
        .then_some(sz)
}

pub(super) unsafe fn ax_perform_action(
    element: AXUIElementRef,
    action: &str,
) -> Result<(), String> {
    let name = cf_string(action).ok_or("failed to allocate CFString")?;
    let err = AXUIElementPerformAction(element, name.as_ptr());
    if err != K_AX_ERROR_SUCCESS {
        return Err(format!(
            "AXUIElementPerformAction({action}) failed: AXError {err}"
        ));
    }
    Ok(())
}

pub(super) unsafe fn ax_set_string(
    element: AXUIElementRef,
    attr: &str,
    value: &str,
) -> Result<(), String> {
    let name = cf_string(attr).ok_or("failed to allocate attribute CFString")?;
    let cf_val = cf_string(value).ok_or("failed to allocate value CFString")?;
    let err = AXUIElementSetAttributeValue(element, name.as_ptr(), cf_val.as_ptr());
    if err != K_AX_ERROR_SUCCESS {
        return Err(format!(
            "AXUIElementSetAttributeValue({attr}) failed: AXError {err}"
        ));
    }
    Ok(())
}
