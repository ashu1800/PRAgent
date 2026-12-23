//! 动作后的纯复核策略：只评估已有同窗读数或回执，UIA 优先，必要时才建议动作后新帧；
//! 不发起读取或重试，不改变动作提交状态。缺少明确证据时不报成功。

use std::collections::hash_map::DefaultHasher;
use std::hash::Hasher;

use serde::Serialize;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::agent) enum ReviewSource {
    Uia,
    Frame,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::agent) enum ReviewStatus {
    Verified,
    Refuted,
    NoProgress,
    Unverified,
    Stopped,
}

/// `needs_frame` 只是建议；权限、取消、目标、截止或次数不满足时为 `Stopped`。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::agent) struct ReviewOutcome {
    pub status: ReviewStatus,
    pub source: Option<ReviewSource>,
    pub needs_frame: bool,
}

/// 输入文本的哈希与字符数指纹，不保存原文供复核比对。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::agent) struct TextFingerprint {
    hash: u64,
    chars: usize,
}

impl TextFingerprint {
    pub(in crate::agent) fn of(text: &str) -> Self {
        let mut hasher = DefaultHasher::new();
        hasher.write(text.as_bytes());
        Self {
            hash: hasher.finish(),
            chars: text.chars().count(),
        }
    }

    fn matches(self, observed: &str) -> bool {
        Self::of(observed) == self
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::agent) enum ReviewAction {
    Click,
    Type { text: TextFingerprint },
    Key,
    Scroll,
    Drag,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::agent) struct ReviewPolicy {
    pub primary: ReviewSource,
    pub frame_fallback: bool,
    pub max_attempts: u8,
    pub deadline_ms: u64,
}

impl ReviewPolicy {
    fn can_use_frame(self) -> bool {
        self.primary == ReviewSource::Uia && self.frame_fallback
    }
}

impl ReviewAction {
    pub(in crate::agent) fn policy(self) -> ReviewPolicy {
        match self {
            Self::Click => ReviewPolicy {
                primary: ReviewSource::Uia,
                frame_fallback: true,
                max_attempts: 2,
                deadline_ms: 1_500,
            },
            Self::Type { .. } => ReviewPolicy {
                primary: ReviewSource::Uia,
                frame_fallback: true,
                max_attempts: 2,
                deadline_ms: 2_500,
            },
            Self::Key => ReviewPolicy {
                primary: ReviewSource::Uia,
                frame_fallback: true,
                max_attempts: 2,
                deadline_ms: 1_500,
            },
            Self::Scroll => ReviewPolicy {
                primary: ReviewSource::Uia,
                frame_fallback: true,
                max_attempts: 2,
                deadline_ms: 1_500,
            },
            Self::Drag => ReviewPolicy {
                primary: ReviewSource::Uia,
                frame_fallback: false,
                max_attempts: 1,
                deadline_ms: 1_500,
            },
        }
    }
}

/// 同窗非敏感可编辑控件的读数；`changed` 只表示相对该窗上一次成功 inspect 的值变化。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::agent) struct FieldReading {
    pub value: String,
    pub visible: bool,
    pub changed: bool,
}

/// 同窗 UIA 读数；密码控件和不可编辑控件不进入 `fields`。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::agent) struct UiaReading {
    pub window: String,
    pub seq: u64,
    pub sampled_ms: u64,
    pub accessible: bool,
    pub secure: bool,
    pub changed: bool,
    pub list_changed: bool,
    pub fields: Vec<FieldReading>,
}

/// 动作后的同窗新帧；画面变化本身不是动作成功证明。
#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::agent) struct FrameReading {
    pub window: String,
    pub seq: u64,
    pub sampled_ms: u64,
    pub changed: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(in crate::agent) enum Reading {
    Uia(UiaReading),
    Frame(FrameReading),
}

impl Reading {
    fn window(&self) -> &str {
        match self {
            Self::Uia(reading) => &reading.window,
            Self::Frame(reading) => &reading.window,
        }
    }

    fn seq(&self) -> u64 {
        match self {
            Self::Uia(reading) => reading.seq,
            Self::Frame(reading) => reading.seq,
        }
    }

    fn sampled_ms(&self) -> u64 {
        match self {
            Self::Uia(reading) => reading.sampled_ms,
            Self::Frame(reading) => reading.sampled_ms,
        }
    }
}

/// 复核边界；`action_ms`、`now_ms` 和读数的 `sampled_ms` 使用同一时间基准。
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::agent) struct ReviewContext<'a> {
    /// 本次成功桌面工具的许可；拒绝或只读时为 false。
    pub allowed: bool,
    /// 运行已停止或当前意图已取消。
    pub cancelled: bool,
    /// 当前窗口是否已有截图授权；未授权时禁止建议新帧，但仍允许无图 UIA 验证。
    pub allow_frame: bool,
    pub target: Option<&'a str>,
    pub action_window: &'a str,
    pub action_seq: u64,
    pub action_ms: u64,
    pub now_ms: u64,
    pub attempts: u8,
}

/// 评估一次动作后的复核。`None` 表示只有发送回执、没有操作后读数。
/// 本函数只读取传入数据，不发起读取、重试输入或改变防重状态。
pub(in crate::agent) fn review(
    action: &ReviewAction,
    context: &ReviewContext<'_>,
    reading: Option<&Reading>,
) -> ReviewOutcome {
    let stopped = || ReviewOutcome {
        status: ReviewStatus::Stopped,
        source: None,
        needs_frame: false,
    };
    if !context.allowed || context.cancelled || context.target != Some(context.action_window) {
        return stopped();
    }
    let policy = action.policy();
    if context.now_ms.saturating_sub(context.action_ms) > policy.deadline_ms
        || context.attempts >= policy.max_attempts
    {
        return stopped();
    }
    let allow_frame = context.allow_frame && policy.can_use_frame();
    let Some(reading) = reading else {
        return ReviewOutcome {
            status: ReviewStatus::Unverified,
            source: None,
            needs_frame: false,
        };
    };
    let source = match reading {
        Reading::Uia(_) => ReviewSource::Uia,
        Reading::Frame(_) => ReviewSource::Frame,
    };
    let remaining = allow_frame && context.attempts.saturating_add(1) < policy.max_attempts;
    if reading.window() != context.action_window
        || reading.seq() <= context.action_seq
        || reading.sampled_ms() < context.action_ms
    {
        return ReviewOutcome {
            status: ReviewStatus::Unverified,
            source: None,
            needs_frame: remaining,
        };
    }
    if reading.sampled_ms().saturating_sub(context.action_ms) > policy.deadline_ms {
        return ReviewOutcome {
            status: ReviewStatus::Unverified,
            source: None,
            needs_frame: false,
        };
    }
    if source == ReviewSource::Frame && !allow_frame {
        return ReviewOutcome {
            status: ReviewStatus::Unverified,
            source: None,
            needs_frame: false,
        };
    }
    match reading {
        Reading::Uia(uia) => review_uia(action, uia, remaining),
        Reading::Frame(frame) => review_frame(frame),
    }
}

fn verified(source: ReviewSource) -> ReviewOutcome {
    ReviewOutcome {
        status: ReviewStatus::Verified,
        source: Some(source),
        needs_frame: false,
    }
}

fn outcome(status: ReviewStatus, source: ReviewSource, needs_frame: bool) -> ReviewOutcome {
    ReviewOutcome {
        status,
        source: Some(source),
        needs_frame,
    }
}

fn review_uia(action: &ReviewAction, reading: &UiaReading, can_frame: bool) -> ReviewOutcome {
    let source = ReviewSource::Uia;
    if !reading.accessible {
        return outcome(ReviewStatus::Unverified, source, can_frame);
    }
    let fields: Vec<&FieldReading> = reading
        .fields
        .iter()
        .filter(|field| field.visible)
        .collect();
    let explicit_change = reading.list_changed || fields.iter().any(|field| field.changed);
    match action {
        ReviewAction::Type { text } => {
            if fields.len() != 1 {
                // 需要唯一可见非敏感可编辑候选；无候选时不核实，多候选时不猜接收控件。
                return outcome(
                    ReviewStatus::Unverified,
                    source,
                    fields.is_empty() && can_frame && !reading.secure,
                );
            }
            let field = fields[0];
            if !field.changed {
                return if reading.changed || text.matches(&field.value) {
                    outcome(ReviewStatus::Unverified, source, false)
                } else {
                    outcome(ReviewStatus::NoProgress, source, false)
                };
            }
            if text.matches(&field.value) {
                verified(source)
            } else {
                outcome(ReviewStatus::Refuted, source, false)
            }
        }
        ReviewAction::Click => {
            // 当前 UIA 读数没有接收控件/焦点身份，任意变化都不足以核实点击。
            outcome(ReviewStatus::Unverified, source, can_frame)
        }
        ReviewAction::Key | ReviewAction::Drag => {
            // 没有真实焦点、选区或回调元数据前，泛化变化只能保持未核实。
            if explicit_change || reading.changed {
                outcome(ReviewStatus::Unverified, source, can_frame)
            } else {
                outcome(ReviewStatus::NoProgress, source, false)
            }
        }
        ReviewAction::Scroll => {
            if reading.list_changed {
                verified(source)
            } else if reading.changed {
                outcome(ReviewStatus::Unverified, source, can_frame)
            } else {
                outcome(ReviewStatus::NoProgress, source, false)
            }
        }
    }
}

fn review_frame(reading: &FrameReading) -> ReviewOutcome {
    let source = ReviewSource::Frame;
    if reading.changed {
        // 帧散列变化只能是线索，不能证明输入或滚动达成。
        outcome(ReviewStatus::Unverified, source, false)
    } else {
        outcome(ReviewStatus::NoProgress, source, false)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn context<'a>(
        action_window: &'a str,
        target: Option<&'a str>,
        action_seq: u64,
        action_ms: u64,
        now_ms: u64,
        attempts: u8,
    ) -> ReviewContext<'a> {
        ReviewContext {
            allowed: true,
            cancelled: false,
            allow_frame: true,
            target,
            action_window,
            action_seq,
            action_ms,
            now_ms,
            attempts,
        }
    }

    fn field(value: &str, changed: bool) -> FieldReading {
        FieldReading {
            value: value.into(),
            visible: true,
            changed,
        }
    }

    fn uia(seq: u64, changed: bool, list_changed: bool, fields: Vec<FieldReading>) -> Reading {
        Reading::Uia(UiaReading {
            window: "w1".into(),
            seq,
            sampled_ms: 1_100,
            accessible: true,
            secure: false,
            changed,
            list_changed,
            fields,
        })
    }

    fn frame(seq: u64, changed: bool) -> Reading {
        Reading::Frame(FrameReading {
            window: "w1".into(),
            seq,
            sampled_ms: 1_200,
            changed,
        })
    }

    #[test]
    fn policies_prefer_uia_and_allow_bounded_frame_fallback() {
        let typed = ReviewAction::Type {
            text: TextFingerprint::of("草稿"),
        };
        for action in [
            ReviewAction::Click,
            typed,
            ReviewAction::Key,
            ReviewAction::Scroll,
            ReviewAction::Drag,
        ] {
            let policy = action.policy();
            assert_eq!(policy.primary, ReviewSource::Uia);
            assert!(policy.max_attempts > 0 && policy.deadline_ms > 0);
        }
        assert!(ReviewAction::Click.policy().frame_fallback);
        assert!(ReviewAction::Key.policy().frame_fallback);
        assert!(ReviewAction::Scroll.policy().frame_fallback);
        assert!(!ReviewAction::Drag.policy().frame_fallback);
        assert_eq!(typed.policy().max_attempts, 2);
        assert_eq!(ReviewAction::Drag.policy().max_attempts, 1);
    }

    #[test]
    fn type_verification_requires_one_changed_editable_field() {
        let action = ReviewAction::Type {
            text: TextFingerprint::of("周五下午三点开会"),
        };
        let ctx = context("w1", Some("w1"), 5, 1_000, 1_200, 0);

        let correct = uia(6, true, false, vec![field("周五下午三点开会", true)]);
        assert_eq!(
            review(&action, &ctx, Some(&correct)),
            ReviewOutcome {
                status: ReviewStatus::Verified,
                source: Some(ReviewSource::Uia),
                needs_frame: false,
            }
        );
        let wrong = uia(6, true, false, vec![field("周四上午九点", true)]);
        assert_eq!(
            review(&action, &ctx, Some(&wrong)).status,
            ReviewStatus::Refuted
        );
        let ignored = uia(6, false, false, vec![field("", false)]);
        assert_eq!(
            review(&action, &ctx, Some(&ignored)).status,
            ReviewStatus::NoProgress
        );

        // 输入前已有相同值、多个控件同时变化、无关于动作的变化都不算核实。
        let already_there = uia(6, false, false, vec![field("周五下午三点开会", false)]);
        assert_eq!(
            review(&action, &ctx, Some(&already_there)).status,
            ReviewStatus::Unverified
        );
        let unrelated = uia(6, true, false, vec![field("", false)]);
        assert_eq!(
            review(&action, &ctx, Some(&unrelated)).status,
            ReviewStatus::Unverified
        );
        let ambiguous = uia(
            6,
            true,
            false,
            vec![field("周五下午三点开会", true), field("别的", true)],
        );
        assert_eq!(
            review(&action, &ctx, Some(&ambiguous)).status,
            ReviewStatus::Unverified
        );
        let two_candidates = uia(
            6,
            true,
            false,
            vec![field("周五下午三点开会", true), field("", false)],
        );
        assert_eq!(
            review(&action, &ctx, Some(&two_candidates)).status,
            ReviewStatus::Unverified
        );

        // 不可见控件、密码控件和仅发送回执不判成功。
        let hidden = Reading::Uia(UiaReading {
            window: "w1".into(),
            seq: 6,
            sampled_ms: 1_100,
            accessible: true,
            secure: false,
            changed: true,
            list_changed: false,
            fields: vec![FieldReading {
                value: "周五下午三点开会".into(),
                visible: false,
                changed: true,
            }],
        });
        assert_eq!(
            review(&action, &ctx, Some(&hidden)).status,
            ReviewStatus::Unverified
        );
        let secure = Reading::Uia(UiaReading {
            window: "w1".into(),
            seq: 6,
            sampled_ms: 1_100,
            accessible: true,
            secure: true,
            changed: true,
            list_changed: false,
            fields: Vec::new(),
        });
        let secure_outcome = review(&action, &ctx, Some(&secure));
        assert_eq!(
            (secure_outcome.status, secure_outcome.needs_frame),
            (ReviewStatus::Unverified, false)
        );
        assert_eq!(
            review(&action, &ctx, None),
            ReviewOutcome {
                status: ReviewStatus::Unverified,
                source: None,
                needs_frame: false,
            }
        );

        // 新帧变化不是文本成功证明。
        assert_eq!(
            review(&action, &ctx, Some(&frame(6, true))).status,
            ReviewStatus::Unverified
        );
        assert_eq!(
            review(&action, &ctx, Some(&frame(6, false))).status,
            ReviewStatus::NoProgress
        );
    }

    #[test]
    fn generic_changes_need_explicit_evidence_and_stale_or_wrong_window_is_rejected() {
        let ctx = context("w1", Some("w1"), 5, 1_000, 1_200, 0);
        let generic = uia(6, true, false, vec![field("", false)]);
        let changed_field = uia(6, true, false, vec![field("新值", true)]);
        let list_changed = uia(6, true, true, Vec::new());

        // 点击没有接收控件/焦点身份，任意列表或控件变化都不算核实。
        assert_eq!(
            review(&ReviewAction::Click, &ctx, Some(&generic)).status,
            ReviewStatus::Unverified
        );
        assert_eq!(
            review(&ReviewAction::Click, &ctx, Some(&changed_field)).status,
            ReviewStatus::Unverified
        );
        assert_eq!(
            review(&ReviewAction::Click, &ctx, Some(&list_changed)).status,
            ReviewStatus::Unverified
        );
        let unchanged_click = review(
            &ReviewAction::Click,
            &ctx,
            Some(&uia(6, false, false, Vec::new())),
        );
        assert_eq!(unchanged_click.status, ReviewStatus::Unverified);
        assert!(unchanged_click.needs_frame);

        // 按键和拖动不把无关变化或稳定帧当作成功。
        for action in [ReviewAction::Key, ReviewAction::Drag] {
            assert_eq!(
                review(&action, &ctx, Some(&generic)).status,
                ReviewStatus::Unverified
            );
            assert_eq!(
                review(&action, &ctx, Some(&changed_field)).status,
                ReviewStatus::Unverified
            );
            assert_eq!(
                review(&action, &ctx, Some(&list_changed)).status,
                ReviewStatus::Unverified
            );
            assert_eq!(
                review(&action, &ctx, Some(&uia(6, false, false, Vec::new()))).status,
                ReviewStatus::NoProgress
            );
        }
        let drag_frame = review(&ReviewAction::Drag, &ctx, Some(&frame(6, true)));
        assert_eq!(
            (drag_frame.status, drag_frame.source, drag_frame.needs_frame),
            (ReviewStatus::Unverified, None, false)
        );
        let drag_receipt = review(&ReviewAction::Drag, &ctx, None);
        assert_eq!(
            (drag_receipt.status, drag_receipt.needs_frame),
            (ReviewStatus::Unverified, false)
        );

        // 滚动需要可见列表项/位置变化；稳定帧散列变化也不够。
        assert_eq!(
            review(&ReviewAction::Scroll, &ctx, Some(&generic)).status,
            ReviewStatus::Unverified
        );
        assert_eq!(
            review(&ReviewAction::Scroll, &ctx, Some(&changed_field)).status,
            ReviewStatus::Unverified
        );
        assert_eq!(
            review(
                &ReviewAction::Scroll,
                &ctx,
                Some(&uia(6, false, false, Vec::new()))
            )
            .status,
            ReviewStatus::NoProgress
        );
        assert_eq!(
            review(&ReviewAction::Scroll, &ctx, Some(&list_changed)).status,
            ReviewStatus::Verified
        );
        for changed in [true, false] {
            let outcome = review(&ReviewAction::Scroll, &ctx, Some(&frame(6, changed)));
            assert_ne!(outcome.status, ReviewStatus::Verified);
        }

        // 旧序号、早于动作的采样时间与错窗读数均被拒绝。
        let stale_seq = uia(5, true, true, vec![field("新值", true)]);
        let outcome = review(&ReviewAction::Click, &ctx, Some(&stale_seq));
        assert_eq!(
            (outcome.status, outcome.source),
            (ReviewStatus::Unverified, None)
        );
        let mut stale_time = frame(6, true);
        if let Reading::Frame(reading) = &mut stale_time {
            reading.sampled_ms = 999;
        }
        let outcome = review(&ReviewAction::Scroll, &ctx, Some(&stale_time));
        assert_eq!(
            (outcome.status, outcome.source),
            (ReviewStatus::Unverified, None)
        );
        let wrong_window = Reading::Uia(UiaReading {
            window: "w2".into(),
            seq: 6,
            sampled_ms: 1_100,
            accessible: true,
            secure: false,
            changed: true,
            list_changed: true,
            fields: Vec::new(),
        });
        let outcome = review(&ReviewAction::Scroll, &ctx, Some(&wrong_window));
        assert_eq!(
            (outcome.status, outcome.source),
            (ReviewStatus::Unverified, None)
        );
    }

    #[test]
    fn gate_stops_review_on_permission_cancel_target_deadline_and_exhausted_attempts() {
        let action = ReviewAction::Type {
            text: TextFingerprint::of("周五下午三点开会"),
        };
        let good = uia(6, true, false, vec![field("周五下午三点开会", true)]);

        // 迟到但在截止内的读数有效；超过截止不再复核。
        let delayed = context("w1", Some("w1"), 5, 1_000, 2_000, 0);
        assert_eq!(
            review(&action, &delayed, Some(&good)).status,
            ReviewStatus::Verified
        );
        let expired = context("w1", Some("w1"), 5, 1_000, 3_501, 0);
        assert_eq!(
            review(&action, &expired, Some(&good)).status,
            ReviewStatus::Stopped
        );

        let mut denied = context("w1", Some("w1"), 5, 1_000, 1_200, 0);
        denied.allowed = false;
        let cancelled = ReviewContext {
            cancelled: true,
            ..context("w1", Some("w1"), 5, 1_000, 1_200, 0)
        };
        let other_target = context("w1", Some("w2"), 5, 1_000, 1_200, 0);
        let no_target = context("w1", None, 5, 1_000, 1_200, 0);
        let exhausted = context("w1", Some("w1"), 5, 1_000, 1_200, 2);
        for ctx in [denied, cancelled, other_target, no_target, exhausted] {
            assert_eq!(
                review(&action, &ctx, Some(&good)),
                ReviewOutcome {
                    status: ReviewStatus::Stopped,
                    source: None,
                    needs_frame: false,
                }
            );
            assert_eq!(review(&action, &ctx, None).status, ReviewStatus::Stopped);
        }

        // 没有截图授权时不建议新帧，但无图 UIA 仍可核实文本。
        let no_screenshot = ReviewContext {
            allow_frame: false,
            ..context("w1", Some("w1"), 5, 1_000, 1_200, 0)
        };
        assert_eq!(
            review(&action, &no_screenshot, Some(&good)).status,
            ReviewStatus::Verified
        );
        let unverified = review(
            &action,
            &no_screenshot,
            Some(&uia(6, true, false, vec![field("", false)])),
        );
        assert_eq!(
            (unverified.status, unverified.needs_frame),
            (ReviewStatus::Unverified, false)
        );
        let frame_denied = review(&ReviewAction::Scroll, &no_screenshot, Some(&frame(6, true)));
        assert_eq!(
            (frame_denied.status, frame_denied.source),
            (ReviewStatus::Unverified, None)
        );

        let last = context("w1", Some("w1"), 5, 1_000, 1_200, 1);
        let outcome = review(
            &ReviewAction::Click,
            &last,
            Some(&uia(6, false, false, Vec::new())),
        );
        assert_eq!(
            (outcome.status, outcome.needs_frame),
            (ReviewStatus::Unverified, false)
        );
    }
}
