//! 桌面任务单次运行内的进度记录：同窗观察变化对照与重复动作保护。
//!
//! 每个 run 一份，内存有界（最多 [`MAX_WINDOWS`] 个窗口）；不采集新截图或重试工具，
//! 只在处理时解码工具已有 JPEG，并仅保留 4×4 网格摘要，不保存原图、控件文本或敏感值。
//!
//! `details.desktopChange` 只表示同一窗口、同尺寸、同边界、同一任务内与上一次同类
//! 读数相比是 `"changed"` 还是 `"unchanged"`；变化网格是近似像素提示，不代表任务成功。

use std::collections::hash_map::DefaultHasher;
use std::hash::Hasher;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Serialize;
use serde_json::{json, Value};

use crate::llm::ToolResultContentPart;
use crate::tools::ToolExecutionOutput;

const MAX_WINDOWS: usize = 8;
/// 同窗连续无变化只读的上限；达到后只拦截该窗后续只读，直到成功输入或手动纠正。
const MAX_UNCHANGED_READS: u32 = 2;

const READ_LIMIT: &str = "Blocked further read-only observation on this window: repeated readings showed no visible change. Stop reading and answer with the current result and what remains, or try a different action instead; if the task needs a correction, ask the user.";
const CLICK_UNREOBSERVED: &str = "Blocked repeated computer_click near the last click on this window before re-observing it. Call computer_inspect or computer_observe first and check the current state instead of clicking again.";
const CLICK_REOBSERVED: &str = "Blocked repeated computer_click near a click that was already sent and re-observed on this window. Do not click it again; inspect or observe the current state, then report the result or choose a different target.";
const DRAG_UNREOBSERVED: &str = "Blocked repeated computer_drag with nearly the same start and end points on this window before re-observing it. Call computer_inspect or computer_observe first and check the current state instead of dragging again.";
const DRAG_REOBSERVED: &str = "Blocked repeated computer_drag with nearly the same start and end points on this window; the previous drag was already sent and re-observed. Do not repeat it; inspect or observe the current state, then report the result or choose a different target.";
const TYPE_UNREOBSERVED: &str = "Blocked repeated computer_type with identical text on this window before re-observing the previous input. Call computer_inspect or computer_observe first and check the current value instead of typing it again.";
const SCROLL_BLOCKED: &str = "Blocked repeated computer_scroll: re-observe this window first and scroll again only if the last reading showed a change; if the last reading showed no change, report what remains instead of scrolling again.";
const KEY_SELECT_ALL: &str = "Blocked repeated computer_key ctrl+a on this window; the previous select-all was already sent. Do not repeat it; call computer_inspect or computer_observe to check the current state, or continue with the next action.";
const KEY_UNDO_BLOCKED: &str = "Blocked repeated computer_key ctrl+z: re-observe this window first and undo again only if the last reading showed a change; if the last reading showed no change, report what remains instead of undoing again.";

/// 一次 run 的桌面进度。每个桌面任务新建一份，不能跨任务复用。
#[derive(Default)]
pub(super) struct Progress {
    windows: Vec<WindowState>,
}

impl Progress {
    /// 执行前拦截模型刚发出的重复/相近动作与无进展只读。
    ///
    /// 命中时返回完整英文说明，由调用方落成 skipped 结果并停止同批后续输入；
    /// 拒绝不改写状态，模型重新观察、回答或操作其他窗口都不受影响。
    pub(super) fn block(&self, name: &str, args: &Value) -> Option<&'static str> {
        let window = window_arg(args)?;
        let state = self.windows.iter().find(|state| state.token == window)?;
        if matches!(name, "computer_observe" | "computer_inspect") {
            return (state.unchanged_reads >= MAX_UNCHANGED_READS).then_some(READ_LIMIT);
        }
        // type 指纹独立保留：其他动作不清除，直到该窗成功 inspect/observe。
        if name == "computer_type" {
            let print = TypePrint::from_args(args)?;
            return (state.last_type == Some(print)).then_some(TYPE_UNREOBSERVED);
        }
        let next = Input::parse(name, args)?;
        let input = state.last_input.as_ref()?;
        let tolerance = near_tolerance(state.geometry);
        let close = |a: (u64, u64), b: (u64, u64)| {
            a.0.abs_diff(b.0) <= tolerance && a.1.abs_diff(b.1) <= tolerance
        };
        let reobserved = |after: &'static str, before: &'static str| {
            if input.reobserved {
                after
            } else {
                before
            }
        };
        match (input.action, next) {
            (Input::Click { x: ax, y: ay }, Input::Click { x, y }) if close((ax, ay), (x, y)) => {
                Some(reobserved(CLICK_REOBSERVED, CLICK_UNREOBSERVED))
            }
            (
                Input::Drag {
                    x: ax,
                    y: ay,
                    to_x: atx,
                    to_y: aty,
                },
                Input::Drag { x, y, to_x, to_y },
            ) if close((ax, ay), (x, y)) && close((atx, aty), (to_x, to_y)) => {
                Some(reobserved(DRAG_REOBSERVED, DRAG_UNREOBSERVED))
            }
            (
                Input::Scroll {
                    x: ax,
                    y: ay,
                    delta: ad,
                },
                Input::Scroll { x, y, delta },
            ) if ad == delta && close((ax, ay), (x, y)) => {
                (input.seen != Some(Change::Changed)).then_some(SCROLL_BLOCKED)
            }
            (Input::Key(previous), Input::Key(key)) if previous == key => match key {
                KeyKind::SelectAll => Some(KEY_SELECT_ALL),
                KeyKind::Undo if input.seen != Some(Change::Changed) => Some(KEY_UNDO_BLOCKED),
                _ => None,
            },
            _ => None,
        }
    }

    /// 仅在一次桌面工具真正执行成功（非错误、非 skipped/拦截）后调用一次。
    ///
    /// 成功的 `computer_observe` / `computer_inspect` 会与同窗同尺寸同边界的上一次
    /// 同类读数比较，并把 `"desktopChange"` 合并进 `output.details`（保留
    /// `observationId`、`windowLabel` 等既有字段）；首次读数或几何变化只建立基线，
    /// 不写该字段。其他成功动作更新“最近一次输入”的轻量指纹。
    pub(super) fn record(&mut self, name: &str, args: &Value, output: &mut ToolExecutionOutput) {
        if output.is_error {
            return;
        }
        let kind = match name {
            "computer_observe" => ReadingKind::Frame,
            "computer_inspect" => ReadingKind::Controls,
            _ => {
                self.record_input(name, args);
                return;
            }
        };
        let Some(meta) = result_meta(&output.content) else {
            return;
        };
        let (Some(window), Some(geometry)) = (meta_window(&meta), geometry(&meta)) else {
            return;
        };
        let signature = match kind {
            ReadingKind::Frame => {
                let Some(signature) =
                    image_signature(&output.content, geometry.width, geometry.height)
                else {
                    return;
                };
                ReadingSignature::Frame(signature)
            }
            ReadingKind::Controls => {
                let Some(signature) = controls_signature(&meta) else {
                    return;
                };
                ReadingSignature::Controls(signature)
            }
        };
        let mut change = None;
        self.window_mut(window, |state| {
            change = state.note_reading(kind, geometry, signature);
        });
        if let Some(change) = change {
            set_desktop_change(output, change.change);
            if !change.changed_regions.is_empty() {
                set_desktop_changed_regions(output, &change.changed_regions);
            }
        }
    }

    /// 用户手动纠正或 steer 生效时清空本 run 的防重、基线与只读停滞状态。
    pub(super) fn note_correction(&mut self) {
        self.windows.clear();
    }

    fn window_mut(&mut self, token: &str, update: impl FnOnce(&mut WindowState)) {
        let mut state = match self.windows.iter().position(|state| state.token == token) {
            Some(index) => self.windows.remove(index),
            None => {
                if self.windows.len() >= MAX_WINDOWS {
                    self.windows.remove(0);
                }
                WindowState {
                    token: token.to_string(),
                    ..WindowState::default()
                }
            }
        };
        update(&mut state);
        self.windows.push(state);
    }

    fn record_input(&mut self, name: &str, args: &Value) {
        let (Some(window), Some(action)) = (window_arg(args), Input::parse(name, args)) else {
            return;
        };
        self.window_mut(window, |state| {
            // type 指纹独立于 last_input 保留，其他输入动作不清除。
            if let Input::Type(print) = action {
                state.last_type = Some(print);
            }
            state.last_input = Some(LastInput {
                action,
                reobserved: false,
                seen: None,
            });
            state.unchanged_reads = 0;
        });
    }
}

#[derive(Default)]
struct WindowState {
    token: String,
    /// 最近一次成功读数看到的窗口尺寸与屏幕边界；变化后旧坐标和旧基线都不再可比。
    geometry: Option<Geometry>,
    frame: Option<FrameSignature>,
    controls: Option<u64>,
    /// 同窗最近一次成功 type 的文本指纹；其他动作不清除，成功读数或手动纠正后清除。
    last_type: Option<TypePrint>,
    last_input: Option<LastInput>,
    unchanged_reads: u32,
}

impl WindowState {
    fn note_reading(
        &mut self,
        kind: ReadingKind,
        geometry: Geometry,
        signature: ReadingSignature,
    ) -> Option<ReadingChange> {
        // 同窗成功 inspect/observe 后解除该窗 type 的重复拦截（旧 desktop_last_type 语义）。
        self.last_type = None;
        if self
            .geometry
            .replace(geometry)
            .is_some_and(|previous| previous != geometry)
        {
            self.last_input = None;
            self.frame = None;
            self.controls = None;
            self.unchanged_reads = 0;
        }
        let change = match (kind, signature) {
            (ReadingKind::Frame, ReadingSignature::Frame(signature)) => {
                self.frame.replace(signature).map(|previous| {
                    let changed_regions = previous.changed_regions(signature);
                    ReadingChange {
                        change: if changed_regions.is_empty() {
                            Change::Unchanged
                        } else {
                            Change::Changed
                        },
                        changed_regions,
                    }
                })
            }
            (ReadingKind::Controls, ReadingSignature::Controls(signature)) => self
                .controls
                .replace(signature)
                .map(|previous| ReadingChange {
                    change: if previous == signature {
                        Change::Unchanged
                    } else {
                        Change::Changed
                    },
                    changed_regions: Vec::new(),
                }),
            _ => unreachable!("reading signature must match its kind"),
        };
        if let Some(input) = self.last_input.as_mut() {
            input.reobserved = true;
            if let Some(change) = change.as_ref().map(|change| change.change) {
                // 出现过 changed 就保留，避免动作有效却因后续稳定读数误拦连续滚动/撤销。
                input.seen = match input.seen {
                    Some(Change::Changed) => input.seen,
                    _ => Some(change),
                };
            }
        }
        match change.as_ref().map(|change| change.change) {
            Some(Change::Unchanged) => {
                self.unchanged_reads = self.unchanged_reads.saturating_add(1);
            }
            Some(Change::Changed) => self.unchanged_reads = 0,
            None => {}
        }
        change
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct FrameSignature {
    cells: [u64; FRAME_CELL_COUNT],
}

impl FrameSignature {
    fn changed_regions(self, next: Self) -> Vec<GridCell> {
        self.cells
            .iter()
            .zip(next.cells.iter())
            .enumerate()
            .filter_map(|(index, (before, after))| {
                (before != after).then_some(GridCell {
                    column: (index % FRAME_GRID as usize) as u8,
                    row: (index / FRAME_GRID as usize) as u8,
                })
            })
            .collect()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
struct GridCell {
    column: u8,
    row: u8,
}

struct ReadingChange {
    change: Change,
    changed_regions: Vec<GridCell>,
}

enum ReadingSignature {
    Frame(FrameSignature),
    Controls(u64),
}

const FRAME_GRID: u8 = 4;
const FRAME_CELL_COUNT: usize = FRAME_GRID as usize * FRAME_GRID as usize;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Geometry {
    width: u32,
    height: u32,
    /// 屏幕坐标 `[x, y, width, height]`；窗口移动或缩放后不可与旧读数比较。
    bounds: [i32; 4],
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReadingKind {
    Frame,
    Controls,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Change {
    Changed,
    Unchanged,
}

impl Change {
    fn as_str(self) -> &'static str {
        match self {
            Change::Changed => "changed",
            Change::Unchanged => "unchanged",
        }
    }
}

struct LastInput {
    action: Input,
    /// 此后是否已有同窗成功 inspect/observe（只表示重新观察过，不代表结果正确）。
    reobserved: bool,
    /// 该输入之后同窗可比较读数的汇总；出现 changed 才允许连续滚动/撤销。
    seen: Option<Change>,
}

/// 同窗 type 文本指纹：只保存哈希与字符数，不保存原文。
#[derive(Clone, Copy, PartialEq, Eq)]
struct TypePrint {
    hash: u64,
    chars: usize,
}

impl TypePrint {
    fn from_args(args: &Value) -> Option<Self> {
        let text = args.get("text")?.as_str()?;
        Some(Self {
            hash: hash(text.as_bytes()),
            chars: text.chars().count(),
        })
    }
}

/// 已成功输入动作的轻量指纹。
#[derive(Clone, Copy)]
enum Input {
    Click {
        x: u64,
        y: u64,
    },
    Drag {
        x: u64,
        y: u64,
        to_x: u64,
        to_y: u64,
    },
    Type(TypePrint),
    Key(KeyKind),
    Scroll {
        x: u64,
        y: u64,
        delta: i64,
    },
}

impl Input {
    fn parse(name: &str, args: &Value) -> Option<Self> {
        let point = |x_key: &str, y_key: &str| -> Option<(u64, u64)> {
            Some((args.get(x_key)?.as_u64()?, args.get(y_key)?.as_u64()?))
        };
        Some(match name {
            "computer_click" => {
                let (x, y) = point("x", "y")?;
                Input::Click { x, y }
            }
            "computer_drag" => {
                let (x, y) = point("x", "y")?;
                let (to_x, to_y) = point("toX", "toY")?;
                Input::Drag { x, y, to_x, to_y }
            }
            "computer_type" => Input::Type(TypePrint::from_args(args)?),
            "computer_key" => Input::Key(KeyKind::from_name(args.get("key")?.as_str()?)),
            "computer_scroll" => {
                let (x, y) = point("x", "y")?;
                Input::Scroll {
                    x,
                    y,
                    delta: args.get("delta")?.as_i64()?,
                }
            }
            _ => return None,
        })
    }
}

/// 桌面按键的轻量分类；组合键单独追踪，其余按键可合法连续使用。
#[derive(Clone, Copy, PartialEq, Eq)]
enum KeyKind {
    SelectAll,
    Undo,
    Other,
}

impl KeyKind {
    fn from_name(name: &str) -> Self {
        let name = name.trim();
        if name.eq_ignore_ascii_case("ctrl+a") {
            KeyKind::SelectAll
        } else if name.eq_ignore_ascii_case("ctrl+z") {
            KeyKind::Undo
        } else {
            KeyKind::Other
        }
    }
}

fn window_arg(args: &Value) -> Option<&str> {
    args.get("window")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|token| !token.is_empty())
}

/// 按截图像素尺寸缩放“相近落点”容差（1280→6px、1920→10px，至少 3px）：
/// 覆盖 0..1000 相对坐标 ±1~3 单位量化抖动，同时小于相邻控件的常见间距。
fn near_tolerance(geometry: Option<Geometry>) -> u64 {
    match geometry {
        Some(geometry) => u64::from((geometry.width.max(geometry.height) + 100) / 200).max(3),
        None => 3,
    }
}

fn result_meta(content: &[ToolResultContentPart]) -> Option<Value> {
    let text = content.iter().find_map(|part| match part {
        ToolResultContentPart::Text { text } => Some(text.as_str()),
        _ => None,
    })?;
    serde_json::from_str(text).ok()
}

fn meta_window(meta: &Value) -> Option<&str> {
    meta.get("window")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|token| !token.is_empty())
}

fn geometry(meta: &Value) -> Option<Geometry> {
    let width = u32::try_from(meta.get("width")?.as_u64()?).ok()?;
    let height = u32::try_from(meta.get("height")?.as_u64()?).ok()?;
    let bounds = meta.get("bounds")?;
    let x = i32::try_from(bounds.get("x")?.as_i64()?).ok()?;
    let y = i32::try_from(bounds.get("y")?.as_i64()?).ok()?;
    let w = i32::try_from(bounds.get("width")?.as_i64()?).ok()?;
    let h = i32::try_from(bounds.get("height")?.as_i64()?).ok()?;
    (width > 0 && height > 0 && w > 0 && h > 0).then_some(Geometry {
        width,
        height,
        bounds: [x, y, w, h],
    })
}

fn image_signature(
    content: &[ToolResultContentPart],
    expected_width: u32,
    expected_height: u32,
) -> Option<FrameSignature> {
    let data = content.iter().find_map(|part| match part {
        ToolResultContentPart::Image { data, mime_type }
            if !data.is_empty() && mime_type == "image/jpeg" =>
        {
            Some(data)
        }
        _ => None,
    })?;
    let jpeg = BASE64.decode(data).ok()?;
    let image = image::load_from_memory_with_format(&jpeg, image::ImageFormat::Jpeg)
        .ok()?
        .to_rgb8();
    if image.width() != expected_width || image.height() != expected_height {
        return None;
    }
    let row_stride = expected_width as usize * 3;
    let cells = std::array::from_fn(|index| {
        let column = index as u32 % FRAME_GRID as u32;
        let row = index as u32 / FRAME_GRID as u32;
        let x0 = column * expected_width / FRAME_GRID as u32;
        let x1 = (column + 1) * expected_width / FRAME_GRID as u32;
        let y0 = row * expected_height / FRAME_GRID as u32;
        let y1 = (row + 1) * expected_height / FRAME_GRID as u32;
        let mut hasher = DefaultHasher::new();
        for y in y0..y1 {
            let start = y as usize * row_stride + x0 as usize * 3;
            let end = y as usize * row_stride + x1 as usize * 3;
            hasher.write(&image.as_raw()[start..end]);
        }
        hasher.finish()
    });
    Some(FrameSignature { cells })
}

fn controls_signature(meta: &Value) -> Option<u64> {
    let nodes = serde_json::to_string(meta.get("nodes")?).ok()?;
    let mut hasher = DefaultHasher::new();
    hasher.write(nodes.as_bytes());
    hasher.write_u8(u8::from(
        meta.get("truncated")
            .and_then(Value::as_bool)
            .unwrap_or(false),
    ));
    Some(hasher.finish())
}

fn set_desktop_change(output: &mut ToolExecutionOutput, change: Change) {
    match output.details.as_mut() {
        Some(Value::Object(map)) => {
            map.insert(
                "desktopChange".to_string(),
                Value::String(change.as_str().to_string()),
            );
        }
        None => output.details = Some(json!({ "desktopChange": change.as_str() })),
        Some(_) => {}
    }
}

fn set_desktop_changed_regions(output: &mut ToolExecutionOutput, regions: &[GridCell]) {
    let Some(Value::Object(details)) = output.details.as_mut() else {
        return;
    };
    details.insert("desktopChangedRegions".to_string(), json!(regions));
}

fn hash(bytes: &[u8]) -> u64 {
    let mut hasher = DefaultHasher::new();
    hasher.write(bytes);
    hasher.finish()
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::ImageEncoder;
    fn observe_at(
        window: &str,
        size: (u32, u32),
        at: (i32, i32),
        image: &str,
    ) -> ToolExecutionOutput {
        observe_at_data(window, size, at, solid_jpeg(size, label_color(image)))
    }

    fn observe_at_data(
        window: &str,
        size: (u32, u32),
        at: (i32, i32),
        image: String,
    ) -> ToolExecutionOutput {
        let (w, h) = size;
        let meta = json!({
            "window": window,
            "width": w,
            "height": h,
            "bounds": { "x": at.0, "y": at.1, "width": w, "height": h }
        });
        ToolExecutionOutput {
            content: vec![
                ToolResultContentPart::Text {
                    text: meta.to_string(),
                },
                ToolResultContentPart::Image {
                    data: image,
                    mime_type: "image/jpeg".into(),
                },
            ],
            is_error: false,
            details: Some(json!({
                "observationId": "obs-1",
                "windowLabel": "Demo — app.exe (PID 1)"
            })),
        }
    }

    fn observe(window: &str, size: (u32, u32), image: &str) -> ToolExecutionOutput {
        observe_at(window, size, (0, 0), image)
    }

    fn label_color(label: &str) -> [u8; 3] {
        let value = hash(label.as_bytes());
        [value as u8, (value >> 8) as u8, (value >> 16) as u8]
    }

    fn solid_jpeg(size: (u32, u32), color: [u8; 3]) -> String {
        let (width, height) = size;
        let image = image::RgbImage::from_pixel(width, height, image::Rgb(color));
        let mut bytes = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 90)
            .write_image(
                image.as_raw(),
                width,
                height,
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();
        BASE64.encode(bytes)
    }

    fn changed_cell_jpeg(size: (u32, u32), column: u32, row: u32) -> String {
        let (width, height) = size;
        let mut image = image::RgbImage::from_pixel(width, height, image::Rgb([20, 20, 20]));
        let cell_width = width / FRAME_GRID as u32;
        let cell_height = height / FRAME_GRID as u32;
        let x0 = column * cell_width + cell_width / 4;
        let y0 = row * cell_height + cell_height / 4;
        let x1 = column * cell_width + cell_width * 3 / 4;
        let y1 = row * cell_height + cell_height * 3 / 4;
        for y in y0..y1 {
            for x in x0..x1 {
                image.put_pixel(x, y, image::Rgb([220, 220, 220]));
            }
        }
        let mut bytes = Vec::new();
        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, 90)
            .write_image(
                image.as_raw(),
                width,
                height,
                image::ExtendedColorType::Rgb8,
            )
            .unwrap();
        BASE64.encode(bytes)
    }

    fn inspect(
        window: &str,
        size: (u32, u32),
        at: (i32, i32),
        nodes: Value,
    ) -> ToolExecutionOutput {
        let (w, h) = size;
        let text = json!({
            "window": window,
            "coordinateSpace": "screenshot",
            "width": w,
            "height": h,
            "bounds": { "x": at.0, "y": at.1, "width": w, "height": h },
            "nodes": nodes,
            "truncated": false
        })
        .to_string();
        ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text { text }],
            is_error: false,
            details: Some(json!({ "windowLabel": "L" })),
        }
    }

    fn win(window: &str) -> Value {
        json!({ "window": window })
    }

    fn click(window: &str, x: u64, y: u64) -> Value {
        json!({ "window": window, "x": x, "y": y })
    }

    fn drag(window: &str, x: u64, y: u64, to_x: u64, to_y: u64) -> Value {
        json!({ "window": window, "x": x, "y": y, "toX": to_x, "toY": to_y })
    }

    fn scroll(window: &str, x: u64, y: u64, delta: i64) -> Value {
        json!({ "window": window, "x": x, "y": y, "delta": delta })
    }

    fn typed(window: &str, text: &str) -> Value {
        json!({ "window": window, "text": text })
    }

    fn key(window: &str, key: &str) -> Value {
        json!({ "window": window, "key": key })
    }

    fn change(output: &ToolExecutionOutput) -> Option<&str> {
        output.details.as_ref()?.get("desktopChange")?.as_str()
    }

    fn send(progress: &mut Progress, name: &str, args: Value) {
        progress.record(name, &args, &mut ToolExecutionOutput::text("{}"));
    }

    #[test]
    fn frame_change_reports_only_the_modified_grid_cell() {
        let size = (128, 128);
        let base = solid_jpeg(size, [20, 20, 20]);
        let changed = changed_cell_jpeg(size, 2, 1);
        let before = image_signature(
            &[ToolResultContentPart::Image {
                data: base.clone(),
                mime_type: "image/jpeg".into(),
            }],
            size.0,
            size.1,
        )
        .unwrap();
        let after = image_signature(
            &[ToolResultContentPart::Image {
                data: changed.clone(),
                mime_type: "image/jpeg".into(),
            }],
            size.0,
            size.1,
        )
        .unwrap();
        assert_eq!(
            before.changed_regions(after),
            vec![GridCell { column: 2, row: 1 }]
        );

        let mut progress = Progress::default();
        let window = win("w1");
        let mut first = observe_at_data("w1", size, (0, 0), base);
        progress.record("computer_observe", &window, &mut first);
        let mut next = observe_at_data("w1", size, (0, 0), changed);
        progress.record("computer_observe", &window, &mut next);
        assert_eq!(change(&next), Some("changed"));
        assert_eq!(
            next.details.as_ref().unwrap()["desktopChangedRegions"],
            json!([{ "column": 2, "row": 1 }])
        );
    }

    #[test]
    fn readings_compare_only_same_window_size_and_bounds() {
        let mut p = Progress::default();
        let w1 = win("w1");
        let mut first = observe("w1", (100, 50), "jpeg-a");
        p.record("computer_observe", &w1, &mut first);
        assert_eq!(change(&first), None);

        let mut same = observe("w1", (100, 50), "jpeg-a");
        p.record("computer_observe", &w1, &mut same);
        assert_eq!(change(&same), Some("unchanged"));
        let details = same.details.as_ref().unwrap();
        assert_eq!(details["observationId"], "obs-1");
        assert_eq!(details["windowLabel"], "Demo — app.exe (PID 1)");

        let mut changed = observe("w1", (100, 50), "jpeg-b");
        p.record("computer_observe", &w1, &mut changed);
        assert_eq!(change(&changed), Some("changed"));

        // 不同窗口、不同尺寸、同尺寸但移动边界都不直接比较。
        let mut other = observe("w2", (100, 50), "jpeg-a");
        p.record("computer_observe", &win("w2"), &mut other);
        assert_eq!(change(&other), None);
        let mut resized = observe("w1", (120, 60), "jpeg-b");
        p.record("computer_observe", &w1, &mut resized);
        assert_eq!(change(&resized), None);
        let mut resized_same = observe("w1", (120, 60), "jpeg-b");
        p.record("computer_observe", &w1, &mut resized_same);
        assert_eq!(change(&resized_same), Some("unchanged"));
        let mut moved = observe_at("w1", (120, 60), (5, 0), "jpeg-b");
        p.record("computer_observe", &w1, &mut moved);
        assert_eq!(change(&moved), None);

        // 控件树与截图分开比较；details 保留既有字段。
        let nodes = |name: &str| json!([{ "role": "field", "name": name, "value": "secret" }]);
        let mut c1 = inspect("w1", (120, 60), (5, 0), nodes("draft"));
        p.record("computer_inspect", &w1, &mut c1);
        assert_eq!(change(&c1), None);
        let mut c2 = inspect("w1", (120, 60), (5, 0), nodes("draft"));
        p.record("computer_inspect", &w1, &mut c2);
        assert_eq!(change(&c2), Some("unchanged"));
        let details = c2.details.as_ref().unwrap();
        assert_eq!(details.as_object().unwrap().len(), 2);
        assert_eq!(details["windowLabel"], "L");
        let mut c3 = inspect("w1", (120, 60), (5, 0), nodes("saved"));
        p.record("computer_inspect", &w1, &mut c3);
        assert_eq!(change(&c3), Some("changed"));

        // 失败输出不建立基线也不写字段。
        let mut failed = ToolExecutionOutput::error("boom");
        p.record("computer_observe", &w1, &mut failed);
        assert_eq!(change(&failed), None);
    }

    #[test]
    fn repeated_type_survives_other_actions_until_reobserved() {
        let mut p = Progress::default();
        let w1 = win("w1");
        let mut base = observe("w1", (1920, 1080), "jpeg-a");
        p.record("computer_observe", &w1, &mut base);

        // 旧行为：同窗相同文字未复查被拦，不同文字/窗口放行。
        let draft = typed("w1", "secret-draft");
        send(&mut p, "computer_type", draft.clone());
        let reason = p.block("computer_type", &draft).unwrap();
        assert!(
            reason.contains("computer_inspect or computer_observe") && !reason.contains("verified")
        );
        assert!(p.block("computer_type", &typed("w1", "other")).is_none());
        assert!(p
            .block("computer_type", &typed("w2", "secret-draft"))
            .is_none());

        // 其他动作（click / key）不得清除同窗 type 指纹。
        send(&mut p, "computer_click", click("w1", 100, 80));
        assert_eq!(p.block("computer_type", &draft), Some(TYPE_UNREOBSERVED));
        send(&mut p, "computer_key", key("w1", "enter"));
        assert_eq!(p.block("computer_type", &draft), Some(TYPE_UNREOBSERVED));

        // 同窗成功 observe / inspect 后放行。
        let mut seen = observe("w1", (1920, 1080), "jpeg-b");
        p.record("computer_observe", &w1, &mut seen);
        assert!(p.block("computer_type", &draft).is_none());
        send(&mut p, "computer_type", draft.clone());
        assert_eq!(p.block("computer_type", &draft), Some(TYPE_UNREOBSERVED));
        let mut inspected = inspect("w1", (1920, 1080), (0, 0), json!([]));
        p.record("computer_inspect", &w1, &mut inspected);
        assert!(p.block("computer_type", &draft).is_none());

        // 相近点击（1920 截图容差 10px）与拖放重复拦截；重新观察后提示“已发送并重新观察过”。
        send(&mut p, "computer_click", click("w1", 100, 80));
        assert!(p.block("computer_click", &click("w1", 106, 74)).is_some());
        let mut seen_click = observe("w1", (1920, 1080), "jpeg-b");
        p.record("computer_observe", &w1, &mut seen_click);
        let after = p.block("computer_click", &click("w1", 101, 79)).unwrap();
        assert!(after.contains("re-observed") && !after.contains("verified"));
        assert!(p.block("computer_click", &click("w1", 140, 80)).is_none());
        assert!(p.block("computer_click", &click("w2", 100, 80)).is_none());

        send(&mut p, "computer_drag", drag("w1", 20, 30, 90, 60));
        assert!(p
            .block("computer_drag", &drag("w1", 23, 28, 88, 63))
            .is_some());
        assert!(p
            .block("computer_drag", &drag("w1", 20, 30, 140, 60))
            .is_none());
    }

    #[test]
    fn repeated_reads_are_limited_per_window_and_cleared_by_input_or_correction() {
        let mut p = Progress::default();
        let w1 = win("w1");
        let mut base = observe("w1", (100, 50), "jpeg-1");
        p.record("computer_observe", &w1, &mut base);
        for _ in 0..2 {
            let mut same = observe("w1", (100, 50), "jpeg-1");
            p.record("computer_observe", &w1, &mut same);
            assert_eq!(change(&same), Some("unchanged"));
        }
        // 只拦截该窗后续只读；另一个窗口不受影响。
        assert!(p
            .block("computer_observe", &w1)
            .unwrap()
            .contains("no visible change"));
        assert!(p.block("computer_inspect", &w1).is_some());
        assert!(p.block("computer_observe", &win("w2")).is_none());

        // 成功输入清零停滞。
        send(&mut p, "computer_click", click("w1", 10, 10));
        assert!(p.block("computer_observe", &w1).is_none());
        let mut changed = observe("w1", (100, 50), "jpeg-2");
        p.record("computer_observe", &w1, &mut changed);
        assert_eq!(change(&changed), Some("changed"));

        // 手动纠正清空防重与基线，首次读数只建立新基线。
        let c = click("w1", 50, 20);
        send(&mut p, "computer_click", c.clone());
        assert!(p.block("computer_click", &c).is_some());
        p.note_correction();
        assert!(p.block("computer_click", &c).is_none());
        let mut fresh = observe("w1", (100, 50), "jpeg-2");
        p.record("computer_observe", &w1, &mut fresh);
        assert_eq!(change(&fresh), None);
    }

    #[test]
    fn scroll_undo_and_select_all_require_reobservation_after_change() {
        let mut p = Progress::default();
        let w1 = win("w1");
        let mut base = observe("w1", (100, 50), "page-1");
        p.record("computer_observe", &w1, &mut base);

        // 连续滚动必须在复查到 changed 后才放行；未复查或 unchanged 都拦。
        let s = scroll("w1", 50, 25, -3);
        send(&mut p, "computer_scroll", s.clone());
        assert!(p.block("computer_scroll", &s).is_some());
        let mut page2 = observe("w1", (100, 50), "page-2");
        p.record("computer_observe", &w1, &mut page2);
        assert_eq!(change(&page2), Some("changed"));
        assert!(p.block("computer_scroll", &s).is_none());
        send(&mut p, "computer_scroll", s.clone());
        let mut stable = observe("w1", (100, 50), "page-2");
        p.record("computer_observe", &w1, &mut stable);
        assert_eq!(change(&stable), Some("unchanged"));
        assert!(p
            .block("computer_scroll", &s)
            .unwrap()
            .contains("no change"));
        assert!(p
            .block("computer_scroll", &scroll("w1", 50, 25, -6))
            .is_none());
        assert!(p
            .block("computer_scroll", &scroll("w2", 50, 25, -3))
            .is_none());

        // ctrl+a 连续重复直接拦；ctrl+z 复查到 changed 前一律拦。
        send(&mut p, "computer_key", key("w1", "ctrl+a"));
        assert!(p.block("computer_key", &key("w1", "ctrl+a")).is_some());
        assert!(p.block("computer_key", &key("w1", "ctrl+z")).is_none());
        send(&mut p, "computer_type", typed("w1", "draft"));
        let undo = key("w1", "ctrl+z");
        send(&mut p, "computer_key", undo.clone());
        assert!(p.block("computer_key", &undo).is_some());
        let mut undone = observe("w1", (100, 50), "page-3");
        p.record("computer_observe", &w1, &mut undone);
        assert_eq!(change(&undone), Some("changed"));
        assert!(p.block("computer_key", &undo).is_none());
        send(&mut p, "computer_key", undo.clone());
        let mut stable_undo = observe("w1", (100, 50), "page-3");
        p.record("computer_observe", &w1, &mut stable_undo);
        assert_eq!(change(&stable_undo), Some("unchanged"));
        assert!(p
            .block("computer_key", &undo)
            .unwrap()
            .contains("no change"));
    }
}
