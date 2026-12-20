// Adapted from Freefall `clients/windows/src/win/capture.rs`, `win/jpeg.rs`
// and `frame.rs` (https://github.com/walidboulanouar/freefall, commit
// 8fc22dd0255aebf05d1aa777dd2920ebdcdd472a, MIT License; see
// `src-tauri/third-party/freefall-LICENSE` and Freefall-NOTICE.md).
// Changes: per-window-only one-shot capture, no monitor/full-screen fallback,
// no persistent compositing streams, cancellation checked while waiting.

//! Capture exactly one selected top-level window with Windows.Graphics.Capture
//! (`CreateForWindow`), read it back through D3D11, fit it to 1920 px and encode
//! JPEG with WIC. Anything other than that window is never captured.

use std::mem::ManuallyDrop;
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
    CoCreateInstance, CLSCTX_INPROC_SERVER, STATFLAG_NONAME, STATSTG, STREAM_SEEK_SET,
};
use windows::Win32::System::RemoteDesktop::ProcessIdToSessionId;
use windows::Win32::System::Threading::GetCurrentProcessId;
use windows::Win32::System::Variant::{VARIANT, VARIANT_0, VARIANT_0_0, VARIANT_0_0_0, VT_R4};
use windows::Win32::System::WinRT::Direct3D11::{
    CreateDirect3D11DeviceFromDXGIDevice, IDirect3DDxgiInterfaceAccess,
};
use windows::Win32::System::WinRT::Graphics::Capture::IGraphicsCaptureItemInterop;

use super::{window, Target};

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
        Ok(D3d {
            device,
            context,
            winrt,
        })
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
        Ok(Stream { pool, session })
    }

    fn first_frame(
        &mut self,
        d3d: &D3d,
        cancel: &CancellationToken,
    ) -> Result<(Bgra, bool), String> {
        let first_deadline = Instant::now() + FIRST_FRAME_WAIT;
        let mut settle_deadline = None;
        let mut last_frame_at = None;
        let mut previous: Option<Bgra> = None;
        loop {
            if cancel.is_cancelled() {
                return Err("cancelled".into());
            }
            let mut newest = None;
            while let Ok(f) = self.pool.TryGetNextFrame() {
                if let Some(old) = newest.replace(f) {
                    let _ = old.Close();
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
                if let Ok(img) = result {
                    if previous
                        .as_ref()
                        .is_some_and(|previous| previous.same_pixels(&img))
                    {
                        return if cancel.is_cancelled() {
                            Err("cancelled".into())
                        } else {
                            Ok((img, true))
                        };
                    }
                    let now = Instant::now();
                    previous = Some(img);
                    last_frame_at = Some(now);
                    settle_deadline.get_or_insert(now + FRAME_SETTLE_WAIT);
                } else if content.Width > 0 && content.Height > 0 {
                    result?;
                }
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
            if previous.is_none() && Instant::now() >= first_deadline {
                break;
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

pub(super) fn capture_window(
    target: &Target,
    cancel: &CancellationToken,
) -> Result<Captured, String> {
    let mut session = 0u32;
    // SAFETY: plain out-parameter call on this process's own id.
    let session = unsafe { ProcessIdToSessionId(GetCurrentProcessId(), &mut session) }
        .ok()
        .map(|_| session);
    let supported = GraphicsCaptureSession::IsSupported()
        .map_err(|e| format!("{} ({:#010x})", e.message(), e.code().0));
    if let Some(why) = capture_unavailable(session, supported) {
        return Err(why);
    }
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    let d3d = D3d::new()?;
    let jpeg = Jpeg::new()?;
    let interop: IGraphicsCaptureItemInterop =
        windows::core::factory::<GraphicsCaptureItem, IGraphicsCaptureItemInterop>()
            .map_err(err("interop"))?;
    // SAFETY: target.hwnd is the validated selected top-level window.
    let item: GraphicsCaptureItem =
        unsafe { interop.CreateForWindow(window::hwnd(target.hwnd)) }
            .map_err(err("window item; the window may be closing or protected"))?;
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    let mut stream = Stream::open(&d3d, item)?;
    let (img, frame_settled) = stream.first_frame(&d3d, cancel)?;
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    let img = fit(img, MAX_EDGE);
    let data = jpeg.encode(&img)?;
    if cancel.is_cancelled() {
        return Err("cancelled".into());
    }
    Ok(Captured {
        width: img.width,
        height: img.height,
        jpeg: data,
        frame_settled,
    })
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
        // SAFETY: COM is initialized on this thread by the desktop dispatcher.
        let factory =
            unsafe { CoCreateInstance(&CLSID_WICImagingFactory, None, CLSCTX_INPROC_SERVER) }
                .map_err(jpeg_err("factory"))?;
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

    fn px(&self, x: u32, y: u32) -> &[u8] {
        let i = (y as usize * self.width as usize + x as usize) * 4;
        &self.data[i..i + 4]
    }
}

fn fit(src: Bgra, max_edge: u32) -> Bgra {
    let edge = max_edge.max(1);
    if src.height <= src.width.max(edge) || src.width == 0 {
        return downscale(src, edge);
    }
    let width = ((src.width as u64 * edge as u64) / src.height as u64).max(1) as u32;
    resize(src, width, edge)
}

fn downscale(src: Bgra, max_width: u32) -> Bgra {
    if src.width <= max_width {
        return src;
    }
    let w = max_width;
    let h = ((src.height as u64 * w as u64) / src.width as u64).max(1) as u32;
    resize(src, w, h)
}

fn resize(src: Bgra, w: u32, h: u32) -> Bgra {
    let mut data = vec![0u8; w as usize * h as usize * 4];
    for y in 0..h {
        let y0 = y as u64 * src.height as u64 / h as u64;
        let y1 = ((y as u64 + 1) * src.height as u64 / h as u64).max(y0 + 1);
        for x in 0..w {
            let x0 = x as u64 * src.width as u64 / w as u64;
            let x1 = ((x as u64 + 1) * src.width as u64 / w as u64).max(x0 + 1);
            let mut acc = [0u64; 4];
            for sy in y0..y1 {
                for sx in x0..x1 {
                    let p = src.px(sx as u32, sy as u32);
                    for c in 0..4 {
                        acc[c] += p[c] as u64;
                    }
                }
            }
            let n = (y1 - y0) * (x1 - x0);
            let i = (y as usize * w as usize + x as usize) * 4;
            for c in 0..4 {
                data[i + c] = (acc[c] / n) as u8;
            }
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
mod tests {
    use super::*;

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
        let out = fit(bgra(3840, 2160), 1920);
        assert_eq!((out.width, out.height), (1920, 1080));
        let out = fit(bgra(800, 600), 1920);
        assert_eq!((out.width, out.height), (800, 600));
        let out = fit(bgra(600, 1200), 1920);
        assert_eq!((out.width, out.height), (600, 1200));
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
}
