// Adapted from Freefall `clients/windows/src/win/capture.rs`, `win/jpeg.rs`
// and `frame.rs` (https://github.com/walidboulanouar/freefall, commit
// 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a, MIT License; see
// `src-tauri/third-party/freefall-LICENSE` and Freefall-NOTICE.md).
// Changes: per-window-only capture, no monitor/full-screen fallback,
// cancellation checked while waiting, reusable single-window capture sessions
// whose COM/graphics resources are owned by one dedicated capture thread.

//! Capture exactly one selected top-level window with Windows.Graphics.Capture
//! (`CreateForWindow`), read it back through D3D11, keep only the newest raw
//! frame in a bounded cache and encode JPEG with WIC only when a frame is
//! published. A reusable `WindowCapture` session keeps the D3D11 device, frame
//! pool/session and lazy WIC factory for repeated reads of the same window on
//! its capture thread; the standard one-shot path drops its session right after
//! the single read. Continuous sampling is only started explicitly for the
//! selected window through its settings path and rechecks permission, bounds
//! and cancellation; anything other than that window is never captured.

#[cfg(test)]
use std::borrow::Cow;
use std::mem::ManuallyDrop;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use tokio_util::sync::CancellationToken;
use windows::core::{w, Interface, GUID, PWSTR};
use windows::Graphics::Capture::{
    Direct3D11CaptureFramePool, GraphicsCaptureItem, GraphicsCaptureSession,
};
use windows::Graphics::DirectX::Direct3D11::IDirect3DDevice;
use windows::Graphics::DirectX::DirectXPixelFormat;
use windows::Graphics::SizeInt32;
use windows::Win32::Foundation::{HGLOBAL, HMODULE};
use windows::Win32::Graphics::Direct3D::D3D_DRIVER_TYPE_HARDWARE;
use windows::Win32::Graphics::Direct3D11::{
    D3D11CreateDevice, ID3D11Device, ID3D11DeviceContext, ID3D11Multithread, ID3D11Texture2D,
    D3D11_CPU_ACCESS_READ, D3D11_CREATE_DEVICE_BGRA_SUPPORT, D3D11_MAPPED_SUBRESOURCE,
    D3D11_MAP_READ, D3D11_SDK_VERSION, D3D11_TEXTURE2D_DESC, D3D11_USAGE_STAGING,
};
use windows::Win32::Graphics::Dxgi::IDXGIDevice;
use windows::Win32::Graphics::Imaging::{
    CLSID_WICImagingFactory, GUID_ContainerFormatJpeg, GUID_WICPixelFormat24bppBGR,
    IWICBitmapFrameEncode, IWICImagingFactory, WICBitmapEncoderNoCache,
};
use windows::Win32::System::Com::StructuredStorage::{
    CreateStreamOnHGlobal, IPropertyBag2, PROPBAG2,
};
use windows::Win32::System::Com::{
    CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED, STATFLAG_NONAME,
    STATSTG, STREAM_SEEK_SET,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::System::Variant::{VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_R4};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;

use super::{same_window, window, Target};

mod sampler;

#[cfg(test)]
use sampler::SampleStats;
use sampler::Sampling;

const FORMAT: DirectXPixelFormat = DirectXPixelFormat::B8G8R8A8UIntNormalized;
const FIRST_FRAME_WAIT: Duration = Duration::from_secs(2);
/// 首帧后最多采样这段时间；超时仍返回最新画面并标记未静止。
const FRAME_SETTLE_WAIT: Duration = Duration::from_millis(250);
/// WGC 在静态窗口上不一定重复投递帧；无新帧达到此时长视为画面静止。
const FRAME_QUIET_WAIT: Duration = Duration::from_millis(150);
/// Long edge of the returned screenshot; model coordinates refer to this image.
const MAX_EDGE: u32 = 1920;
const QUALITY: f32 = 0.7;

pub(super) struct Captured {
    pub(super) width: u32,
    pub(super) height: u32,
    pub(super) jpeg: Vec<u8>,
    pub(super) frame_settled: bool,
    pub(super) tiles: PixelTiles,
}

/// 只保留已发布画面的分块摘要，不缓存第二张原图。与反馈用的 4×4 变化提示无关。
#[derive(Debug)]
#[cfg_attr(test, derive(Default))]
pub(super) struct PixelTiles {
    width: u32,
    height: u32,
    cells: Vec<u64>,
}

impl PixelTiles {
    const EDGE: u32 = 32;

    fn new(image: &Bgra) -> Self {
        let mut cells = Vec::new();
        for y in 0..image.height.div_ceil(Self::EDGE) {
            for x in 0..image.width.div_ceil(Self::EDGE) {
                cells.push(Self::tile(image, x, y));
            }
        }
        Self {
            width: image.width,
            height: image.height,
            cells,
        }
    }

    fn tile(image: &Bgra, x: u32, y: u32) -> u64 {
        use std::hash::{DefaultHasher, Hasher};
        let mut hash = DefaultHasher::new();
        let left = x * Self::EDGE;
        let right = (left + Self::EDGE).min(image.width);
        for row in y * Self::EDGE..((y + 1) * Self::EDGE).min(image.height) {
            let start = ((row * image.width + left) * 4) as usize;
            hash.write(&image.data[start..start + ((right - left) * 4) as usize]);
        }
        hash.finish()
    }

    /// 落点块和相邻块都必须未变。远处的时钟等变化不能使静止落点永远无法操作。
    fn matches(&self, image: &Bgra, points: &[(u32, u32)]) -> bool {
        let cols = self.width.div_ceil(Self::EDGE);
        let rows = self.height.div_ceil(Self::EDGE);
        (image.width, image.height) == (self.width, self.height)
            && points.iter().all(|&(x, y)| {
                if x >= self.width || y >= self.height {
                    return false;
                }
                let (cx, cy) = (x / Self::EDGE, y / Self::EDGE);
                (cy.saturating_sub(1)..(cy + 2).min(rows)).all(|ty| {
                    (cx.saturating_sub(1)..(cx + 2).min(cols)).all(|tx| {
                        self.cells[(ty * cols + tx) as usize] == Self::tile(image, tx, ty)
                    })
                })
            })
    }
}

/// Metadata for the cached latest raw frame. `seq` is assigned at sample time
/// and `captured_at` is the frame's render time (WGC `SystemRelativeTime`
/// mapped to `Instant`), not the later dequeue or encoding time.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) struct FrameInfo {
    pub(super) seq: u64,
    pub(super) captured_at: Instant,
    pub(super) width: u32,
    pub(super) height: u32,
    /// 最新采样内容与上一帧不同（首帧或暂停恢复后的首帧视为变化）。
    changed: bool,
    /// 稳定线索：内容相同的后续帧，或变化帧在静止窗口后落稳。
    pub(super) settled: bool,
}

/// A JPEG encoded on demand from the cached raw frame.
#[derive(Debug)]
pub(super) struct PublishedFrame {
    pub(super) frame: FrameInfo,
    pub(super) jpeg: Vec<u8>,
    /// 分块摘要与编码使用同一份缓存 BGRA；普通单张也只在发布时计算一次。
    pub(super) tiles: PixelTiles,
}

pub(super) fn continuous_permission(path: Option<&Path>) -> Result<(), String> {
    let Some(path) = path else {
        return Ok(());
    };
    let allowed = crate::config::settings::load_settings(path)
        .is_ok_and(|settings| settings.allows_computer_sampling());
    if allowed {
        Ok(())
    } else {
        Err("Continuous observation permission is no longer available.".into())
    }
}

fn err(what: &'static str) -> impl Fn(windows::core::Error) -> String {
    move |e| format!("capture: {what}: {e}")
}

fn capture_unavailable(session: Option<u32>, supported: Result<bool, String>) -> Option<String> {
    if session == Some(0) {
        return Some(
            "capture: PRAgent is running in Windows session 0 (a service or non-desktop session), which has no desktop to capture".into(),
        );
    }
    match supported {
        Ok(true) => None,
        Ok(false) => Some(
            "capture: Windows.Graphics.Capture is not available in this session; it needs an interactive Windows 10 1903+ desktop with a display driver".into(),
        ),
        Err(e) => Some(format!("capture: the Windows.Graphics.Capture check failed: {e}")),
    }
}

struct D3d {
    device: ID3D11Device,
    context: ID3D11DeviceContext,
    winrt: IDirect3DDevice,
}

impl D3d {
    fn new() -> Result<D3d, String> {
        let mut device: Option<ID3D11Device> = None;
        let mut context: Option<ID3D11DeviceContext> = None;
        // SAFETY: out pointers are valid for the call.
        unsafe {
            D3D11CreateDevice(
                None,
                D3D_DRIVER_TYPE_HARDWARE,
                HMODULE::default(),
                D3D11_CREATE_DEVICE_BGRA_SUPPORT,
                None,
                D3D11_SDK_VERSION,
                Some(&mut device),
                None,
                Some(&mut context),
            )
        }
        .map_err(err("D3D11 device"))?;
        let device = device.ok_or("capture: no D3D11 device")?;
        let context = context.ok_or("capture: no D3D11 context")?;
        let guard: ID3D11Multithread = context.cast().map_err(err("D3D11 multithread"))?;
        // SAFETY: valid context; only sets a flag.
        let _ = unsafe { guard.SetMultithreadProtected(true) };
        let dxgi: IDXGIDevice = device.cast().map_err(err("DXGI device"))?;
        // SAFETY: valid DXGI device.
        let winrt: IDirect3DDevice = unsafe { CreateDirect3D11DeviceFromDXGIDevice(&dxgi) }
            .and_then(|i| i.cast())
            .map_err(err("WinRT device"))?;
        let d3d = D3d {
            device,
            context,
            winrt,
        };
        #[cfg(test)]
        probe::D3D_INITS.fetch_add(1, Ordering::SeqCst);
        Ok(d3d)
    }

    fn ensure_ready(&self) -> Result<(), String> {
        // SAFETY: plain query on the D3D11 device owned by this thread.
        unsafe { self.device.GetDeviceRemovedReason() }.map_err(err("device removed"))
    }

    fn read(&self, texture: &ID3D11Texture2D, size: SizeInt32) -> Result<Bgra, String> {
        let mut desc = D3D11_TEXTURE2D_DESC::default();
        // SAFETY: staging texture is created, copied, mapped and unmapped on
        // this thread and read only while mapped.
        unsafe {
            texture.GetDesc(&mut desc);
            desc.Usage = D3D11_USAGE_STAGING;
            desc.BindFlags = 0;
            desc.CPUAccessFlags = D3D11_CPU_ACCESS_READ.0 as u32;
            desc.MiscFlags = 0;
            let mut staging: Option<ID3D11Texture2D> = None;
            self.device
                .CreateTexture2D(&desc, None, Some(&mut staging))
                .map_err(err("staging texture"))?;
            let staging = staging.ok_or("capture: no staging texture")?;
            self.context.CopyResource(&staging, texture);
            let mut mapped = D3D11_MAPPED_SUBRESOURCE::default();
            self.context
                .Map(&staging, 0, D3D11_MAP_READ, 0, Some(&mut mapped))
                .map_err(err("map"))?;
            let w = (size.Width.max(1) as u32).min(desc.Width);
            let h = (size.Height.max(1) as u32).min(desc.Height);
            let pitch = mapped.RowPitch as usize;
            let row = w as usize * 4;
            let img = if mapped.pData.is_null() || h == 0 || row == 0 || pitch < row {
                Err("capture: short texture readback".into())
            } else {
                let len = pitch * (h as usize - 1) + row;
                let bytes = std::slice::from_raw_parts(mapped.pData as *const u8, len);
                Bgra::from_rows(w, h, pitch, bytes)
            };
            self.context.Unmap(&staging, 0);
            img
        }
    }
}

struct Stream {
    pool: Direct3D11CaptureFramePool,
    session: GraphicsCaptureSession,
}

impl Stream {
    fn open(d3d: &D3d, item: GraphicsCaptureItem) -> Result<Stream, String> {
        let size = item.Size().map_err(err("item size"))?;
        if !has_pixels(size.Width, size.Height) {
            return Err("capture: target window has no content to capture".into());
        }
        let pool = Direct3D11CaptureFramePool::CreateFreeThreaded(&d3d.winrt, FORMAT, 2, size)
            .map_err(err("frame pool"))?;
        let session = pool.CreateCaptureSession(&item).map_err(err("session"))?;
        session.StartCapture().map_err(err("start"))?;
        #[cfg(test)]
        probe::POOL_INITS.fetch_add(1, Ordering::SeqCst);
        Ok(Stream { pool, session })
    }

    /// Reads the newest settled frame. `baseline` is the cached last frame for
    /// this window: a static window may stop delivering frames, so after the
    /// quiet window the unchanged baseline is returned without rebuilding WGC.
    fn next_frame(
        &mut self,
        d3d: &D3d,
        cancel: &CancellationToken,
        mut baseline: Option<Bgra>,
    ) -> Result<(Bgra, bool), String> {
        let started = Instant::now();
        let first_deadline = started + FIRST_FRAME_WAIT;
        let mut settle_deadline = None;
        let mut last_frame_at = None;
        let mut previous: Option<Bgra> = None;
        loop {
            if cancel.is_cancelled() {
                return Err("cancelled".into());
            }
            let mut newest = None;
            loop {
                match self.pool.TryGetNextFrame() {
                    Ok(f) => {
                        if let Some(old) = newest.replace(f) {
                            let _ = old.Close();
                        }
                    }
                    // An empty error is the projection's null result: no frame
                    // is currently available. Real device/frame errors must
                    // not be mistaken for a static window.
                    Err(e) if e.code().0 == 0 => break,
                    Err(e) => return Err(err("next frame")(e)),
                }
            }
            if let Some(f) = newest {
                let content = f.ContentSize().map_err(err("content size"))?;
                let result = if has_pixels(content.Width, content.Height) {
                    (|| {
                        let surface = f.Surface().map_err(err("surface"))?;
                        let access: IDirect3DDxgiInterfaceAccess =
                            surface.cast().map_err(err("surface access"))?;
                        // SAFETY: the surface wraps a D3D11 texture on our device.
                        let texture: ID3D11Texture2D =
                            unsafe { access.GetInterface() }.map_err(err("texture"))?;
                        d3d.read(&texture, content)
                    })()
                } else {
                    Err("capture: target window has no content to capture".into())
                };
                let _ = f.Close();
                let img = result?;
                if previous
                    .as_ref()
                    .or(baseline.as_ref())
                    .is_some_and(|previous| previous.same_pixels(&img))
                {
                    return Ok((img, true));
                }
                let now = Instant::now();
                previous = Some(img);
                baseline = None;
                last_frame_at = Some(now);
                settle_deadline.get_or_insert(now + FRAME_SETTLE_WAIT);
            }
            if cancel.is_cancelled() {
                return Err("cancelled".into());
            }
            let now = Instant::now();
            if last_frame_at.is_some_and(|last| frame_quiet(now.duration_since(last))) {
                return Ok((
                    previous.expect("a captured frame precedes the quiet window"),
                    true,
                ));
            }
            if settle_deadline.is_some_and(|deadline| now >= deadline) {
                return Ok((
                    previous.expect("a settle deadline follows a captured frame"),
                    false,
                ));
            }
            if previous.is_none() && frame_quiet(now.duration_since(started)) {
                if let Some(baseline) = baseline {
                    d3d.ensure_ready()?;
                    return Ok((baseline, true));
                }
                if now >= first_deadline {
                    break;
                }
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        Err("capture: Windows.Graphics.Capture sent no frame; the window may be minimized or DWM is not composing it".into())
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        let _ = self.session.Close();
        let _ = self.pool.Close();
    }
}

fn capture_support() -> Result<(), String> {
    let mut session = 0u32;
    // SAFETY: plain out-parameter call on this process's own id.
    let session = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) }
        .ok()
        .map(|_| session);
    let supported = GraphicsCaptureSession::IsSupported()
        .map_err(|e| format!("{} ({:#010x})", e.message(), e.code().0));
    match capture_unavailable(session, supported) {
        Some(why) => Err(why),
        None => Ok(()),
    }
}

/// Standard one-shot capture. Resources are created on the dedicated capture
/// thread and released when this session is dropped before returning.
pub(super) fn capture_window(
    target: &Target,
    cancel: &CancellationToken,
) -> Result<Captured, String> {
    let mut session = WindowCapture::start(target, cancel)?;
    session.capture(target, cancel)
}

/// 弹性抓窗：优先走 Windows.Graphics.Capture；失败（如 Win10 `0x80004002`、
/// 远程会话、无 frame 超时或非合成窗口）时仅回退到 `PrintWindow(PW_RENDERFULLCONTENT)`。
/// 不回退到屏幕区域 BitBlt，避免把其他窗口/桌面内容发送给模型。
pub(super) fn capture_window_resilient(
    target: &Target,
    cancel: &CancellationToken,
) -> Result<(Captured, &'static str), String> {
    match capture_window(target, cancel) {
        Ok(captured) => Ok((captured, "wgc")),
        Err(wgc_err) if !cancel.is_cancelled() => {
            if let Ok(captured) = capture_window_printwindow(target) {
                return Ok((captured, "print-window"));
            }
            Err(wgc_err)
        }
        Err(err) => Err(err),
    }
}

fn capture_window_printwindow(target: &Target) -> Result<Captured, String> {
    use windows::Win32::Graphics::Gdi::{
        CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC, GetDIBits,
        ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
    };
    use windows::Win32::Storage::Xps::{PrintWindow, PRINT_WINDOW_FLAGS};

    let state = window::validate_target(target)?;
    let [_, _, w, h] = state.bounds;
    if w <= 0 || h <= 0 {
        return Err("capture: target window has no visible area".into());
    }
    let hwnd = window::hwnd(target.hwnd);
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.0.is_null() {
            return Err("capture: GetDC failed".into());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let bmp = CreateCompatibleBitmap(screen_dc, w, h);
        let _ = ReleaseDC(None, screen_dc);
        if mem_dc.0.is_null() || bmp.0.is_null() {
            if !bmp.0.is_null() {
                let _ = DeleteObject(bmp.into());
            }
            if !mem_dc.0.is_null() {
                let _ = DeleteDC(mem_dc);
            }
            return Err("capture: compatible bitmap creation failed".into());
        }
        let prev = SelectObject(mem_dc, bmp.into());
        // PW_RENDERFULLCONTENT (0x2) 支持 DWM/Chromium/DirectComposition 窗口。
        let ok = PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(2)).as_bool()
            || PrintWindow(hwnd, mem_dc, PRINT_WINDOW_FLAGS(0)).as_bool();
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h, // top-down
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut data = vec![0u8; (w as usize) * (h as usize) * 4];
        let lines = if ok {
            GetDIBits(
                mem_dc,
                bmp,
                0,
                h as u32,
                Some(data.as_mut_ptr().cast()),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };
        let _ = SelectObject(mem_dc, prev);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem_dc);
        if lines <= 0 {
            return Err("capture: PrintWindow returned no pixels".into());
        }
        // PrintWindow 在某些黑屏窗口上返回全 0，检查采样像素避免误判成功。
        if data
            .as_chunks::<64>()
            .0
            .iter()
            .all(|chunk| chunk.iter().take(3).all(|&b| b == 0))
        {
            return Err("capture: PrintWindow returned a blank frame".into());
        }
        let fitted = fit_owned(Bgra {
            width: w as u32,
            height: h as u32,
            data,
        });
        let tiles = PixelTiles::new(&fitted);
        let jpeg = Jpeg::new()?.encode(&fitted)?;
        Ok(Captured {
            width: fitted.width,
            height: fitted.height,
            jpeg,
            frame_settled: true,
            tiles,
        })
    }
}

/// 捕获指定虚拟桌面区域（如全屏或目标显示器），供前台模式与弹出菜单/系统托盘操作使用。
pub(super) fn capture_screen_region(bounds: [i32; 4]) -> Result<Captured, String> {
    use windows::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        SRCCOPY,
    };

    let [x, y, w, h] = bounds;
    if w <= 0 || h <= 0 {
        return Err("capture: screen region has no area".into());
    }
    unsafe {
        let screen_dc = GetDC(None);
        if screen_dc.0.is_null() {
            return Err("capture: GetDC(NULL) failed".into());
        }
        let mem_dc = CreateCompatibleDC(Some(screen_dc));
        let bmp = CreateCompatibleBitmap(screen_dc, w, h);
        if mem_dc.0.is_null() || bmp.0.is_null() {
            let _ = ReleaseDC(None, screen_dc);
            if !bmp.0.is_null() {
                let _ = DeleteObject(bmp.into());
            }
            if !mem_dc.0.is_null() {
                let _ = DeleteDC(mem_dc);
            }
            return Err("capture: screen bitmap creation failed".into());
        }
        let prev = SelectObject(mem_dc, bmp.into());
        let blt_ok = BitBlt(mem_dc, 0, 0, w, h, Some(screen_dc), x, y, SRCCOPY).is_ok();
        let mut bmi = BITMAPINFO {
            bmiHeader: BITMAPINFOHEADER {
                biSize: size_of::<BITMAPINFOHEADER>() as u32,
                biWidth: w,
                biHeight: -h,
                biPlanes: 1,
                biBitCount: 32,
                biCompression: BI_RGB.0,
                ..Default::default()
            },
            ..Default::default()
        };
        let mut data = vec![0u8; (w as usize) * (h as usize) * 4];
        let lines = if blt_ok {
            GetDIBits(
                mem_dc,
                bmp,
                0,
                h as u32,
                Some(data.as_mut_ptr().cast()),
                &mut bmi,
                DIB_RGB_COLORS,
            )
        } else {
            0
        };
        let _ = SelectObject(mem_dc, prev);
        let _ = DeleteObject(bmp.into());
        let _ = DeleteDC(mem_dc);
        let _ = ReleaseDC(None, screen_dc);
        if lines <= 0 {
            return Err("capture: BitBlt screen capture failed".into());
        }
        let fitted = fit_owned(Bgra {
            width: w as u32,
            height: h as u32,
            data,
        });
        let tiles = PixelTiles::new(&fitted);
        let jpeg = Jpeg::new()?.encode(&fitted)?;
        Ok(Captured {
            width: fitted.width,
            height: fitted.height,
            jpeg,
            frame_settled: true,
            tiles,
        })
    }
}

/// 已获授权的坐标输入在提交前仅核对这一窗的落点，不编码、发布或顶替现有的采样会话。
pub(super) fn check_landing(
    target: Target,
    observation: std::sync::Arc<super::Observation>,
    points: Vec<(u32, u32)>,
    cancel: CancellationToken,
) -> Result<(), String> {
    let (reply, response) = mpsc::channel();
    capture_worker()?
        .send(Command::CheckLanding {
            target,
            observation,
            points,
            cancel,
            reply,
        })
        .map_err(|_| "capture: capture thread stopped".to_string())?;
    response
        .recv()
        .map_err(|_| "capture: capture thread stopped".to_string())?
}

/// One selected window bound to the dedicated capture thread. The D3D11
/// device, WGC frame pool/session and WIC factory are reused for repeated reads
/// of that window and dropped on the capture thread when the session ends.
/// Creating it never starts a capture loop; callers must have authorization
/// and visible target state before starting or reading one.
pub(super) struct WindowCapture {
    id: u64,
    commands: Sender<Command>,
}

impl WindowCapture {
    pub(super) fn start(
        target: &Target,
        cancel: &CancellationToken,
    ) -> Result<WindowCapture, String> {
        let commands = capture_worker()?;
        let id = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
        let (reply, response) = mpsc::channel();
        commands
            .send(Command::Begin {
                id,
                target: target.clone(),
                cancel: cancel.clone(),
                reply,
            })
            .map_err(|_| "capture: capture thread stopped".to_string())?;
        response
            .recv()
            .map_err(|_| "capture: capture thread stopped".to_string())??;
        Ok(WindowCapture { id, commands })
    }

    /// Reads one settled frame. Target change, moving/resizing, minimizing or
    /// closing, cancellation and capture failure release this session's
    /// resources on the capture thread and end it; another session must be
    /// started explicitly for the next observation.
    pub(super) fn capture(
        &mut self,
        target: &Target,
        cancel: &CancellationToken,
    ) -> Result<Captured, String> {
        let (reply, response) = mpsc::channel();
        self.commands
            .send(Command::Capture {
                id: self.id,
                target: target.clone(),
                cancel: cancel.clone(),
                reply,
            })
            .map_err(|_| "capture: capture thread stopped".to_string())?;
        response
            .recv()
            .map_err(|_| "capture: capture thread stopped".to_string())?
    }

    #[cfg(test)]
    fn start_sampling(
        target: &Target,
        cancel: &CancellationToken,
    ) -> Result<WindowCapture, String> {
        Self::start_sampling_inner(target, cancel, None)
    }

    /// 按设置路径启动连续单窗采样；采样线程每步重新核对授权、窗口边界和取消。
    pub(super) fn start_sampling_with_settings(
        target: &Target,
        cancel: &CancellationToken,
        settings_path: PathBuf,
    ) -> Result<WindowCapture, String> {
        Self::start_sampling_inner(target, cancel, Some(settings_path))
    }

    fn start_sampling_inner(
        target: &Target,
        cancel: &CancellationToken,
        permission_path: Option<PathBuf>,
    ) -> Result<WindowCapture, String> {
        let commands = capture_worker()?;
        let id = NEXT_SESSION.fetch_add(1, Ordering::Relaxed);
        let (reply, response) = mpsc::channel();
        commands
            .send(Command::StartSampling {
                id,
                target: target.clone(),
                cancel: cancel.clone(),
                permission_path,
                reply,
            })
            .map_err(|_| "capture: capture thread stopped".to_string())?;
        response
            .recv()
            .map_err(|_| "capture: capture thread stopped".to_string())??;
        Ok(WindowCapture { id, commands })
    }

    fn call<T>(
        &self,
        make: impl FnOnce(Sender<Result<T, String>>) -> Command,
    ) -> Result<T, String> {
        let (reply, response) = mpsc::channel();
        self.commands
            .send(make(reply))
            .map_err(|_| "capture: capture thread stopped".to_string())?;
        response
            .recv()
            .map_err(|_| "capture: capture thread stopped".to_string())?
    }

    #[cfg(test)]
    fn pause_sampling(&self) -> Result<(), String> {
        self.call(|reply| Command::PauseSampling { id: self.id, reply })
    }

    #[cfg(test)]
    fn resume_sampling(&self) -> Result<(), String> {
        self.call(|reply| Command::ResumeSampling { id: self.id, reply })
    }

    pub(super) fn latest_frame(&self) -> Result<Option<FrameInfo>, String> {
        self.latest_after(None)
    }

    pub(super) fn latest_after(&self, after: Option<Instant>) -> Result<Option<FrameInfo>, String> {
        self.call(|reply| Command::LatestFrame {
            id: self.id,
            after,
            reply,
        })
    }

    pub(super) fn publish_frame(
        &self,
        after_seq: Option<u64>,
    ) -> Result<Option<PublishedFrame>, String> {
        self.call(|reply| Command::PublishFrame {
            id: self.id,
            after_seq,
            reply,
        })
    }

    #[cfg(test)]
    fn sample_stats(&self) -> Result<SampleStats, String> {
        self.call(|reply| Command::SamplerStats { id: self.id, reply })
    }
}

impl Drop for WindowCapture {
    fn drop(&mut self) {
        let (reply, response) = mpsc::channel();
        if self
            .commands
            .send(Command::End { id: self.id, reply })
            .is_ok()
        {
            let _ = response.recv();
        }
    }
}

static NEXT_SESSION: AtomicU64 = AtomicU64::new(1);

struct ActiveSession {
    id: u64,
    target: Target,
    bounds: [i32; 4],
    cancel: CancellationToken,
    engine: Option<Engine>,
    sampling: Sampling,
    continuous: bool,
    permission_path: Option<PathBuf>,
}

enum Command {
    Begin {
        id: u64,
        target: Target,
        cancel: CancellationToken,
        reply: Sender<Result<(), String>>,
    },
    Capture {
        id: u64,
        target: Target,
        cancel: CancellationToken,
        reply: Sender<Result<Captured, String>>,
    },
    CheckLanding {
        target: Target,
        observation: std::sync::Arc<super::Observation>,
        points: Vec<(u32, u32)>,
        cancel: CancellationToken,
        reply: Sender<Result<(), String>>,
    },
    End {
        id: u64,
        reply: Sender<()>,
    },
    StartSampling {
        id: u64,
        target: Target,
        cancel: CancellationToken,
        permission_path: Option<PathBuf>,
        reply: Sender<Result<(), String>>,
    },
    #[cfg(test)]
    PauseSampling {
        id: u64,
        reply: Sender<Result<(), String>>,
    },
    #[cfg(test)]
    ResumeSampling {
        id: u64,
        reply: Sender<Result<(), String>>,
    },
    LatestFrame {
        id: u64,
        after: Option<Instant>,
        reply: Sender<Result<Option<FrameInfo>, String>>,
    },
    PublishFrame {
        id: u64,
        after_seq: Option<u64>,
        reply: Sender<Result<Option<PublishedFrame>, String>>,
    },
    #[cfg(test)]
    SamplerStats {
        id: u64,
        reply: Sender<Result<SampleStats, String>>,
    },
}

/// Starts the process-wide capture thread lazily on first explicit capture.
/// The thread stays alive so its COM apartment is never torn down right after a
/// single screenshot while WGC may still be finishing asynchronously.
fn capture_worker() -> Result<Sender<Command>, String> {
    static WORKER: Mutex<Option<Sender<Command>>> = Mutex::new(None);
    let mut worker = WORKER
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if let Some(commands) = worker.as_ref() {
        return Ok(commands.clone());
    }
    let (commands, pending) = mpsc::channel();
    thread::Builder::new()
        .name("pragent-window-capture".into())
        .spawn(move || capture_thread(pending))
        .map_err(|e| format!("capture: could not start capture thread: {e}"))?;
    *worker = Some(commands.clone());
    Ok(commands)
}

const IDLE_CHECK_INTERVAL: Duration = Duration::from_millis(100);

fn capture_thread(commands: Receiver<Command>) {
    window::with_thread_dpi(|| {
        // SAFETY: COM stays initialized for this process-wide thread's lifetime
        // so WGC can finish callbacks after a session closes.
        if let Err(error) = unsafe { CoInitializeEx(None, COINIT_MULTITHREADED) }.ok() {
            let message = format!("capture: COM initialization failed: {error}");
            while let Ok(command) = commands.recv() {
                match command {
                    Command::Begin { reply, .. } | Command::CheckLanding { reply, .. } => {
                        let _ = reply.send(Err(message.clone()));
                    }
                    Command::Capture { reply, .. } => {
                        let _ = reply.send(Err(message.clone()));
                    }
                    Command::End { reply, .. } => {
                        let _ = reply.send(());
                    }
                    Command::StartSampling { reply, .. } => {
                        let _ = reply.send(Err(message.clone()));
                    }
                    Command::LatestFrame { reply, .. } => {
                        let _ = reply.send(Err(message.clone()));
                    }
                    Command::PublishFrame { reply, .. } => {
                        let _ = reply.send(Err(message.clone()));
                    }
                    #[cfg(test)]
                    Command::PauseSampling { reply, .. }
                    | Command::ResumeSampling { reply, .. } => {
                        let _ = reply.send(Err(message.clone()));
                    }
                    #[cfg(test)]
                    Command::SamplerStats { reply, .. } => {
                        let _ = reply.send(Err(message.clone()));
                    }
                }
            }
            return;
        }
        let mut active: Option<ActiveSession> = None;
        let mut ended: Option<(u64, String)> = None;
        loop {
            // While resources or sampling state exist, wake briefly to release
            // them if the bound token is cancelled or the target changes. When
            // idle there is no timer and the loop blocks on the next command.
            let wait = active
                .as_ref()
                .and_then(|session| session_wait(session, Instant::now()));
            let command = match wait {
                Some(wait) => match commands.recv_timeout(wait) {
                    Ok(command) => Some(command),
                    Err(mpsc::RecvTimeoutError::Timeout) => {
                        run_tick(&mut active, &mut ended);
                        None
                    }
                    Err(mpsc::RecvTimeoutError::Disconnected) => break,
                },
                None => match commands.recv() {
                    Ok(command) => Some(command),
                    Err(_) => break,
                },
            };
            let Some(command) = command else {
                continue;
            };
            match command {
                Command::Begin {
                    id,
                    target,
                    cancel,
                    reply,
                } => {
                    let result = begin_session(&mut active, &mut ended, id, target, cancel);
                    let _ = reply.send(result);
                }
                Command::Capture {
                    id,
                    target,
                    cancel,
                    reply,
                } => {
                    let result = run_capture(&mut active, id, &target, &cancel);
                    let _ = reply.send(result);
                }
                Command::CheckLanding {
                    target,
                    observation,
                    points,
                    cancel,
                    reply,
                } => {
                    let result = (|| {
                        if cancel.is_cancelled() {
                            return Err("cancelled".into());
                        }
                        if window::validate_target(&target)?.bounds != observation.bounds {
                            return Err(super::STALE_FRAME.into());
                        }
                        let (raw, _) = Engine::new(&target)?.capture_raw(&cancel, None)?;
                        if !observation.tiles.matches(&fit_owned(raw), &points) {
                            return Err("Window content changed near the action; call computer_observe again".into());
                        }
                        Ok(())
                    })();
                    let _ = reply.send(result);
                }
                Command::StartSampling {
                    id,
                    target,
                    cancel,
                    permission_path,
                    reply,
                } => {
                    let result =
                        begin_sampler(&mut active, &mut ended, id, target, cancel, permission_path);
                    let _ = reply.send(result);
                }
                #[cfg(test)]
                Command::PauseSampling { id, reply } => {
                    let result = pause_sampler(&mut active, &mut ended, id);
                    let _ = reply.send(result);
                }
                #[cfg(test)]
                Command::ResumeSampling { id, reply } => {
                    let result = resume_sampler(&mut active, &mut ended, id);
                    let _ = reply.send(result);
                }
                Command::LatestFrame { id, after, reply } => {
                    let result = latest_sampler(&mut active, &mut ended, id, after);
                    let _ = reply.send(result);
                }
                Command::PublishFrame {
                    id,
                    after_seq,
                    reply,
                } => {
                    let result = publish_sampler(&mut active, &mut ended, id, after_seq);
                    let _ = reply.send(result);
                }
                #[cfg(test)]
                Command::SamplerStats { id, reply } => {
                    let result = stats_sampler(&mut active, &mut ended, id);
                    let _ = reply.send(result);
                }
                Command::End { id, reply } => {
                    if active.as_ref().is_some_and(|session| session.id == id) {
                        active = None;
                    }
                    if ended.as_ref().is_some_and(|(ended_id, _)| *ended_id == id) {
                        ended = None;
                    }
                    let _ = reply.send(());
                }
            }
        }
        drop(active);
    });
}

fn session_wait(session: &ActiveSession, now: Instant) -> Option<Duration> {
    if session.continuous {
        #[cfg(test)]
        if session.sampling.is_paused() {
            return Some(IDLE_CHECK_INTERVAL);
        }
        return Some(session.sampling.wait(now).min(IDLE_CHECK_INTERVAL));
    }
    if session.engine.is_some() {
        Some(IDLE_CHECK_INTERVAL)
    } else {
        None
    }
}

fn run_tick(active: &mut Option<ActiveSession>, ended: &mut Option<(u64, String)>) {
    run_continuous_tick(active, ended);
    let expired = active.as_ref().is_some_and(|session| {
        !session.continuous && session.engine.is_some() && idle_expired(session)
    });
    if expired {
        *active = None;
    }
}

fn idle_expired(session: &ActiveSession) -> bool {
    session.cancel.is_cancelled()
        || match window::validate_target(&session.target) {
            Ok(state) => state.bounds != session.bounds,
            Err(_) => true,
        }
}

fn begin_session(
    active: &mut Option<ActiveSession>,
    ended: &mut Option<(u64, String)>,
    id: u64,
    target: Target,
    cancel: CancellationToken,
) -> Result<(), String> {
    // 旧的单次截图在换窗时失效；持续观察只向通过校验的新请求交接。
    if active.as_ref().is_some_and(|session| !session.continuous) {
        *active = None;
    }
    capture_support()?;
    let state = window::validate_target(&target).map_err(|e| format!("capture: {e}"))?;
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    replace_active(active, ended);
    *active = Some(ActiveSession {
        id,
        target,
        bounds: state.bounds,
        cancel,
        engine: None,
        sampling: Sampling::new(),
        continuous: false,
        permission_path: None,
    });
    Ok(())
}

fn replace_active(active: &mut Option<ActiveSession>, ended: &mut Option<(u64, String)>) {
    if let Some(session) = active.as_ref().filter(|s| s.continuous) {
        let id = session.id;
        end_sampler(
            active,
            ended,
            id,
            "capture: sampling session replaced".into(),
        );
    }
}

fn run_capture(
    active: &mut Option<ActiveSession>,
    id: u64,
    target: &Target,
    cancel: &CancellationToken,
) -> Result<Captured, String> {
    let outcome = match active.as_mut() {
        Some(session) if session.id == id && !session.continuous => {
            capture_bound(session, target, cancel)
        }
        _ => return Err("capture: capture session ended; start a new capture".into()),
    };
    if outcome.is_err() {
        *active = None;
    }
    outcome
}

fn capture_bound(
    session: &mut ActiveSession,
    target: &Target,
    cancel: &CancellationToken,
) -> Result<Captured, String> {
    if !same_window(&session.target, target) {
        return Err("capture: target changed; capture session invalidated".into());
    }
    let state = window::validate_target(&session.target).map_err(|e| format!("capture: {e}"))?;
    if state.bounds != session.bounds {
        return Err("capture: window moved or resized; capture session invalidated; call computer_observe again".into());
    }
    if cancel.is_cancelled() || session.cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    if session.engine.is_none() {
        let engine = Engine::new(&session.target)?;
        session.engine = Some(engine);
    }
    let baseline = session.sampling.take_latest_image();
    let (raw, frame_settled) = session
        .engine
        .as_mut()
        .expect("capture engine was initialized")
        .capture_raw(cancel, baseline)?;
    if cancel.is_cancelled() || session.cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    let fitted = fit_owned(raw);
    session.sampling.on_frame(fitted, Instant::now())?;
    let published =
        publish_session(session, None)?.ok_or("capture: no frame was cached for publishing")?;
    if cancel.is_cancelled() || session.cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    let after = window::validate_target(&session.target).map_err(|e| format!("capture: {e}"))?;
    if after.bounds != session.bounds {
        return Err(
            "capture: window moved or resized during capture; call computer_observe again".into(),
        );
    }
    Ok(Captured {
        width: published.frame.width,
        height: published.frame.height,
        jpeg: published.jpeg,
        tiles: published.tiles,
        frame_settled,
    })
}

/// Encodes the cached latest raw frame on demand through the session's lazy
/// WIC factory. The standard one-shot path and the continuous publisher share
/// this so sampling and encoding always use the same cached frame.
fn publish_session(
    session: &mut ActiveSession,
    after_seq: Option<u64>,
) -> Result<Option<PublishedFrame>, String> {
    continuous_permission(session.permission_path.as_deref())?;
    let published = {
        let ActiveSession {
            engine, sampling, ..
        } = session;
        sampling.publish(after_seq, Instant::now(), |image| match engine.as_mut() {
            Some(engine) => engine.encode(image),
            None => Err("capture: capture engine is not ready".to_string()),
        })?
    };
    continuous_permission(session.permission_path.as_deref())?;
    Ok(published)
}

fn begin_sampler(
    active: &mut Option<ActiveSession>,
    ended: &mut Option<(u64, String)>,
    id: u64,
    target: Target,
    cancel: CancellationToken,
    permission_path: Option<PathBuf>,
) -> Result<(), String> {
    continuous_permission(permission_path.as_deref())?;
    capture_support()?;
    let state = window::validate_target(&target).map_err(|e| format!("capture: {e}"))?;
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    replace_active(active, ended);
    *active = Some(ActiveSession {
        id,
        target,
        bounds: state.bounds,
        cancel,
        engine: None,
        sampling: Sampling::new_sampling(Instant::now()),
        continuous: true,
        permission_path,
    });
    Ok(())
}

fn sampler_ended_error(ended: &Option<(u64, String)>, id: u64) -> String {
    match ended {
        Some((ended_id, reason)) if *ended_id == id => reason.clone(),
        _ => "capture: sampling session ended; start a new sampler".into(),
    }
}

fn end_sampler(
    active: &mut Option<ActiveSession>,
    ended: &mut Option<(u64, String)>,
    id: u64,
    reason: String,
) {
    if active.as_ref().is_some_and(|session| session.id == id) {
        let session = active.take().expect("active sampler was checked above");
        if session.continuous {
            session.cancel.cancel();
        }
        *ended = Some((id, reason));
    }
}

fn validate_sampler_target(session: &ActiveSession) -> Result<(), String> {
    let state = window::validate_target(&session.target).map_err(|e| format!("capture: {e}"))?;
    if state.bounds != session.bounds {
        return Err(
            "capture: window moved or resized; sampling session invalidated; call computer_windows again"
                .into(),
        );
    }
    Ok(())
}

fn session_live(session: &ActiveSession) -> Result<(), String> {
    if session.cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    continuous_permission(session.permission_path.as_deref())?;
    validate_sampler_target(session)
}

fn run_continuous_tick(active: &mut Option<ActiveSession>, ended: &mut Option<(u64, String)>) {
    let (id, outcome) = {
        let Some(session) = active.as_mut() else {
            return;
        };
        if !session.continuous {
            return;
        }
        (session.id, tick_sampler(session))
    };
    if let Some(reason) = outcome {
        end_sampler(active, ended, id, reason);
    }
}

fn tick_sampler(session: &mut ActiveSession) -> Option<String> {
    if session.cancel.is_cancelled() {
        return Some("cancelled".into());
    }
    if let Err(reason) = continuous_permission(session.permission_path.as_deref()) {
        return Some(reason);
    }
    #[cfg(test)]
    if session.sampling.is_paused() {
        return validate_sampler_target(session).err();
    }
    let now = Instant::now();
    if !session.sampling.is_due(now) {
        return None;
    }
    sampling_tick(session).err()
}

fn sampling_tick(session: &mut ActiveSession) -> Result<(), String> {
    if session.cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    continuous_permission(session.permission_path.as_deref())?;
    validate_sampler_target(session)?;
    if session.engine.is_none() {
        let engine = Engine::new(&session.target)?;
        session.engine = Some(engine);
    }
    {
        let ActiveSession {
            engine,
            sampling,
            cancel,
            permission_path,
            ..
        } = session;
        let engine = engine.as_mut().expect("sampling engine was initialized");
        continuous_permission(permission_path.as_deref())?;
        match engine.poll_frame(cancel, permission_path.as_deref())? {
            Some(sample) => {
                continuous_permission(permission_path.as_deref())?;
                sampling.on_sample(fit_owned(sample.image), sample.at, Instant::now())?;
            }
            None => {
                let now = Instant::now();
                sampling.on_quiet(now);
                if sampling.first_frame_timed_out(now) {
                    return Err(
                        "capture: Windows.Graphics.Capture sent no frame; the window may be minimized or DWM is not composing it"
                            .into(),
                    );
                }
            }
        }
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
    }
    validate_sampler_target(session)
}

#[cfg(test)]
fn pause_sampler(
    active: &mut Option<ActiveSession>,
    ended: &mut Option<(u64, String)>,
    id: u64,
) -> Result<(), String> {
    let mut end_reason = None;
    let result = match active.as_mut() {
        Some(session) if session.id == id && session.continuous => {
            if session.cancel.is_cancelled() {
                end_reason = Some("cancelled".to_string());
                Err("cancelled".into())
            } else {
                if !session.sampling.is_paused() {
                    session.sampling.pause(Instant::now());
                    session.engine = None;
                }
                Ok(())
            }
        }
        _ => Err(sampler_ended_error(ended, id)),
    };
    if let Some(reason) = end_reason {
        end_sampler(active, ended, id, reason);
    }
    result
}

#[cfg(test)]
fn resume_sampler(
    active: &mut Option<ActiveSession>,
    ended: &mut Option<(u64, String)>,
    id: u64,
) -> Result<(), String> {
    let mut end_reason = None;
    let result = match active.as_mut() {
        Some(session) if session.id == id && session.continuous => match session_live(session) {
            Err(reason) => {
                end_reason = Some(reason.clone());
                Err(reason)
            }
            Ok(()) => {
                session.sampling.resume(Instant::now());
                Ok(())
            }
        },
        _ => Err(sampler_ended_error(ended, id)),
    };
    if let Some(reason) = end_reason {
        end_sampler(active, ended, id, reason);
    }
    result
}

fn latest_sampler(
    active: &mut Option<ActiveSession>,
    ended: &mut Option<(u64, String)>,
    id: u64,
    after: Option<Instant>,
) -> Result<Option<FrameInfo>, String> {
    let mut end_reason = None;
    let result = match active.as_mut() {
        Some(session) if session.id == id && session.continuous => match session_live(session) {
            Err(reason) => {
                end_reason = Some(reason.clone());
                Err(reason)
            }
            Ok(()) => {
                let now = Instant::now();
                let latest = session
                    .sampling
                    .latest(now)
                    .filter(|frame| after.is_none_or(|at| frame.captured_at > at));
                if after.is_some() && latest.is_none() {
                    session.sampling.after_input(now);
                }
                Ok(latest)
            }
        },
        _ => Err(sampler_ended_error(ended, id)),
    };
    if let Some(reason) = end_reason {
        end_sampler(active, ended, id, reason);
    }
    result
}

fn publish_sampler(
    active: &mut Option<ActiveSession>,
    ended: &mut Option<(u64, String)>,
    id: u64,
    after_seq: Option<u64>,
) -> Result<Option<PublishedFrame>, String> {
    let mut end_reason = None;
    let result = match active.as_mut() {
        Some(session) if session.id == id && session.continuous => match session_live(session) {
            Err(reason) => {
                end_reason = Some(reason.clone());
                Err(reason)
            }
            Ok(()) => match publish_session(&mut *session, after_seq) {
                Ok(Some(published)) => {
                    if session.cancel.is_cancelled() {
                        end_reason = Some("cancelled".to_string());
                        Err("cancelled".into())
                    } else {
                        match validate_sampler_target(session) {
                            Ok(()) => Ok(Some(published)),
                            Err(reason) => {
                                end_reason = Some(reason.clone());
                                Err(reason)
                            }
                        }
                    }
                }
                Ok(None) => Ok(None),
                Err(reason) => {
                    end_reason = Some(reason.clone());
                    Err(reason)
                }
            },
        },
        _ => Err(sampler_ended_error(ended, id)),
    };
    if let Some(reason) = end_reason {
        end_sampler(active, ended, id, reason);
    }
    result
}

#[cfg(test)]
fn stats_sampler(
    active: &mut Option<ActiveSession>,
    ended: &mut Option<(u64, String)>,
    id: u64,
) -> Result<SampleStats, String> {
    let mut end_reason = None;
    let result = match active.as_mut() {
        Some(session) if session.id == id && session.continuous => {
            if session.cancel.is_cancelled() {
                end_reason = Some("cancelled".to_string());
                Err("cancelled".into())
            } else if let Err(reason) = continuous_permission(session.permission_path.as_deref()) {
                end_reason = Some(reason.clone());
                Err(reason)
            } else {
                Ok(session.sampling.stats())
            }
        }
        _ => Err(sampler_ended_error(ended, id)),
    };
    if let Some(reason) = end_reason {
        end_sampler(active, ended, id, reason);
    }
    result
}

/// Reusable WGC, D3D11 and lazy WIC resources for one bound window. Dropped
/// on the capture thread: WGC stream/pool first, then WIC, then the D3D11
/// device.
struct Engine {
    stream: Stream,
    jpeg: Option<Jpeg>,
    d3d: D3d,
    #[cfg(test)]
    owner: thread::ThreadId,
}

impl Engine {
    fn new(target: &Target) -> Result<Engine, String> {
        let d3d = D3d::new()?;
        let interop: IGraphicsCaptureItemInterop =
            windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
                .map_err(err("interop"))?;
        // SAFETY: target.hwnd is the validated selected top-level window.
        let item: GraphicsCaptureItem =
            unsafe { interop.CreateForWindow(window::hwnd(target.hwnd)) }
                .map_err(err("window item; the window may be closing or protected"))?;
        let stream = Stream::open(&d3d, item)?;
        #[cfg(test)]
        let owner = {
            probe::ENGINE_INITS.fetch_add(1, Ordering::SeqCst);
            probe::ENGINE_LIVE.fetch_add(1, Ordering::SeqCst);
            let owner = thread::current().id();
            *probe::OWNER
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner()) = Some(owner);
            owner
        };
        Ok(Engine {
            stream,
            jpeg: None,
            d3d,
            #[cfg(test)]
            owner,
        })
    }

    /// Reads one settled WGC frame without encoding it. The caller stores it
    /// in the bounded latest-frame cache and publishes it on demand.
    fn capture_raw(
        &mut self,
        cancel: &CancellationToken,
        baseline: Option<Bgra>,
    ) -> Result<(Bgra, bool), String> {
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        let (raw, frame_settled) = self.stream.next_frame(&self.d3d, cancel, baseline)?;
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        Ok((raw, frame_settled))
    }

    fn encode(&mut self, image: &Bgra) -> Result<Vec<u8>, String> {
        if self.jpeg.is_none() {
            self.jpeg = Some(Jpeg::new()?);
        }
        self.jpeg
            .as_ref()
            .expect("jpeg initialized above")
            .encode(image)
    }

    /// Polls the newest available WGC frame for continuous sampling without
    /// encoding. Older queued frames are closed; only the newest one is read
    /// back. The permission is rechecked before each WGC poll and before the
    /// D3D11 readback.
    fn poll_frame(
        &mut self,
        cancel: &CancellationToken,
        permission_path: Option<&Path>,
    ) -> Result<Option<SampledFrame>, String> {
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        continuous_permission(permission_path)?;
        let mut newest = None;
        loop {
            match self.stream.pool.TryGetNextFrame() {
                Ok(frame) => {
                    if let Some(old) = newest.replace(frame) {
                        let _ = old.Close();
                    }
                }
                // An empty error is the projection's null result: no frame is
                // currently available. Real device/frame errors still fail.
                Err(e) if e.code().0 == 0 => break,
                Err(e) => return Err(err("next frame")(e)),
            }
        }
        let Some(frame) = newest else {
            self.d3d.ensure_ready()?;
            return Ok(None);
        };
        continuous_permission(permission_path)?;
        let frame_time = frame
            .SystemRelativeTime()
            .map_err(err("frame time"))?
            .Duration;
        let at = frame_instant(frame_time)?;
        let content = frame.ContentSize().map_err(err("content size"))?;
        let result = if has_pixels(content.Width, content.Height) {
            (|| {
                continuous_permission(permission_path)?;
                let surface = frame.Surface().map_err(err("surface"))?;
                let access: IDirect3DDxgiInterfaceAccess =
                    surface.cast().map_err(err("surface access"))?;
                // SAFETY: the surface wraps a D3D11 texture on our device.
                let texture: ID3D11Texture2D =
                    unsafe { access.GetInterface() }.map_err(err("texture"))?;
                self.d3d.read(&texture, content)
            })()
        } else {
            Err("capture: target window has no content to capture".into())
        };
        let _ = frame.Close();
        if cancel.is_cancelled() {
            return Err("cancelled".into());
        }
        let image = result?;
        Ok(Some(SampledFrame { image, at }))
    }
}

struct SampledFrame {
    image: Bgra,
    /// 该 WGC 帧的合成器渲染时刻，作为采样时序，不是出队或后续编码时间。
    at: Instant,
}

/// Converts a WGC frame's `SystemRelativeTime` (QPC in 100 ns ticks) to this
/// process's monotonic `Instant`, so a queued frame keeps its render time.
fn frame_instant(frame_time: i64) -> Result<Instant, String> {
    let now = Instant::now();
    let mut count = 0i64;
    let mut frequency = 0i64;
    // SAFETY: both calls only write to the provided out pointers.
    unsafe {
        QueryPerformanceCounter(&mut count).map_err(err("frame clock"))?;
        QueryPerformanceFrequency(&mut frequency).map_err(err("frame clock"))?;
    }
    if frequency <= 0 || frame_time <= 0 {
        return Err("capture: invalid frame timestamp".into());
    }
    let current = (i128::from(count) * 10_000_000 / i128::from(frequency)) as i64;
    let age = current.saturating_sub(frame_time).max(0) as u64;
    now.checked_sub(Duration::from_nanos(age.saturating_mul(100)))
        .ok_or_else(|| "capture: invalid frame timestamp".into())
}

#[cfg(test)]
impl Drop for Engine {
    fn drop(&mut self) {
        probe::ENGINE_LIVE.fetch_sub(1, Ordering::SeqCst);
        if thread::current().id() != self.owner {
            probe::RELEASE_OUTSIDE_OWNER.store(true, Ordering::SeqCst);
        }
    }
}

fn frame_quiet(elapsed: Duration) -> bool {
    elapsed >= FRAME_QUIET_WAIT
}

/// JPEG encoding with the Windows Imaging Component.
struct Jpeg {
    factory: IWICImagingFactory,
}

fn jpeg_err(what: &str) -> impl Fn(windows::core::Error) -> String + '_ {
    move |e| format!("jpeg: {what}: {e}")
}

impl Jpeg {
    fn new() -> Result<Jpeg, String> {
        // SAFETY: COM is initialized on the dedicated capture thread.
        let factory =
            unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
                .map_err(jpeg_err("factory"))?;
        #[cfg(test)]
        probe::WIC_INITS.fetch_add(1, Ordering::SeqCst);
        Ok(Jpeg { factory })
    }

    fn encode(&self, img: &Bgra) -> Result<Vec<u8>, String> {
        let (stride, rows) = to_bgr24(img);
        // SAFETY: every pointer below is valid for its call; COM objects are released when dropped.
        unsafe {
            let stream =
                CreateStreamOnHGlobal(HGLOBAL::default(), true).map_err(jpeg_err("stream"))?;
            let encoder = self
                .factory
                .CreateEncoder(&GUID_ContainerFormatJpeg, std::ptr::null())
                .map_err(jpeg_err("encoder"))?;
            encoder
                .Initialize(&stream, WICBitmapEncoderNoCache)
                .map_err(jpeg_err("init"))?;
            let mut frame: Option<IWICBitmapFrameEncode> = None;
            let mut props: Option<IPropertyBag2> = None;
            encoder
                .CreateNewFrame(&mut frame, &mut props)
                .map_err(jpeg_err("frame"))?;
            let frame = frame.ok_or("jpeg: no frame")?;
            if let Some(props) = &props {
                let name = w!("ImageQuality");
                let bag = PROPBAG2 {
                    pstrName: PWSTR(name.as_ptr() as *mut u16),
                    ..Default::default()
                };
                let value = VARIANT {
                    Anonymous: VARIANT_0 {
                        Anonymous: ManuallyDrop::new(VARIANT_0_0 {
                            vt: VT_R4,
                            Anonymous: VARIANT_0_0_0 { fltVal: QUALITY },
                            ..Default::default()
                        }),
                    },
                };
                props.Write(1, &bag, &value).map_err(jpeg_err("quality"))?;
            }
            frame
                .Initialize(props.as_ref())
                .map_err(jpeg_err("frame init"))?;
            frame
                .SetSize(img.width, img.height)
                .map_err(jpeg_err("size"))?;
            let mut format: GUID = GUID_WICPixelFormat24bppBGR;
            frame
                .SetPixelFormat(&mut format)
                .map_err(jpeg_err("format"))?;
            if format != GUID_WICPixelFormat24bppBGR {
                return Err("jpeg: encoder refused 24-bit BGR".into());
            }
            frame
                .WritePixels(img.height, stride, &rows)
                .map_err(jpeg_err("pixels"))?;
            frame.Commit().map_err(jpeg_err("frame commit"))?;
            encoder.Commit().map_err(jpeg_err("commit"))?;

            let mut stat = STATSTG::default();
            stream
                .Stat(&mut stat, STATFLAG_NONAME)
                .map_err(jpeg_err("stat"))?;
            let len = usize::try_from(stat.cbSize).map_err(|_| "jpeg: too large")?;
            stream
                .Seek(0, STREAM_SEEK_SET, None)
                .map_err(jpeg_err("seek"))?;
            let mut out = vec![0u8; len];
            let mut read = 0u32;
            stream
                .Read(out.as_mut_ptr().cast(), len as u32, Some(&mut read))
                .ok()
                .map_err(jpeg_err("read"))?;
            out.truncate(read as usize);
            if out.len() < 4 || out[..2] != [0xFF, 0xD8] {
                return Err("jpeg: encoder wrote no JPEG".into());
            }
            Ok(out)
        }
    }
}

/// Packed 8-bit BGRA, `width * 4` bytes per row.
#[derive(Clone)]
struct Bgra {
    width: u32,
    height: u32,
    data: Vec<u8>,
}

/// Whether a captured frame's content size has pixels to read.
fn has_pixels(width: i32, height: i32) -> bool {
    width > 0 && height > 0
}

impl Bgra {
    /// Rows of a mapped staging texture (`row_pitch` bytes apart, padded).
    fn from_rows(width: u32, height: u32, row_pitch: usize, src: &[u8]) -> Result<Bgra, String> {
        let row = width as usize * 4;
        if row_pitch < row || src.len() < row_pitch * (height as usize).saturating_sub(1) + row {
            return Err("capture: short texture readback".into());
        }
        let mut data = Vec::with_capacity(row * height as usize);
        for y in 0..height as usize {
            data.extend_from_slice(&src[y * row_pitch..y * row_pitch + row]);
        }
        Ok(Bgra {
            width,
            height,
            data,
        })
    }

    fn same_pixels(&self, other: &Self) -> bool {
        self.width == other.width && self.height == other.height && self.data == other.data
    }

    #[cfg(test)]
    fn px(&self, x: u32, y: u32) -> &[u8] {
        let i = (y as usize * self.width as usize + x as usize) * 4;
        &self.data[i..i + 4]
    }
}

fn fit_dims(width: u32, height: u32, max_edge: u32) -> Option<(u32, u32)> {
    let edge = max_edge.max(1);
    let longest = width.max(height);
    if longest <= edge {
        return None;
    }
    let scale = |n: u32| ((n as u64 * edge as u64) / longest as u64).max(1) as u32;
    Some((scale(width), scale(height)))
}

#[cfg(test)]
fn fit(src: &Bgra, max_edge: u32) -> Cow<'_, Bgra> {
    match fit_dims(src.width, src.height, max_edge) {
        Some((width, height)) => Cow::Owned(resize(src, width, height)),
        None => Cow::Borrowed(src),
    }
}

fn fit_owned(raw: Bgra) -> Bgra {
    match fit_dims(raw.width, raw.height, MAX_EDGE) {
        Some((width, height)) => resize(&raw, width, height),
        None => raw,
    }
}

fn resize(src: &Bgra, w: u32, h: u32) -> Bgra {
    let sw = src.width as usize;
    let sh = src.height as usize;
    let dw = w as usize;
    let dh = h as usize;
    let mut data = vec![0u8; dw * dh * 4];
    // 预计算水平采样区间，配合行切片与 u32 累加避免 4K/双屏逐像素边界检查与 u64 除法。
    let x_spans: Vec<(usize, usize)> = (0..dw)
        .map(|x| {
            let x0 = x * sw / dw;
            let x1 = ((x + 1) * sw / dw).max(x0 + 1).min(sw);
            (x0 * 4, x1 * 4)
        })
        .collect();
    let src_stride = sw * 4;
    for y in 0..dh {
        let y0 = y * sh / dh;
        let y1 = ((y + 1) * sh / dh).max(y0 + 1).min(sh);
        let row_count = (y1 - y0) as u32;
        let dst_row = &mut data[y * dw * 4..(y + 1) * dw * 4];
        for (x, &(xb0, xb1)) in x_spans.iter().enumerate() {
            let col_count = ((xb1 - xb0) / 4) as u32;
            let n = row_count * col_count;
            let mut b = 0u32;
            let mut g = 0u32;
            let mut r = 0u32;
            let mut a = 0u32;
            for sy in y0..y1 {
                let row = &src.data[sy * src_stride + xb0..sy * src_stride + xb1];
                for px in row.as_chunks::<4>().0 {
                    b += px[0] as u32;
                    g += px[1] as u32;
                    r += px[2] as u32;
                    a += px[3] as u32;
                }
            }
            let d = x * 4;
            dst_row[d] = (b / n) as u8;
            dst_row[d + 1] = (g / n) as u8;
            dst_row[d + 2] = (r / n) as u8;
            dst_row[d + 3] = (a / n) as u8;
        }
    }
    Bgra {
        width: w,
        height: h,
        data,
    }
}

/// 24-bit BGR rows (GUID_WICPixelFormat24bppBGR), each padded to 4 bytes.
fn to_bgr24(src: &Bgra) -> (u32, Vec<u8>) {
    let stride = (src.width as usize * 3).div_ceil(4) * 4;
    let mut out = vec![0u8; stride * src.height as usize];
    for y in 0..src.height as usize {
        for x in 0..src.width as usize {
            let s = (y * src.width as usize + x) * 4;
            let d = y * stride + x * 3;
            out[d..d + 3].copy_from_slice(&src.data[s..s + 3]);
        }
    }
    (stride as u32, out)
}

#[cfg(test)]
mod probe {
    use std::sync::atomic::{AtomicBool, AtomicUsize};
    use std::sync::Mutex;
    use std::thread::ThreadId;

    pub(super) static D3D_INITS: AtomicUsize = AtomicUsize::new(0);
    pub(super) static WIC_INITS: AtomicUsize = AtomicUsize::new(0);
    pub(super) static POOL_INITS: AtomicUsize = AtomicUsize::new(0);
    pub(super) static ENGINE_INITS: AtomicUsize = AtomicUsize::new(0);
    pub(super) static ENGINE_LIVE: AtomicUsize = AtomicUsize::new(0);
    pub(super) static RELEASE_OUTSIDE_OWNER: AtomicBool = AtomicBool::new(false);
    pub(super) static OWNER: Mutex<Option<ThreadId>> = Mutex::new(None);

    pub(super) fn reset() {
        use std::sync::atomic::Ordering;
        D3D_INITS.store(0, Ordering::SeqCst);
        WIC_INITS.store(0, Ordering::SeqCst);
        POOL_INITS.store(0, Ordering::SeqCst);
        ENGINE_INITS.store(0, Ordering::SeqCst);
        ENGINE_LIVE.store(0, Ordering::SeqCst);
        RELEASE_OUTSIDE_OWNER.store(false, Ordering::SeqCst);
        *OWNER.lock().unwrap_or_else(|e| e.into_inner()) = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[ignore = "requires an interactive Windows desktop for real window capture"]
    fn one_shot_notifies_only_the_replaced_sampler() {
        let _guard = lock_capture_tests();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let run = CancellationToken::new();
        let observer = run.child_token();
        let first = WindowCapture::start_sampling(&target, &observer).unwrap();
        wait_for_frame(&first);
        let cancelled = run.child_token();
        cancelled.cancel();
        assert!(WindowCapture::start(&target, &cancelled).is_err());
        assert!(!observer.is_cancelled());
        let mut next = WindowCapture::start(&target, &run).unwrap();
        assert!(observer.is_cancelled());
        assert!(!run.is_cancelled());
        assert_eq!(
            first.latest_frame().unwrap_err(),
            "capture: sampling session replaced"
        );
        drop(first);
        next.capture(&target, &run)
            .expect("new session remains live");
    }

    #[test]
    fn frame_settle_requires_matching_dimensions_and_pixels() {
        let frame = |width, height, value| Bgra {
            width,
            height,
            data: vec![value; width as usize * height as usize * 4],
        };
        let same = frame(2, 2, 10);
        assert!(same.same_pixels(&frame(2, 2, 10)));
        assert!(!same.same_pixels(&frame(2, 2, 11)));
        assert!(!same.same_pixels(&frame(1, 4, 10)));
    }

    #[test]
    fn frame_quiet_uses_the_short_capture_window() {
        assert!(!frame_quiet(FRAME_QUIET_WAIT - Duration::from_millis(1)));
        assert!(frame_quiet(FRAME_QUIET_WAIT));
    }

    #[test]
    fn fit_keeps_aspect_and_bounds_the_long_edge() {
        let bgra = |w, h| Bgra {
            width: w,
            height: h,
            data: vec![128; w as usize * h as usize * 4],
        };
        let wide = bgra(3840, 2160);
        let out = fit(&wide, 1920);
        assert_eq!((out.width, out.height), (1920, 1080));
        let small = bgra(800, 600);
        let out = fit(&small, 1920);
        assert!(matches!(out, Cow::Borrowed(_)));
        assert_eq!((out.width, out.height), (800, 600));
        let tall = bgra(600, 1200);
        let out = fit(&tall, 1920);
        assert_eq!((out.width, out.height), (600, 1200));
    }

    #[test]
    fn landing_tiles_cover_edges_neighbors_and_both_drag_points() {
        let mut image = Bgra {
            width: 257,
            height: 129,
            data: vec![0; 257 * 129 * 4],
        };
        let published = PixelTiles::new(&image);
        let start = (0, 0);
        let end = (256, 128);
        assert!(published.matches(&image, &[start, end]));
        image.data[4 * (257 * 128 + 256)] = 255;
        assert!(published.matches(&image, &[start]));
        assert!(!published.matches(&image, &[start, end]));
        image.data[4 * 32] = 1;
        assert!(!published.matches(&image, &[start]));
        assert!(!published.matches(&image, &[(257, 0)]));
        image.width = 256;
        assert!(!published.matches(&image, &[(128, 64)]));
    }

    #[test]
    fn bgr_rows_are_padded_to_four_bytes() {
        let src = Bgra {
            width: 1,
            height: 1,
            data: vec![1, 2, 3, 255],
        };
        let (stride, rows) = to_bgr24(&src);
        assert_eq!(stride, 4);
        assert_eq!(rows, vec![1, 2, 3, 0]);
    }

    use super::super::fixture_tests::{poll_until, Fixture};
    use std::ffi::c_void;
    use windows::Win32::Foundation::HWND;
    use windows::Win32::UI::WindowsAndMessaging::{
        SetWindowPos, ShowWindow, HWND_TOPMOST, SWP_NOMOVE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_MINIMIZE,
    };

    static CAPTURE_TEST_LOCK: Mutex<()> = Mutex::new(());

    fn lock_capture_tests() -> std::sync::MutexGuard<'static, ()> {
        CAPTURE_TEST_LOCK
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
    }

    fn as_hwnd(raw: isize) -> HWND {
        HWND(raw as *mut c_void)
    }

    fn wait_for_target(hwnd: isize) -> Target {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let found = window::fixture_target(hwnd).ok().and_then(|targets| {
                targets
                    .into_iter()
                    .find(|target| target.hwnd == hwnd && window::validate_target(target).is_ok())
            });
            if let Some(target) = found {
                return target;
            }
            assert!(
                Instant::now() < deadline,
                "capture test window was not listed and visible"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }

    fn assert_jpeg(shot: &Captured) {
        assert!(shot.width > 0 && shot.height > 0);
        assert!(shot.jpeg.starts_with(&[0xff, 0xd8]));
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop for real window capture"]
    fn capture_session_reuses_same_window_resources() {
        let _guard = lock_capture_tests();
        probe::reset();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let cancel = CancellationToken::new();

        let mut session = WindowCapture::start(&target, &cancel).expect("start capture session");
        let first = session.capture(&target, &cancel).expect("first frame");
        assert_jpeg(&first);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        assert_eq!(probe::D3D_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::POOL_INITS.load(Ordering::SeqCst), 1);

        let second = session.capture(&target, &cancel).expect("reused frame");
        assert_jpeg(&second);
        assert_eq!((second.width, second.height), (first.width, first.height));
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::D3D_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::POOL_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);

        let owner = probe::OWNER
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .expect("capture engine owner thread");
        assert_ne!(owner, thread::current().id());
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));

        drop(session);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));

        // Standard one-shot capture uses the same session and releases it
        // before returning.
        probe::reset();
        let single = capture_window(&target, &cancel).expect("standard one-shot frame");
        assert_jpeg(&single);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::D3D_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::POOL_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop for real window capture"]
    fn capture_session_invalidates_on_move_and_resize() {
        let _guard = lock_capture_tests();
        probe::reset();
        let fixture = Fixture::spawn();
        let hwnd = fixture.ready.hwnd;
        let target = wait_for_target(hwnd);
        let cancel = CancellationToken::new();

        let mut session = WindowCapture::start(&target, &cancel).expect("start capture session");
        session.capture(&target, &cancel).expect("initial frame");
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        let before_move = window::validate_target(&target)
            .expect("target state")
            .bounds;
        // SAFETY: moves this test's fixture window only.
        unsafe {
            SetWindowPos(
                as_hwnd(hwnd),
                Some(HWND_TOPMOST),
                before_move[0] + 60,
                before_move[1] + 40,
                0,
                0,
                SWP_NOSIZE | SWP_SHOWWINDOW,
            )
            .expect("move capture fixture window");
        }
        assert!(
            poll_until(
                || window::validate_target(&target)
                    .is_ok_and(|state| state.bounds[0] != before_move[0]),
                Duration::from_secs(3),
            ),
            "capture fixture window did not move"
        );
        let moved = session
            .capture(&target, &cancel)
            .err()
            .expect("moved window must invalidate");
        assert!(
            moved.contains("moved or resized") || moved.contains("capture session ended"),
            "unexpected error: {moved}"
        );
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert!(session.capture(&target, &cancel).is_err());
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        drop(session);

        probe::reset();
        let mut resized_session =
            WindowCapture::start(&target, &cancel).expect("start resized session");
        resized_session
            .capture(&target, &cancel)
            .expect("frame before resize");
        let before_resize = window::validate_target(&target)
            .expect("target state")
            .bounds;
        // SAFETY: resizes this test's fixture window only.
        unsafe {
            SetWindowPos(
                as_hwnd(hwnd),
                Some(HWND_TOPMOST),
                0,
                0,
                before_resize[2] + 80,
                before_resize[3] + 50,
                SWP_NOMOVE | SWP_SHOWWINDOW,
            )
            .expect("resize capture fixture window");
        }
        assert!(
            poll_until(
                || window::validate_target(&target)
                    .is_ok_and(|state| state.bounds[2] != before_resize[2]),
                Duration::from_secs(3),
            ),
            "capture fixture window did not resize"
        );
        let resized = resized_session
            .capture(&target, &cancel)
            .err()
            .expect("resized window must invalidate");
        assert!(
            resized.contains("moved or resized") || resized.contains("capture session ended"),
            "unexpected error: {resized}"
        );
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        drop(resized_session);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop for real window capture"]
    fn capture_session_releases_on_minimize_close_and_cancel() {
        let _guard = lock_capture_tests();
        let cancel = CancellationToken::new();

        // Minimize releases an active engine.
        probe::reset();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let mut session = WindowCapture::start(&target, &cancel).expect("start minimize session");
        session
            .capture(&target, &cancel)
            .expect("frame before minimize");
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        // SAFETY: minimizes this test's fixture window only.
        unsafe {
            let _ = ShowWindow(as_hwnd(fixture.ready.hwnd), SW_MINIMIZE);
        }
        assert!(
            poll_until(
                || window::validate_target(&target).is_err(),
                Duration::from_secs(3)
            ),
            "capture fixture window did not minimize"
        );
        let minimized = session
            .capture(&target, &cancel)
            .err()
            .expect("minimized window must invalidate");
        assert!(
            minimized.contains("minimized") || minimized.contains("capture session ended"),
            "unexpected error: {minimized}"
        );
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        drop(session);
        drop(fixture);

        // Closing the window releases idle resources without another capture
        // command.
        probe::reset();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let mut session = WindowCapture::start(&target, &cancel).expect("start close session");
        session
            .capture(&target, &cancel)
            .expect("frame before close");
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        drop(fixture);
        assert!(
            poll_until(
                || probe::ENGINE_LIVE.load(Ordering::SeqCst) == 0,
                Duration::from_secs(3)
            ),
            "closing an idle session must release capture resources"
        );
        let closed = session
            .capture(&target, &cancel)
            .err()
            .expect("closed window must invalidate");
        assert!(!closed.is_empty());
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        drop(session);

        // Cancelling the bound token releases idle resources without another
        // capture command and does not reinitialize.
        probe::reset();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let idle_cancel = CancellationToken::new();
        let mut session =
            WindowCapture::start(&target, &idle_cancel).expect("start cancel session");
        session
            .capture(&target, &idle_cancel)
            .expect("frame before cancel");
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        idle_cancel.cancel();
        assert!(
            poll_until(
                || probe::ENGINE_LIVE.load(Ordering::SeqCst) == 0,
                Duration::from_secs(3)
            ),
            "idle cancellation must release capture resources without a new command"
        );
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        assert!(session.capture(&target, &cancel).is_err());
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        drop(session);
        drop(fixture);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop for real window capture"]
    fn capture_session_releases_on_target_change_and_switch() {
        let _guard = lock_capture_tests();
        let cancel = CancellationToken::new();
        let fixture = Fixture::spawn();
        let target_a = wait_for_target(fixture.ready.hwnd);
        let mut target_b = target_a.clone();
        target_b.hwnd = 0;

        probe::reset();
        let mut session = WindowCapture::start(&target_a, &cancel).expect("start target A session");
        session.capture(&target_a, &cancel).expect("target A frame");
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        let changed = session
            .capture(&target_b, &cancel)
            .err()
            .expect("different target must invalidate");
        assert!(
            changed.contains("target changed"),
            "unexpected error: {changed}"
        );
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert!(session.capture(&target_a, &cancel).is_err());
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        drop(session);

        // Switching to an invalid target releases the old session first.
        probe::reset();
        let mut first = WindowCapture::start(&target_a, &cancel).expect("start first session");
        first.capture(&target_a, &cancel).expect("first frame");
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        let rejected = WindowCapture::start(&target_b, &cancel)
            .err()
            .expect("invalid target must be rejected");
        assert!(
            rejected.contains("capture:"),
            "unexpected error: {rejected}"
        );
        assert_eq!(
            probe::ENGINE_LIVE.load(Ordering::SeqCst),
            0,
            "failed target switch must release old resources"
        );
        assert!(
            first.capture(&target_a, &cancel).is_err(),
            "superseded session must not capture"
        );
        drop(first);

        // A new session replaces any previous active resources.
        probe::reset();
        let mut old_session = WindowCapture::start(&target_a, &cancel).expect("start old session");
        old_session.capture(&target_a, &cancel).expect("old frame");
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        let mut new_session = WindowCapture::start(&target_a, &cancel).expect("start new session");
        assert_eq!(
            probe::ENGINE_LIVE.load(Ordering::SeqCst),
            0,
            "new session must release old resources"
        );
        new_session.capture(&target_a, &cancel).expect("new frame");
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 2);
        assert!(old_session.capture(&target_a, &cancel).is_err());
        drop(new_session);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        drop(old_session);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));
    }

    fn wait_for_frame(session: &WindowCapture) -> FrameInfo {
        let mut found = None;
        assert!(
            poll_until(
                || {
                    if let Ok(Some(info)) = session.latest_frame() {
                        found = Some(info);
                        true
                    } else {
                        false
                    }
                },
                Duration::from_secs(5),
            ),
            "sampler did not produce a frame"
        );
        found.expect("frame exists")
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop for real window capture"]
    fn standard_capture_remains_one_shot_without_sampling() {
        let _guard = lock_capture_tests();
        probe::reset();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let cancel = CancellationToken::new();

        let single = capture_window(&target, &cancel).expect("standard one-shot frame");
        assert_jpeg(&single);
        assert!(single.frame_settled);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::POOL_INITS.load(Ordering::SeqCst), 1);

        thread::sleep(Duration::from_millis(300));
        assert_eq!(
            probe::ENGINE_INITS.load(Ordering::SeqCst),
            1,
            "standard capture must not start continuous sampling"
        );
        assert_eq!(probe::POOL_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);

        let second = capture_window(&target, &cancel).expect("second explicit one-shot frame");
        assert_jpeg(&second);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 2);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop for real window capture"]
    fn sampler_samples_latest_and_publishes_only_when_asked() {
        use super::super::{observation_id, tests::call, validate_approval_frame, FIXTURE_INTENT};
        use serde_json::json;
        let _guard = lock_capture_tests();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let cancel = CancellationToken::new();
        let token = fixture.register_window();
        call("computer_observe", json!({"window":token})).unwrap();
        let published_id = observation_id(&token).unwrap();
        let args = json!({"window":token,"x":90,"y":125});
        validate_approval_frame(&args, &published_id, Some(FIXTURE_INTENT)).unwrap();
        probe::reset();
        let session = WindowCapture::start_sampling(&target, &cancel).expect("start sampler");
        let first = wait_for_frame(&session);
        assert!(first.seq >= 1);
        assert!(first.width > 0 && first.height > 0);
        assert!(first.changed);
        let stats = session.sample_stats().expect("sampler stats");
        assert!(stats.sampled >= first.seq);
        assert_eq!(stats.encoded, 0, "sampling must not encode frames");
        assert_eq!(stats.uploaded, 0, "local capture never uploads");
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::D3D_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::POOL_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(
            probe::WIC_INITS.load(Ordering::SeqCst),
            0,
            "no WIC encoder is created until a frame is published"
        );
        assert_ne!(
            probe::OWNER
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner())
                .expect("capture engine owner thread"),
            thread::current().id()
        );

        let mut settled = None;
        assert!(
            poll_until(
                || {
                    if let Ok(Some(info)) = session.latest_frame() {
                        if info.settled {
                            settled = Some(info);
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                },
                Duration::from_secs(3),
            ),
            "static window did not settle"
        );
        let settled = settled.expect("settled frame");
        let settled_stats = session.sample_stats().expect("stats");
        thread::sleep(Duration::from_millis(300));
        let quiet = session
            .latest_frame()
            .expect("static latest")
            .expect("cached frame is retained");
        let quiet_stats = session.sample_stats().expect("stats");
        assert_eq!(
            quiet.seq, settled.seq,
            "static window must not fabricate new samples"
        );
        assert!(quiet.settled);
        assert_eq!(observation_id(&token).as_ref(), Some(&published_id));
        validate_approval_frame(&args, &published_id, Some(FIXTURE_INTENT)).unwrap();
        assert_eq!(quiet_stats.sampled, settled_stats.sampled);
        assert_eq!(quiet_stats.encoded, 0);
        assert_eq!(quiet_stats.uploaded, 0);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 0);

        fixture
            .ready
            .set_text(fixture.ready.status, "sampler changed one");
        let mut changed = None;
        assert!(
            poll_until(
                || {
                    if let Ok(Some(info)) = session.latest_frame() {
                        if info.seq > quiet.seq && info.changed {
                            changed = Some(info);
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                },
                Duration::from_secs(4),
            ),
            "changed content did not wake sampling"
        );
        let changed = changed.expect("changed frame");
        let before_publish = session.sample_stats().expect("stats");
        assert_eq!(before_publish.encoded, 0, "no encode before publish");
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 0);

        let published = session
            .publish_frame(Some(quiet.seq))
            .expect("publish newer frame")
            .expect("newer frame exists");
        assert!(published.jpeg.starts_with(&[0xff, 0xd8]));
        assert!(published.frame.seq >= changed.seq);
        assert!(published.frame.width > 0 && published.frame.height > 0);
        assert!(published.frame.captured_at >= changed.captured_at);
        // 本地按需编码不代表把该帧交付给规划请求，也不能使旧审批失效。
        assert_eq!(observation_id(&token).as_ref(), Some(&published_id));
        validate_approval_frame(&args, &published_id, Some(FIXTURE_INTENT)).unwrap();
        let after_publish = session.sample_stats().expect("stats");
        assert_eq!(
            after_publish.encoded, 1,
            "publish encodes exactly one frame"
        );
        assert_eq!(after_publish.uploaded, 0);
        assert!(after_publish.sampled >= published.frame.seq);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);

        assert!(
            poll_until(
                || session
                    .latest_frame()
                    .ok()
                    .flatten()
                    .is_some_and(|info| info.seq >= published.frame.seq && info.settled),
                Duration::from_secs(3),
            ),
            "changed window did not settle"
        );
        let steady = session.latest_frame().unwrap().unwrap();
        let steady_stats = session.sample_stats().unwrap();
        assert!(session
            .publish_frame(Some(steady.seq))
            .expect("no-newer publish")
            .is_none());
        let steady_after = session.sample_stats().unwrap();
        assert_eq!(steady_after.encoded, steady_stats.encoded);
        assert_eq!(steady_after.uploaded, 0);

        session.pause_sampling().expect("pause sampler");
        assert_eq!(
            probe::ENGINE_LIVE.load(Ordering::SeqCst),
            0,
            "pause releases capture resources"
        );
        assert!(
            session.latest_frame().expect("paused latest").is_none(),
            "pause clears the cached frame"
        );
        let paused_stats = session.sample_stats().expect("paused stats");
        thread::sleep(Duration::from_millis(250));
        let paused_again = session.sample_stats().expect("paused stats");
        assert_eq!(
            paused_again.sampled, paused_stats.sampled,
            "paused sampler must not sample"
        );
        assert_eq!(paused_again.encoded, paused_stats.encoded);
        assert_eq!(paused_again.uploaded, 0);

        session.resume_sampling().expect("resume sampler");
        let mut resumed = None;
        assert!(
            poll_until(
                || {
                    if let Ok(Some(info)) = session.latest_frame() {
                        if info.seq > steady.seq {
                            resumed = Some(info);
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                },
                Duration::from_secs(5),
            ),
            "resumed sampler did not sample a fresh frame"
        );
        let resumed = resumed.expect("resumed frame");
        assert!(resumed.seq > steady.seq);
        assert!(
            resumed.changed,
            "first frame after resume is a fresh baseline"
        );
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);

        drop(session);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        let inits = probe::ENGINE_INITS.load(Ordering::SeqCst);
        let wic = probe::WIC_INITS.load(Ordering::SeqCst);
        fixture
            .ready
            .set_text(fixture.ready.status, "sampler changed after stop");
        thread::sleep(Duration::from_millis(250));
        assert_eq!(
            probe::ENGINE_INITS.load(Ordering::SeqCst),
            inits,
            "stopped sampler must not restart"
        );
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), wic);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop for real window capture"]
    fn sampler_coalesces_animation_for_a_slow_consumer() {
        let _guard = lock_capture_tests();
        probe::reset();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let cancel = CancellationToken::new();
        let session = WindowCapture::start_sampling(&target, &cancel).expect("start sampler");
        let start = wait_for_frame(&session);

        // Slow consumer: render animation without pulling frames or publishing.
        for tick in 0..40 {
            fixture
                .ready
                .set_text(fixture.ready.status, &format!("anim {tick}"));
            thread::sleep(Duration::from_millis(20));
        }
        let mut latest = None;
        assert!(
            poll_until(
                || {
                    if let Ok(Some(info)) = session.latest_frame() {
                        if info.seq > start.seq + 3 {
                            latest = Some(info);
                            true
                        } else {
                            false
                        }
                    } else {
                        false
                    }
                },
                Duration::from_secs(4),
            ),
            "sampler did not observe the animation"
        );
        let latest = latest.expect("animation frame");
        let before = session.sample_stats().expect("stats");
        assert_eq!(before.encoded, 0, "animation sampling must not encode");
        assert_eq!(before.uploaded, 0);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 0);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        assert!(before.sampled > 1);

        let published = session
            .publish_frame(Some(start.seq))
            .expect("publish latest")
            .expect("a newer frame exists");
        assert!(published.jpeg.starts_with(&[0xff, 0xd8]));
        assert!(
            published.frame.seq >= latest.seq,
            "slow consumer receives the latest frame, not a historical queue entry"
        );
        let after = session.sample_stats().expect("stats");
        assert_eq!(after.encoded, 1, "one publish encodes once");
        assert_eq!(after.uploaded, 0);
        assert!(after.sampled >= published.frame.seq);
        assert_eq!(probe::WIC_INITS.load(Ordering::SeqCst), 1);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        drop(session);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));
    }

    #[test]
    #[ignore = "requires an interactive Windows desktop for real window capture"]
    fn sampler_invalidates_on_move_minimize_close_and_cancel() {
        let _guard = lock_capture_tests();
        let cancel = CancellationToken::new();

        // Move invalidates on the capture-thread tick without another command.
        probe::reset();
        let fixture = Fixture::spawn();
        let hwnd = fixture.ready.hwnd;
        let target = wait_for_target(hwnd);
        let session = WindowCapture::start_sampling(&target, &cancel.child_token())
            .expect("start move sampler");
        wait_for_frame(&session);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        let before_move = window::validate_target(&target)
            .expect("target state")
            .bounds;
        // SAFETY: moves this test's fixture window only.
        unsafe {
            SetWindowPos(
                as_hwnd(hwnd),
                Some(HWND_TOPMOST),
                before_move[0] + 60,
                before_move[1] + 40,
                0,
                0,
                SWP_NOSIZE | SWP_SHOWWINDOW,
            )
            .expect("move sampler fixture window");
        }
        assert!(
            poll_until(
                || probe::ENGINE_LIVE.load(Ordering::SeqCst) == 0,
                Duration::from_secs(3),
            ),
            "moved window must release sampler resources without a new command"
        );
        let moved = session.latest_frame().expect_err("moved sampler must end");
        assert!(
            moved.contains("moved or resized") || moved.contains("sampling session ended"),
            "unexpected error: {moved}"
        );
        assert!(session.publish_frame(None).is_err());
        drop(session);

        // Minimizing invalidates.
        probe::reset();
        let target = wait_for_target(hwnd);
        let session = WindowCapture::start_sampling(&target, &cancel.child_token())
            .expect("start minimize sampler");
        wait_for_frame(&session);
        // SAFETY: minimizes this test's fixture window only.
        unsafe {
            let _ = ShowWindow(as_hwnd(hwnd), SW_MINIMIZE);
        }
        assert!(
            poll_until(|| session.latest_frame().is_err(), Duration::from_secs(3)),
            "minimized window must end sampling"
        );
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        drop(session);
        drop(fixture);

        // Closing the window releases idle sampler resources.
        probe::reset();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let session = WindowCapture::start_sampling(&target, &cancel.child_token())
            .expect("start close sampler");
        wait_for_frame(&session);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        drop(fixture);
        assert!(
            poll_until(
                || probe::ENGINE_LIVE.load(Ordering::SeqCst) == 0,
                Duration::from_secs(3),
            ),
            "closing the window must release sampling resources"
        );
        assert!(session.latest_frame().is_err());
        drop(session);

        // Cancelling the bound token ends sampling without another command.
        probe::reset();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let token = CancellationToken::new();
        let session = WindowCapture::start_sampling(&target, &token).expect("start cancel sampler");
        wait_for_frame(&session);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        token.cancel();
        assert!(
            poll_until(
                || probe::ENGINE_LIVE.load(Ordering::SeqCst) == 0,
                Duration::from_secs(3),
            ),
            "idle cancellation must release sampling resources without a new command"
        );
        let cancelled = session
            .latest_frame()
            .expect_err("cancelled sampler must end");
        assert!(
            cancelled.contains("cancelled") || cancelled.contains("sampling session ended"),
            "unexpected error: {cancelled}"
        );
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 1);
        assert!(session.publish_frame(None).is_err());
        drop(session);
        drop(fixture);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));

        // Starting another sampler ends and cancels the previous session before replacing it.
        probe::reset();
        let fixture = Fixture::spawn();
        let target = wait_for_target(fixture.ready.hwnd);
        let first_cancel = CancellationToken::new();
        let first =
            WindowCapture::start_sampling(&target, &first_cancel).expect("start first sampler");
        wait_for_frame(&first);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        let second = WindowCapture::start_sampling(&target, &cancel.child_token())
            .expect("start second sampler");
        assert!(first_cancel.is_cancelled());
        assert!(
            first.latest_frame().is_err(),
            "replaced sampler must not capture"
        );
        wait_for_frame(&second);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 1);
        assert_eq!(probe::ENGINE_INITS.load(Ordering::SeqCst), 2);
        drop(second);
        assert_eq!(probe::ENGINE_LIVE.load(Ordering::SeqCst), 0);
        drop(first);
        assert!(!probe::RELEASE_OUTSIDE_OWNER.load(Ordering::SeqCst));
    }
}
