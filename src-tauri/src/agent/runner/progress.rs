//! 桌面任务单次运行内的进度记录：同窗观察变化对照与重复动作保护。
//!
//! 每个 run 一份，内存有界（最多 [`MAX_WINDOWS`] 个窗口）；不采集新截图或重试工具，
//! 只在处理时解码工具已有 JPEG，并仅保留 4×4 网格摘要，不保存原图、控件文本或敏感值。
//!
//! `details.desktopChange` 只表示同一窗口、同尺寸、同边界、同一任务内与上一次同类
//! 读数相比是 `"changed"` 还是 `"unchanged"`；变化网格是近似像素提示，不代表任务成功。

use std::collections::hash_map::DefaultHasher;
use std::hash::Hasher;
use std::time::Instant;

use base64::{engine::general_purpose::STANDARD as BASE64, Engine as _};
use serde::Serialize;
use serde_json::{json, Value};

use crate::agent::desktop::feedback;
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
const ACTION_UNKNOWN_FROZEN: &str = "Blocked desktop input: the result of an earlier input on this task is unknown. Do not resend it or send further input; observe and verify the window state before reporting what actually happened.";
const TYPE_UNVERIFIED: &str = "Blocked repeated computer_type with identical text that was already sent without verification on this window. Do not type it again; inspect the current value and report what actually changed.";
const CLICK_UNVERIFIED: &str = "Blocked repeated computer_click at the same location that was already sent without verification on this window. Do not click it again; inspect or observe the current state, then report what actually happened.";
const DRAG_UNVERIFIED: &str = "Blocked repeated computer_drag with the same endpoints that was already sent without verification on this window. Do not drag again; inspect or observe the current state, then report what actually happened.";
const SCROLL_UNVERIFIED: &str = "Blocked repeated computer_scroll on this window without verified progress since the previous scroll. Do not scroll again; re-observe and continue only after confirming the page actually changed, or report what remains.";
const UNDO_UNVERIFIED: &str = "Blocked repeated computer_key ctrl+z on this window without verified change since the previous undo. Do not repeat it; re-observe and undo again only after confirming the content changed.";
const KEY_UNVERIFIED: &str = "Blocked repeated computer_key with the same key that was already sent without verification on this window. Do not send the same key again; inspect or observe the current state before choosing a different action.";
const FRESH_READ_REQUIRED: &str = "Blocked desktop input: observe or inspect this window after the correction before sending input.";

/// 宿主为一次真实输入分配的任务内动作标识；模型不能填写，也不按供应商 `call_id` 复用。
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize)]
#[serde(transparent)]
pub(super) struct ActionId(String);

/// 输入动作的提交状态。
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) enum ActionState {
    Planned,
    Blocked,
    Sending,
    Sent,
    Unknown,
    Verified,
}

/// `plan` 的返回值：被拦截时 `state` 为 `Blocked` 且不改动已有防重状态。
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct ActionDecision {
    pub(super) action_id: ActionId,
    pub(super) state: ActionState,
    pub(super) blocked: Option<&'static str>,
}

/// 原生提交点返回的结果；`Verified` 仅用于真实原生已验证选区的 `ctrl+a`。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum SendOutcome {
    NotSent,
    Unknown,
    Sent,
    Verified,
}

struct ActionRecord {
    id: ActionId,
    state: ActionState,
    input: Input,
    window: String,
    tolerance: u64,
    /// 提交点分配的复核序号与时间；尚未提交时为 0/None。
    submitted_seq: u64,
    submitted_at: Option<Instant>,
    /// 本动作已用于自动复核的读数次数。
    review_attempts: u8,
}

/// 一次 run 的桌面进度。每个桌面任务新建一份，不能跨任务复用。
#[derive(Default)]
pub(super) struct Progress {
    windows: Vec<WindowState>,
    actions: Vec<ActionRecord>,
    next_action: u64,
    /// 单调递增的动作/读数事件序号，用于核对读数晚于动作提交。
    clock: u64,
    /// 用户纠正后，新输入必须先有同窗成功读数建立的基线。
    after_correction: bool,
    /// runner 在 `record` 前设置的当前授权、取消与截图授权状态。
    review_allowed: bool,
    review_cancelled: bool,
    review_allow_frame: bool,
}

impl Progress {
    /// 对真实输入分配任务内动作编号；冻结或命中已有重复时返回 `Blocked`。
    ///
    /// 读类工具仍直接用 `block` / `record`，不占用动作编号。
    pub(super) fn plan(&mut self, name: &str, args: &Value) -> ActionDecision {
        self.next_action += 1;
        let n = self.next_action;
        let action_id = ActionId(format!("action-{n}"));
        let Some(window) = window_arg(args) else {
            return ActionDecision {
                action_id,
                state: ActionState::Blocked,
                blocked: Some("Blocked desktop input: missing window token."),
            };
        };
        let Some(input) = Input::parse(name, args) else {
            return ActionDecision {
                action_id,
                state: ActionState::Blocked,
                blocked: Some("Blocked desktop input: only desktop input actions can be planned."),
            };
        };
        if self
            .actions
            .iter()
            .any(|action| action.state == ActionState::Unknown)
        {
            return ActionDecision {
                action_id,
                state: ActionState::Blocked,
                blocked: Some(ACTION_UNKNOWN_FROZEN),
            };
        }
        if let Some(reason) = self.block(name, args) {
            return ActionDecision {
                action_id,
                state: ActionState::Blocked,
                blocked: Some(reason),
            };
        }
        if self.after_correction && !self.has_reading(window) {
            return ActionDecision {
                action_id,
                state: ActionState::Blocked,
                blocked: Some(FRESH_READ_REQUIRED),
            };
        }
        let tolerance = self
            .windows
            .iter()
            .find(|state| state.token == window)
            .map_or(3, |state| near_tolerance(state.geometry));
        self.actions.push(ActionRecord {
            id: action_id.clone(),
            state: ActionState::Planned,
            input,
            window: window.to_string(),
            tolerance,
            submitted_seq: 0,
            submitted_at: None,
            review_attempts: 0,
        });
        ActionDecision {
            action_id,
            state: ActionState::Planned,
            blocked: None,
        }
    }

    /// 该窗口是否已有成功 inspect/observe 建立的新鲜读数基线。
    pub(super) fn has_reading(&self, token: &str) -> bool {
        self.windows
            .iter()
            .find(|state| state.token == token)
            .is_some_and(|state| state.frame.is_some() || state.controls.is_some())
    }

    #[cfg(windows)]
    pub(super) fn latest_sent_action_matches(&self, action_id: &str, window: &str) -> bool {
        self.actions
            .iter()
            .rfind(|action| action.window == window && action.submitted_seq != 0)
            .is_some_and(|action| action.id.0 == action_id && action.state == ActionState::Sent)
    }

    /// runner 在真实桌面工具成功后、调用 `record` 前设置授权、取消与当前窗口截图授权。
    pub(super) fn set_review_gate(&mut self, allowed: bool, cancelled: bool, allow_frame: bool) {
        self.review_allowed = allowed;
        self.review_cancelled = cancelled;
        self.review_allow_frame = allow_frame;
    }

    /// 只在审批通过后、真实提交点前调用；状态不是 `Planned` 或已冻结时拒绝。
    pub(super) fn begin_send(&mut self, id: &ActionId) -> bool {
        let frozen = self
            .actions
            .iter()
            .any(|action| action.state == ActionState::Unknown);
        let Some(record) = self
            .actions
            .iter_mut()
            .rev()
            .find(|record| &record.id == id)
        else {
            return false;
        };
        if record.state != ActionState::Planned {
            return false;
        }
        if frozen {
            record.state = ActionState::Blocked;
            return false;
        }
        record.state = ActionState::Sending;
        true
    }

    /// 本任务是否已有已提交但尚未核实的输入（发送中/已发送/结果未知）。
    pub(super) fn has_unverified_input(&self) -> bool {
        self.actions.iter().any(|action| {
            matches!(
                action.state,
                ActionState::Sending | ActionState::Sent | ActionState::Unknown
            )
        })
    }

    /// 提交点返回后更新动作状态；未知结果保持冻结，重复/迟到终态不降级已有状态。
    pub(super) fn finish_send(&mut self, id: &ActionId, outcome: SendOutcome) -> ActionState {
        let Some(index) = self.actions.iter().rposition(|record| &record.id == id) else {
            return ActionState::Blocked;
        };
        let next = match (self.actions[index].state, outcome) {
            (ActionState::Planned | ActionState::Sending, SendOutcome::NotSent) => {
                ActionState::Blocked
            }
            (ActionState::Sending, SendOutcome::Sent) => ActionState::Sent,
            (ActionState::Sending, SendOutcome::Unknown) => ActionState::Unknown,
            (ActionState::Sending | ActionState::Sent, SendOutcome::Verified) => {
                ActionState::Verified
            }
            (state, _) => state,
        };
        if matches!(
            next,
            ActionState::Sent | ActionState::Unknown | ActionState::Verified
        ) && self.actions[index].submitted_seq == 0
        {
            self.clock = self.clock.saturating_add(1);
            self.actions[index].submitted_seq = self.clock;
            self.actions[index].submitted_at = Some(Instant::now());
        }
        self.actions[index].state = next;
        next
    }

    /// 执行前拦截模型刚发出的重复/相近动作、无进展只读与未核实的重复输入。
    ///
    /// 命中时返回完整英文说明，由调用方落成 skipped 结果并停止同批后续输入；
    /// 拒绝不改写状态，模型重新观察、回答或操作其他窗口都不受影响。
    pub(super) fn block(&self, name: &str, args: &Value) -> Option<&'static str> {
        self.block_window(name, args)
            .or_else(|| self.block_action(name, args))
    }

    fn block_window(&self, name: &str, args: &Value) -> Option<&'static str> {
        let window = window_arg(args)?;
        let state = self.windows.iter().find(|state| state.token == window)?;
        if matches!(name, "computer_observe" | "computer_inspect") {
            return (state.unchanged_reads >= MAX_UNCHANGED_READS).then_some(READ_LIMIT);
        }
        // type 指纹独立保留：其他动作不清除，直到该窗成功 inspect/observe。
        if name == "computer_type" {
            let print = type_fingerprint(args)?;
            return (state.last_type == Some(print)).then_some(TYPE_UNREOBSERVED);
        }
        let next = Input::parse(name, args)?;
        let input = state.last_input.as_ref()?;
        let tolerance = near_tolerance(state.geometry);
        if !input.action.same_action(next, tolerance) {
            return None;
        }
        let reobserved = |after: &'static str, before: &'static str| {
            if input.reobserved {
                after
            } else {
                before
            }
        };
        match next {
            Input::Click { .. } => Some(reobserved(CLICK_REOBSERVED, CLICK_UNREOBSERVED)),
            Input::Drag { .. } => Some(reobserved(DRAG_REOBSERVED, DRAG_UNREOBSERVED)),
            Input::Scroll { .. } => (input.seen != Some(Change::Changed)).then_some(SCROLL_BLOCKED),
            Input::Key("ctrl+a") => Some(KEY_SELECT_ALL),
            Input::Key("ctrl+z") if input.seen != Some(Change::Changed) => Some(KEY_UNDO_BLOCKED),
            Input::Key(_) | Input::Type(_) => None,
        }
    }

    fn block_action(&self, name: &str, args: &Value) -> Option<&'static str> {
        let window = window_arg(args)?;
        let input = Input::parse(name, args)?;
        let repeated = self.actions.iter().rev().find(|action| {
            action.window == window
                && matches!(
                    action.state,
                    ActionState::Planned
                        | ActionState::Sending
                        | ActionState::Sent
                        | ActionState::Unknown
                )
                && action.input.same_action(input, action.tolerance)
        })?;
        // 只能使用本动作之后的变化，不借用同窗其他动作的结果。
        if repeated.state == ActionState::Sent
            && matches!(
                input,
                Input::Scroll { .. } | Input::Key("ctrl+z" | "up" | "down" | "left" | "right")
            )
            && self
                .windows
                .iter()
                .find(|state| state.token == window)
                .and_then(|state| state.last_input.as_ref())
                .is_some_and(|last| {
                    last.action.same_action(input, repeated.tolerance)
                        && last.seen == Some(Change::Changed)
                })
        {
            return None;
        }
        Some(match input {
            Input::Click { .. } => CLICK_UNVERIFIED,
            Input::Drag { .. } => DRAG_UNVERIFIED,
            Input::Type(_) => TYPE_UNVERIFIED,
            Input::Scroll { .. } => SCROLL_UNVERIFIED,
            Input::Key("ctrl+a") => KEY_SELECT_ALL,
            Input::Key("ctrl+z") => UNDO_UNVERIFIED,
            Input::Key(_) => KEY_UNVERIFIED,
        })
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
        let mut parsed = None;
        let mut change = None;
        self.window_mut(window, |state| {
            let allow_progress = match kind {
                // 保留变化区域提示，但仍在变化的画面不能解除重复输入保护。
                ReadingKind::Frame => meta["frameSettled"] != false,
                ReadingKind::Controls => {
                    let previous = state
                        .controls_snapshot
                        .as_ref()
                        .filter(|_| state.geometry == Some(geometry));
                    let controls = parse_controls(&meta, geometry, previous);
                    let scrolling = state
                        .last_input
                        .as_ref()
                        .is_some_and(|last| matches!(last.action, Input::Scroll { .. }));
                    let progress = !scrolling || controls.list_changed;
                    parsed = Some(controls);
                    progress
                }
            };
            change = state.note_reading(kind, geometry, signature, allow_progress);
            if let Some(controls) = &mut parsed {
                state.controls_snapshot = Some(std::mem::take(&mut controls.snapshot));
            }
        });
        let changed = change
            .as_ref()
            .is_some_and(|change| change.change == Change::Changed);
        if let Some(change) = change {
            set_desktop_change(output, change.change);
            if !change.changed_regions.is_empty() {
                set_desktop_changed_regions(output, &change.changed_regions);
            }
        }
        self.review_reading(kind, window, changed, parsed, output);
    }

    fn review_reading(
        &mut self,
        kind: ReadingKind,
        window: &str,
        changed: bool,
        parsed: Option<ParsedControls>,
        output: &mut ToolExecutionOutput,
    ) {
        self.clock = self.clock.saturating_add(1);
        let reading_seq = self.clock;
        let Some(index) = self
            .actions
            .iter()
            .rposition(|action| action.window == window && action.submitted_seq != 0)
        else {
            return;
        };
        if !matches!(
            self.actions[index].state,
            ActionState::Sent | ActionState::Unknown
        ) {
            return;
        }
        let elapsed_ms = self.actions[index].submitted_at.map_or(0, elapsed_ms_from);
        let reading = match kind {
            ReadingKind::Frame => feedback::Reading::Frame(feedback::FrameReading {
                window: window.to_string(),
                seq: reading_seq,
                sampled_ms: elapsed_ms,
                changed,
            }),
            ReadingKind::Controls => {
                let Some(parsed) = parsed else {
                    return;
                };
                feedback::Reading::Uia(feedback::UiaReading {
                    window: window.to_string(),
                    seq: reading_seq,
                    sampled_ms: elapsed_ms,
                    accessible: parsed.accessible,
                    secure: parsed.secure,
                    changed,
                    list_changed: parsed.list_changed,
                    fields: parsed.fields,
                })
            }
        };
        let action_id = self.actions[index].id.clone();
        let allowed = self.review_allowed;
        let cancelled = self.review_cancelled;
        let allow_frame = self.review_allow_frame;
        let outcome = {
            let action = &self.actions[index];
            let context = feedback::ReviewContext {
                allowed,
                cancelled,
                allow_frame,
                target: Some(&action.window),
                action_window: &action.window,
                action_seq: action.submitted_seq,
                action_ms: 0,
                now_ms: elapsed_ms,
                attempts: action.review_attempts,
            };
            feedback::review(&action.input.review_action(), &context, Some(&reading))
        };
        if outcome.status != feedback::ReviewStatus::Stopped {
            self.actions[index].review_attempts =
                self.actions[index].review_attempts.saturating_add(1);
        }
        attach_desktop_review(output, &action_id, &outcome);
    }

    /// 纠正只清空当前观察基线与停滞状态，保留已提交的输入，作废尚未执行的计划。
    pub(super) fn note_correction(&mut self) {
        self.windows.clear();
        self.after_correction = true;
        for action in &mut self.actions {
            if action.state == ActionState::Planned {
                action.state = ActionState::Blocked;
            }
        }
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
    /// 上一次成功 inspect 的可见编辑控件与列表项指纹；不保存原文。
    controls_snapshot: Option<ControlsSnapshot>,
    /// 同窗最近一次成功 type 的文本指纹；其他动作不清除，成功读数或手动纠正后清除。
    last_type: Option<feedback::TextFingerprint>,
    last_input: Option<LastInput>,
    unchanged_reads: u32,
}

impl WindowState {
    fn note_reading(
        &mut self,
        kind: ReadingKind,
        geometry: Geometry,
        signature: ReadingSignature,
        allow_progress: bool,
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
            self.controls_snapshot = None;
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
            if allow_progress && input.seen != Some(Change::Changed) {
                input.seen = change.as_ref().map(|reading| reading.change);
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
fn type_fingerprint(args: &Value) -> Option<feedback::TextFingerprint> {
    Some(feedback::TextFingerprint::of(args.get("text")?.as_str()?))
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
    Type(feedback::TextFingerprint),
    Key(&'static str),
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
            "computer_type" => Input::Type(type_fingerprint(args)?),
            "computer_key" => {
                let name = args.get("key")?.as_str()?.trim();
                Input::Key(
                    crate::tools::COMPUTER_KEYS
                        .iter()
                        .copied()
                        .find(|key| key.eq_ignore_ascii_case(name))?,
                )
            }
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

    fn review_action(self) -> feedback::ReviewAction {
        match self {
            Input::Click { .. } => feedback::ReviewAction::Click,
            Input::Drag { .. } => feedback::ReviewAction::Drag,
            Input::Type(print) => feedback::ReviewAction::Type { text: print },
            Input::Key(_) => feedback::ReviewAction::Key,
            Input::Scroll { .. } => feedback::ReviewAction::Scroll,
        }
    }

    fn same_action(self, other: Self, tolerance: u64) -> bool {
        let close = |a: (u64, u64), b: (u64, u64)| {
            a.0.abs_diff(b.0) <= tolerance && a.1.abs_diff(b.1) <= tolerance
        };
        match (self, other) {
            (Input::Click { x: ax, y: ay }, Input::Click { x, y }) => close((ax, ay), (x, y)),
            (
                Input::Drag {
                    x: ax,
                    y: ay,
                    to_x: atx,
                    to_y: aty,
                },
                Input::Drag { x, y, to_x, to_y },
            ) => close((ax, ay), (x, y)) && close((atx, aty), (to_x, to_y)),
            (
                Input::Scroll {
                    x: ax,
                    y: ay,
                    delta: ad,
                },
                Input::Scroll { x, y, delta },
            ) => ad == delta && close((ax, ay), (x, y)),
            (Input::Type(a), Input::Type(b)) => a == b,
            (Input::Key(a), Input::Key(b)) => a == b,
            _ => false,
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

#[derive(Default)]
struct ControlsSnapshot {
    fields: Vec<(u64, feedback::TextFingerprint)>,
    list: Vec<u64>,
}

struct ParsedControls {
    snapshot: ControlsSnapshot,
    fields: Vec<feedback::FieldReading>,
    list_changed: bool,
    accessible: bool,
    secure: bool,
}

fn parse_controls(
    meta: &Value,
    geometry: Geometry,
    previous: Option<&ControlsSnapshot>,
) -> ParsedControls {
    if meta.get("truncated").and_then(Value::as_bool) == Some(true) {
        return ParsedControls {
            snapshot: ControlsSnapshot::default(),
            fields: Vec::new(),
            list_changed: false,
            accessible: false,
            secure: false,
        };
    }
    let mut editable = Vec::new();
    let mut list = Vec::new();
    let mut accessible = false;
    let mut secure = false;
    if let Some(items) = meta.get("controls").and_then(Value::as_array) {
        for item in items {
            if let Some(object) = item.as_object() {
                accessible = true;
                visit_control(object, geometry, &mut editable, &mut list, &mut secure);
            }
        }
    } else if let Some(nodes) = meta.get("nodes").and_then(Value::as_array) {
        visit_nodes(
            nodes,
            geometry,
            &mut editable,
            &mut list,
            &mut secure,
            &mut accessible,
        );
    }
    let mut snapshot = ControlsSnapshot {
        fields: Vec::new(),
        list,
    };
    let fields = editable
        .into_iter()
        .map(|(key, value, visible)| {
            let print = feedback::TextFingerprint::of(&value);
            // 两次读数都必须能唯一定位同一个可写字段；多候选时不猜输入接收者。
            let changed = visible && previous.is_some_and(|prior| {
                matches!(prior.fields.as_slice(), [(old_key, old)] if *old_key == key && *old != print)
            });
            if visible {
                snapshot.fields.push((key, print));
            }
            feedback::FieldReading { value, visible, changed }
        })
        .collect();
    let list_changed = previous.is_some_and(|previous| {
        !previous.list.is_empty() && !snapshot.list.is_empty() && previous.list != snapshot.list
    });
    ParsedControls {
        snapshot,
        fields,
        list_changed,
        accessible,
        secure,
    }
}

fn visit_control(
    object: &serde_json::Map<String, Value>,
    geometry: Geometry,
    fields: &mut Vec<(u64, String, bool)>,
    list: &mut Vec<u64>,
    secure: &mut bool,
) {
    if object.get("secure").and_then(Value::as_bool) == Some(true) {
        *secure = true;
        return;
    }
    let role = object.get("role").and_then(Value::as_str).unwrap_or("");
    let bounds = control_bounds(object.get("bounds"));
    let visible = bounds.is_some_and(|bounds| visible_bounds(bounds, geometry));
    if matches!(role, "field" | "document")
        && object.get("editable").and_then(Value::as_bool) == Some(true)
    {
        if let (Some(bounds), Some(value)) = (bounds, object.get("value").and_then(Value::as_str)) {
            fields.push((field_key(object, role, bounds), value.to_string(), visible));
        }
    }
    if matches!(role, "row" | "cell" | "menuitem" | "link") && visible {
        if let Some(bounds) = bounds {
            let name = object.get("name").and_then(Value::as_str).unwrap_or("");
            list.push(list_item_print(role, name, bounds));
        }
    }
}

fn visit_nodes(
    nodes: &[Value],
    geometry: Geometry,
    fields: &mut Vec<(u64, String, bool)>,
    list: &mut Vec<u64>,
    secure: &mut bool,
    accessible: &mut bool,
) {
    for node in nodes {
        let Some(object) = node.as_object() else {
            continue;
        };
        *accessible = true;
        if object.get("secure").and_then(Value::as_bool) == Some(true) {
            *secure = true;
            continue;
        }
        visit_control(object, geometry, fields, list, secure);
        if let Some(children) = object.get("children").and_then(Value::as_array) {
            visit_nodes(children, geometry, fields, list, secure, accessible);
        }
    }
}

fn field_key(
    object: &serde_json::Map<String, Value>,
    role: &str,
    (x, y, width, height): (i64, i64, i64, i64),
) -> u64 {
    let mut hasher = DefaultHasher::new();
    hasher.write(role.as_bytes());
    hasher.write_u8(0xff);
    hasher.write(
        object
            .get("id")
            .and_then(Value::as_str)
            .unwrap_or("")
            .as_bytes(),
    );
    hasher.write_u8(0xff);
    hasher.write(
        object
            .get("name")
            .and_then(Value::as_str)
            .unwrap_or("")
            .as_bytes(),
    );
    for value in [x, y, width, height] {
        hasher.write_i64(value);
    }
    hasher.finish()
}

fn control_bounds(value: Option<&Value>) -> Option<(i64, i64, i64, i64)> {
    let bounds = value?;
    Some((
        bounds.get("x")?.as_i64()?,
        bounds.get("y")?.as_i64()?,
        bounds.get("width")?.as_i64()?,
        bounds.get("height")?.as_i64()?,
    ))
}

fn visible_bounds((x, y, width, height): (i64, i64, i64, i64), geometry: Geometry) -> bool {
    width > 0
        && height > 0
        && x < i64::from(geometry.width)
        && y < i64::from(geometry.height)
        && x + width > 0
        && y + height > 0
}

fn list_item_print(role: &str, name: &str, (x, y, width, height): (i64, i64, i64, i64)) -> u64 {
    let mut hasher = DefaultHasher::new();
    hasher.write(role.as_bytes());
    hasher.write(name.as_bytes());
    for value in [x, y, width, height] {
        hasher.write_i64(value);
    }
    hasher.finish()
}

fn elapsed_ms_from(submitted: Instant) -> u64 {
    u64::try_from(submitted.elapsed().as_millis()).unwrap_or(u64::MAX)
}

fn attach_desktop_review(
    output: &mut ToolExecutionOutput,
    action_id: &ActionId,
    outcome: &feedback::ReviewOutcome,
) {
    let mut review = json!({
        "actionId": action_id.0.clone(),
        "status": outcome.status,
        "needsFrame": outcome.needs_frame,
    });
    if let Some(source) = outcome.source {
        review["source"] = json!(source);
    }
    match output.details.as_mut() {
        Some(Value::Object(details)) => {
            details.insert("desktopReview".to_string(), review);
        }
        None => output.details = Some(json!({ "desktopReview": review })),
        Some(_) => {}
    }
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
        let mut hasher = DefaultHasher::new();
        hasher.write(label.as_bytes());
        let value = hasher.finish();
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

    fn review_details(output: &ToolExecutionOutput) -> &Value {
        &output.details.as_ref().expect("details")["desktopReview"]
    }

    fn inspect_field(window: &str, value: &str) -> ToolExecutionOutput {
        inspect_field_with(window, "Draft", value, true, false)
    }

    fn inspect_field_with(
        window: &str,
        name: &str,
        value: &str,
        editable: bool,
        truncated: bool,
    ) -> ToolExecutionOutput {
        let bounds = json!({ "x": 0, "y": 0, "width": 60, "height": 20 });
        let meta = json!({
            "window": window,
            "coordinateSpace": "screenshot",
            "width": 100,
            "height": 50,
            "bounds": { "x": 0, "y": 0, "width": 100, "height": 50 },
            "nodes": [{ "role": "field", "name": name, "bounds": bounds, "value": value, "editable": editable }],
            "controls": [{
                "index": 0, "path": [0], "role": "field", "name": name,
                "bounds": bounds, "secure": false, "enabled": true,
                "editable": editable, "value": value
            }],
            "truncated": truncated
        });
        ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: meta.to_string(),
            }],
            is_error: false,
            details: Some(json!({ "windowLabel": "L" })),
        }
    }

    fn inspect_rows(window: &str, offset: i64) -> ToolExecutionOutput {
        let rows = (0..2i64)
            .map(|index| {
                json!({
                    "index": index,
                    "path": [index],
                    "role": "row",
                    "name": format!("item {index}"),
                    "bounds": {
                        "x": 0,
                        "y": index * 20 + offset,
                        "width": 100,
                        "height": 18
                    },
                    "secure": false,
                    "enabled": true
                })
            })
            .collect::<Vec<_>>();
        let nodes = rows
            .iter()
            .map(|row| json!({ "role": "row", "name": row["name"], "bounds": row["bounds"] }))
            .collect::<Vec<_>>();
        let meta = json!({
            "window": window,
            "coordinateSpace": "screenshot",
            "width": 100,
            "height": 50,
            "bounds": { "x": 0, "y": 0, "width": 100, "height": 50 },
            "nodes": nodes,
            "controls": rows,
            "truncated": false
        });
        ToolExecutionOutput {
            content: vec![ToolResultContentPart::Text {
                text: meta.to_string(),
            }],
            is_error: false,
            details: Some(json!({ "windowLabel": "L" })),
        }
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

    fn send_planned(progress: &mut Progress, name: &str, args: &Value) -> ActionId {
        let planned = progress.plan(name, args);
        assert_eq!(planned.state, ActionState::Planned);
        assert!(planned.blocked.is_none());
        assert!(progress.begin_send(&planned.action_id));
        assert_eq!(
            progress.finish_send(&planned.action_id, SendOutcome::Sent),
            ActionState::Sent
        );
        send(progress, name, args.clone());
        planned.action_id
    }

    #[test]
    fn action_ids_states_serialize_and_unverified_content_stays_blocked_after_reads() {
        let mut p = Progress::default();
        let w1 = win("w1");
        let mut base = observe("w1", (100, 50), "page-1");
        p.record("computer_observe", &w1, &mut base);
        let draft = typed("w1", "周五下午三点开会");

        let first = p.plan("computer_type", &draft);
        assert_eq!(first.state, ActionState::Planned);
        assert!(first.blocked.is_none());
        assert!(!p.has_unverified_input());
        let decision = serde_json::to_value(&first).unwrap();
        assert!(decision["actionId"].is_string());
        assert_eq!(decision["state"], json!("planned"));
        assert!(p.begin_send(&first.action_id));
        assert!(p.has_unverified_input());
        assert_eq!(
            p.finish_send(&first.action_id, SendOutcome::Sent),
            ActionState::Sent
        );
        assert!(p.has_unverified_input());
        send(&mut p, "computer_type", draft.clone());

        // 普通成功读数不把输入标为已核实；动作记录仍按内容拦截同一段未核实文字。
        let mut seen = observe("w1", (100, 50), "page-2");
        p.record("computer_observe", &w1, &mut seen);
        let repeat = p.plan("computer_type", &draft);
        assert_eq!(repeat.state, ActionState::Blocked);
        assert_ne!(repeat.action_id, first.action_id);
        let reason = repeat.blocked.unwrap();
        assert!(reason.contains("already sent") && reason.contains("without verification"));

        // 不同文字或不同窗口不误拦。
        let other_text = p.plan("computer_type", &typed("w1", "周四"));
        assert_eq!(other_text.state, ActionState::Planned);
        let other_window = p.plan("computer_type", &typed("w2", "周五下午三点开会"));
        assert_eq!(other_window.state, ActionState::Planned);

        // 任务切换后记录彻底清理。
        let mut fresh = Progress::default();
        let new_task = fresh.plan("computer_type", &draft);
        assert_eq!(new_task.state, ActionState::Planned);
        assert!(new_task.blocked.is_none());
    }

    #[test]
    fn correction_cancels_planned_actions_but_keeps_unverified_inputs_blocked() {
        let mut p = Progress::default();
        let draft = typed("w1", "周五");
        let click_at = click("w1", 30, 40);

        let first = p.plan("computer_type", &draft);
        assert!(p.begin_send(&first.action_id));
        assert_eq!(
            p.finish_send(&first.action_id, SendOutcome::Sent),
            ActionState::Sent
        );
        send(&mut p, "computer_type", draft.clone());

        let pending = p.plan("computer_click", &click_at);
        assert_eq!(pending.state, ActionState::Planned);
        p.note_correction();
        assert!(!p.begin_send(&pending.action_id));
        assert_eq!(
            p.finish_send(&pending.action_id, SendOutcome::NotSent),
            ActionState::Blocked
        );
        let repeat = p.plan("computer_type", &draft);
        assert_eq!(repeat.state, ActionState::Blocked);
        assert!(repeat.blocked.unwrap().contains("already sent"));

        // 未执行的旧拟执行动作已作废；纠正后必须先同窗读数再计划新输入。
        let guarded = p.plan("computer_click", &click_at);
        assert_eq!(guarded.state, ActionState::Blocked);
        assert!(guarded.blocked.unwrap().contains("after the correction"));
        let mut fresh = observe("w1", (100, 50), "page-1");
        p.record("computer_observe", &win("w1"), &mut fresh);
        let retry_pending = p.plan("computer_click", &click_at);
        assert_eq!(retry_pending.state, ActionState::Planned);
        assert!(p.begin_send(&retry_pending.action_id));
        assert_eq!(
            p.finish_send(&retry_pending.action_id, SendOutcome::Sent),
            ActionState::Sent
        );
        send(&mut p, "computer_click", click_at.clone());

        // 已发送但未核实的点击在纠正后也不能重新获得执行资格。
        p.note_correction();
        let blocked_click = p.plan("computer_click", &click_at);
        assert_eq!(blocked_click.state, ActionState::Blocked);
        assert!(blocked_click.blocked.unwrap().contains("already sent"));
    }

    #[test]
    fn correction_requires_a_fresh_same_window_reading_before_new_input() {
        let mut p = Progress::default();
        let draft = typed("w1", "草稿");
        let _ = send_planned(&mut p, "computer_type", &draft);
        p.note_correction();

        let w1_blocked = p.plan("computer_key", &key("w1", "tab"));
        assert_eq!(w1_blocked.state, ActionState::Blocked);
        assert!(w1_blocked.blocked.unwrap().contains("after the correction"));
        let w2_blocked = p.plan("computer_click", &click("w2", 10, 10));
        assert_eq!(w2_blocked.state, ActionState::Blocked);

        // 同窗成功读数只放行该窗；另一窗仍需自己的新基线。
        let mut fresh_w1 = observe("w1", (100, 50), "page-1");
        p.record("computer_observe", &win("w1"), &mut fresh_w1);
        assert!(p.has_reading("w1"));
        assert!(!p.has_reading("w2"));
        assert_eq!(
            p.plan("computer_key", &key("w1", "tab")).state,
            ActionState::Planned
        );
        let mut fresh_w2 = observe("w2", (100, 50), "page-2");
        p.record("computer_observe", &win("w2"), &mut fresh_w2);
        assert_eq!(
            p.plan("computer_click", &click("w2", 10, 10)).state,
            ActionState::Planned
        );

        // 输入回执本身不建立读数基线。
        p.record(
            "computer_type",
            &typed("w3", "x"),
            &mut ToolExecutionOutput::text("{}"),
        );
        assert!(!p.has_reading("w3"));
        assert_eq!(
            p.plan("computer_type", &typed("w3", "x")).state,
            ActionState::Blocked
        );
    }

    #[test]
    fn existing_readbacks_review_typed_drafts_without_unfreezing_actions() {
        let w1 = win("w1");
        let draft = "周五下午三点开会";
        let typed_args = typed("w1", draft);

        // 正确草稿：先有同窗 inspect 基线，再提交输入，动作后同窗 inspect 值变化且匹配。
        let mut p = Progress::default();
        p.set_review_gate(true, false, true);
        let mut baseline = inspect_field("w1", "");
        p.record("computer_inspect", &w1, &mut baseline);
        let _ = send_planned(&mut p, "computer_type", &typed_args);
        let mut correct = inspect_field("w1", draft);
        p.record("computer_inspect", &w1, &mut correct);
        let review = review_details(&correct);
        assert_eq!(review["actionId"], "action-1");
        assert_eq!(review["status"], "verified");
        assert_eq!(review["source"], "uia");
        assert_eq!(review["needsFrame"], false);
        assert!(p.has_unverified_input());
        let repeat = p.plan("computer_type", &typed_args);
        assert_eq!(repeat.state, ActionState::Blocked);

        // 权限未设置或已取消时，复核被停止且不建议新帧。
        let mut gated = Progress::default();
        let mut baseline = inspect_field("w1", "");
        gated.record("computer_inspect", &w1, &mut baseline);
        let _ = send_planned(&mut gated, "computer_type", &typed_args);
        let mut denied = inspect_field("w1", draft);
        gated.record("computer_inspect", &w1, &mut denied);
        let review = review_details(&denied);
        assert_eq!(review["status"], "stopped");
        assert_eq!(review["needsFrame"], false);
        gated.set_review_gate(true, true, true);
        let mut cancelled = inspect_field("w1", draft);
        gated.record("computer_inspect", &w1, &mut cancelled);
        assert_eq!(review_details(&cancelled)["status"], "stopped");
        gated.set_review_gate(true, false, false);
        let click_at = click("w1", 10, 10);
        let click_action = gated.plan("computer_click", &click_at);
        assert_eq!(click_action.state, ActionState::Planned);
        assert!(gated.begin_send(&click_action.action_id));
        assert_eq!(
            gated.finish_send(&click_action.action_id, SendOutcome::Sent),
            ActionState::Sent
        );
        gated.record(
            "computer_click",
            &click_at,
            &mut ToolExecutionOutput::text("{}"),
        );
        let mut no_frame = inspect_field("w1", draft);
        gated.record("computer_inspect", &w1, &mut no_frame);
        assert_eq!(review_details(&no_frame)["needsFrame"], false);

        // 错误草稿能否决；原动作仍保持未核实。
        let mut q = Progress::default();
        q.set_review_gate(true, false, true);
        let mut baseline = inspect_field("w1", "");
        q.record("computer_inspect", &w1, &mut baseline);
        let _ = send_planned(&mut q, "computer_type", &typed_args);
        let mut wrong = inspect_field("w1", "周五上午九点");
        q.record("computer_inspect", &w1, &mut wrong);
        assert_eq!(review_details(&wrong)["status"], "refuted");
        assert!(q.has_unverified_input());

        // 未知结果被同窗读数核对后仍冻结，且不会越过已核实动作。
        let mut unknown = Progress::default();
        unknown.set_review_gate(true, false, true);
        let planned = unknown.plan("computer_type", &typed_args);
        assert!(unknown.begin_send(&planned.action_id));
        assert_eq!(
            unknown.finish_send(&planned.action_id, SendOutcome::Unknown),
            ActionState::Unknown
        );
        let mut first_read = inspect_field("w1", "");
        unknown.record("computer_inspect", &w1, &mut first_read);
        assert_eq!(review_details(&first_read)["actionId"], "action-1");
        assert_eq!(review_details(&first_read)["status"], "noProgress");
        let mut second_read = inspect_field("w1", draft);
        unknown.record("computer_inspect", &w1, &mut second_read);
        assert_eq!(review_details(&second_read)["status"], "verified");
        assert_eq!(
            unknown.plan("computer_key", &key("w1", "enter")).state,
            ActionState::Blocked
        );
        assert!(unknown.has_unverified_input());

        // 最近一条已提交动作已核实后，不再回头评估更早的动作。
        let mut verified = Progress::default();
        verified.set_review_gate(true, false, true);
        let select_all = key("w1", "ctrl+a");
        let first = verified.plan("computer_key", &select_all);
        assert!(verified.begin_send(&first.action_id));
        assert_eq!(
            verified.finish_send(&first.action_id, SendOutcome::Sent),
            ActionState::Sent
        );
        let second = verified.plan("computer_key", &key("w1", "tab"));
        assert!(verified.begin_send(&second.action_id));
        assert_eq!(
            verified.finish_send(&second.action_id, SendOutcome::Verified),
            ActionState::Verified
        );
        let mut read = inspect_field("w1", draft);
        verified.record("computer_inspect", &w1, &mut read);
        assert!(read
            .details
            .as_ref()
            .unwrap()
            .get("desktopReview")
            .is_none());
    }

    #[test]
    fn scroll_review_requires_changed_visible_list_items() {
        let w1 = win("w1");
        let mut p = Progress::default();
        p.set_review_gate(true, false, true);
        let mut baseline = inspect_rows("w1", 0);
        p.record("computer_inspect", &w1, &mut baseline);
        let scroll_at = scroll("w1", 50, 25, -3);
        let _ = send_planned(&mut p, "computer_scroll", &scroll_at);

        let mut unchanged = inspect_rows("w1", 0);
        p.record("computer_inspect", &w1, &mut unchanged);
        assert_eq!(review_details(&unchanged)["status"], "noProgress");

        let mut scrolled = inspect_rows("w1", -20);
        p.record("computer_inspect", &w1, &mut scrolled);
        assert_eq!(review_details(&scrolled)["status"], "verified");
        assert_eq!(review_details(&scrolled)["source"], "uia");
        assert!(p.has_unverified_input());
        assert_eq!(
            p.plan("computer_scroll", &scroll_at).state,
            ActionState::Planned
        );
    }

    #[test]
    fn unrelated_or_truncated_controls_do_not_unlock_scroll() {
        let w = win("w1");
        let args = scroll("w1", 50, 25, -3);
        for truncated in [false, true] {
            let mut p = Progress::default();
            p.set_review_gate(true, false, true);
            p.record("computer_inspect", &w, &mut inspect_rows("w1", 0));
            send_planned(&mut p, "computer_scroll", &args);
            let mut read = inspect_rows("w1", if truncated { -20 } else { 0 });
            let mut meta = result_meta(&read.content).unwrap();
            meta["truncated"] = json!(truncated);
            let label = json!({"role":"label", "name":"Updated"});
            for table in ["nodes", "controls"] {
                meta[table].as_array_mut().unwrap().push(label.clone());
            }
            read.content[0] = ToolResultContentPart::Text {
                text: meta.to_string(),
            };
            p.record("computer_inspect", &w, &mut read);
            assert_eq!(change(&read), Some("changed"));
            assert_eq!(review_details(&read)["status"], "unverified");
            assert_eq!(p.plan("computer_scroll", &args).state, ActionState::Blocked);
        }
    }

    #[test]
    fn review_rejects_non_editable_truncated_or_unidentified_fields() {
        let w1 = win("w1");
        let draft = "周五下午三点开会";
        let typed_args = typed("w1", draft);

        // 非可写字段（缺少 editable:true）不判 Verified/Refuted。
        let mut ro = Progress::default();
        ro.set_review_gate(true, false, true);
        let mut base = inspect_field_with("w1", "Draft", "", false, false);
        ro.record("computer_inspect", &w1, &mut base);
        let _ = send_planned(&mut ro, "computer_type", &typed_args);
        let mut after = inspect_field_with("w1", "Draft", draft, false, false);
        ro.record("computer_inspect", &w1, &mut after);
        assert_eq!(review_details(&after)["status"], "unverified");

        // 控件表被截断时不判 Verified/Refuted。
        let mut cut = Progress::default();
        cut.set_review_gate(true, false, true);
        let mut base = inspect_field("w1", "");
        cut.record("computer_inspect", &w1, &mut base);
        let _ = send_planned(&mut cut, "computer_type", &typed_args);
        let mut truncated = inspect_field_with("w1", "Draft", "错误", true, true);
        cut.record("computer_inspect", &w1, &mut truncated);
        assert_eq!(review_details(&truncated)["status"], "unverified");

        // 同 path/下标但控件身份（名称/位置）改变，不因值匹配就核实。
        let mut renamed = Progress::default();
        renamed.set_review_gate(true, false, true);
        let mut base = inspect_field("w1", "");
        renamed.record("computer_inspect", &w1, &mut base);
        let _ = send_planned(&mut renamed, "computer_type", &typed_args);
        let mut after = inspect_field_with("w1", "Other", draft, true, false);
        renamed.record("computer_inspect", &w1, &mut after);
        assert_eq!(review_details(&after)["status"], "unverified");

        // 无同窗基线时，正确值不核实、错误值也不否决。
        for value in [draft, "错误草稿"] {
            let mut fresh = Progress::default();
            fresh.set_review_gate(true, false, true);
            let _ = send_planned(&mut fresh, "computer_type", &typed_args);
            let mut read = inspect_field("w1", value);
            fresh.record("computer_inspect", &w1, &mut read);
            let status = review_details(&read)["status"].as_str().unwrap();
            assert_ne!(status, "verified");
            assert_ne!(status, "refuted");
        }
    }

    #[test]
    fn unknown_result_freezes_all_inputs_after_same_window_reads() {
        let mut p = Progress::default();
        let w1 = win("w1");
        let draft = typed("w1", "草稿");
        let mut base = observe("w1", (100, 50), "page-1");
        p.record("computer_observe", &w1, &mut base);

        let first = p.plan("computer_type", &draft);
        assert!(p.begin_send(&first.action_id));
        assert_eq!(
            p.finish_send(&first.action_id, SendOutcome::Unknown),
            ActionState::Unknown
        );
        assert!(p.has_unverified_input());
        // 迟到/重复回执不降级未知状态。
        assert_eq!(
            p.finish_send(&first.action_id, SendOutcome::Sent),
            ActionState::Unknown
        );
        assert!(!p.begin_send(&first.action_id));

        // 同窗成功读数和控件读回都不能解冻，也不能推断写成功。
        let mut seen = observe("w1", (100, 50), "page-2");
        p.record("computer_observe", &w1, &mut seen);
        let mut inspected = inspect(
            "w1",
            (100, 50),
            (0, 0),
            json!([{ "role": "field", "value": "draft" }]),
        );
        p.record("computer_inspect", &w1, &mut inspected);

        for (name, args) in [
            ("computer_type", typed("w1", "另一段")),
            ("computer_click", click("w1", 20, 20)),
            ("computer_type", typed("w2", "草稿")),
            ("computer_key", key("w1", "enter")),
        ] {
            let decision = p.plan(name, &args);
            assert_eq!(decision.state, ActionState::Blocked);
            assert!(decision.blocked.unwrap().contains("unknown"));
        }

        // 纠正后 unknown 冻结仍优先于重新观察门禁。
        p.note_correction();
        let frozen = p.plan("computer_type", &typed("w1", "另一段"));
        assert_eq!(frozen.state, ActionState::Blocked);
        assert!(frozen.blocked.unwrap().contains("unknown"));
    }

    #[test]
    fn not_sent_releases_planned_action_and_late_begin_is_rejected() {
        let mut p = Progress::default();
        let click_at = click("w1", 40, 30);

        let first = p.plan("computer_click", &click_at);
        assert_eq!(first.state, ActionState::Planned);
        assert!(p.begin_send(&first.action_id));
        assert!(!p.begin_send(&first.action_id));
        assert_eq!(
            p.finish_send(&first.action_id, SendOutcome::NotSent),
            ActionState::Blocked
        );
        assert!(!p.has_unverified_input());
        assert!(!p.begin_send(&first.action_id));

        // NotSent 可从 Planned 直达 Blocked；确定未发送的输入可以重新拟执行。
        let second = p.plan("computer_click", &click_at);
        assert_eq!(second.state, ActionState::Planned);
        assert_eq!(
            p.finish_send(&second.action_id, SendOutcome::NotSent),
            ActionState::Blocked
        );
        assert!(!p.begin_send(&second.action_id));
        let third = p.plan("computer_click", &click_at);
        assert_eq!(third.state, ActionState::Planned);
    }

    #[test]
    fn verified_ctrl_a_is_distinct_from_unverified_repeat_guards() {
        let mut p = Progress::default();
        let select_all = key("w1", "ctrl+a");
        let first = p.plan("computer_key", &select_all);
        assert_eq!(first.state, ActionState::Planned);
        assert!(p.begin_send(&first.action_id));
        assert_eq!(
            p.finish_send(&first.action_id, SendOutcome::Verified),
            ActionState::Verified
        );
        assert!(p.block("computer_key", &select_all).is_none());
        let next = p.plan("computer_key", &select_all);
        assert_eq!(next.state, ActionState::Planned);
        assert!(next.blocked.is_none());
    }

    #[test]
    fn animation_is_not_evidence_to_repeat_a_scroll() {
        let mut p = Progress::default();
        p.set_review_gate(true, false, true);
        let w = win("w1");
        let scroll_at = scroll("w1", 50, 25, -3);
        p.record(
            "computer_observe",
            &w,
            &mut observe("w1", (100, 50), "page"),
        );
        send_planned(&mut p, "computer_scroll", &scroll_at);
        let mut animated = observe("w1", (100, 50), "animation");
        let mut meta = result_meta(&animated.content).unwrap();
        meta["frameSettled"] = json!(false);
        animated.content[0] = ToolResultContentPart::Text {
            text: meta.to_string(),
        };
        p.record("computer_observe", &w, &mut animated);
        assert_eq!(change(&animated), Some("changed"));
        assert_eq!(review_details(&animated)["status"], "unverified");
        assert_eq!(
            p.plan("computer_scroll", &scroll_at).state,
            ActionState::Blocked
        );
    }

    #[test]
    fn scroll_requires_page_change_evidence_and_correction_drops_it() {
        let mut p = Progress::default();
        let w1 = win("w1");
        let mut base = observe("w1", (100, 50), "page-1");
        p.record("computer_observe", &w1, &mut base);
        let scroll_at = scroll("w1", 50, 25, -3);
        let _first = send_planned(&mut p, "computer_scroll", &scroll_at);

        // 没有确认页面变化前，重复滚动被拦截。
        let blocked = p.plan("computer_scroll", &scroll_at);
        assert_eq!(blocked.state, ActionState::Blocked);
        assert!(blocked.blocked.unwrap().contains("no change"));

        // 真正看到页面变化是继续滚动的证据，但不是写操作已核实。
        let mut changed = observe("w1", (100, 50), "page-2");
        p.record("computer_observe", &w1, &mut changed);
        assert_eq!(change(&changed), Some("changed"));
        let _second = send_planned(&mut p, "computer_scroll", &scroll_at);

        // 下一页静止后再次拦截，不允许无限滚动。
        let mut stable = observe("w1", (100, 50), "page-2");
        p.record("computer_observe", &w1, &mut stable);
        assert_eq!(change(&stable), Some("unchanged"));
        assert_eq!(
            p.plan("computer_scroll", &scroll_at).state,
            ActionState::Blocked
        );

        send_planned(&mut p, "computer_key", &key("w1", "down"));
        p.record(
            "computer_observe",
            &w1,
            &mut observe("w1", (100, 50), "page-3"),
        );
        assert_eq!(
            p.plan("computer_scroll", &scroll_at).state,
            ActionState::Blocked
        );

        // 纠正清掉旧证据；未核实的旧滚动不因纠正重新获得执行资格。
        let mut other = Progress::default();
        let mut base = observe("w1", (100, 50), "page-1");
        other.record("computer_observe", &w1, &mut base);
        let _first = send_planned(&mut other, "computer_scroll", &scroll_at);
        let mut changed = observe("w1", (100, 50), "page-2");
        other.record("computer_observe", &w1, &mut changed);
        other.note_correction();
        let blocked = other.plan("computer_scroll", &scroll_at);
        assert_eq!(blocked.state, ActionState::Blocked);
        assert!(blocked.blocked.is_some());
    }

    #[test]
    fn ordinary_key_names_are_deduplicated_with_progress_exceptions() {
        let mut p = Progress::default();
        let w1 = win("w1");
        let mut base = observe("w1", (100, 50), "page-1");
        p.record("computer_observe", &w1, &mut base);

        // 重复 Enter/Tab 使用实际键名判重，不因同属“其他键”而被放行。
        let enter = key("w1", "enter");
        let _ = send_planned(&mut p, "computer_key", &enter);
        assert_eq!(p.plan("computer_key", &enter).state, ActionState::Blocked);
        let tab = key("w1", "tab");
        let _ = send_planned(&mut p, "computer_key", &tab);
        assert_eq!(p.plan("computer_key", &tab).state, ActionState::Blocked);

        // 翻页方向键没有变化证据时拦截，确认页面变化后可继续。
        let down = key("w1", "down");
        let _ = send_planned(&mut p, "computer_key", &down);
        assert_eq!(p.plan("computer_key", &down).state, ActionState::Blocked);
        let mut changed = observe("w1", (100, 50), "page-2");
        p.record("computer_observe", &w1, &mut changed);
        assert_eq!(change(&changed), Some("changed"));
        assert_eq!(p.plan("computer_key", &down).state, ActionState::Planned);
        assert_eq!(p.plan("computer_key", &enter).state, ActionState::Blocked);
    }
}
