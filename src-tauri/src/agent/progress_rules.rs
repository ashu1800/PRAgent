//! Deterministic progress discipline for tool-heavy runs.
//!
//! Tracks how many consecutive assistant steps carried no prose, so the runner can
//! inject a narration reminder and optionally deny a silent tool batch. The
//! system-prompt section that explains the rule lives with the settings defaults;
//! this module only owns the counter and the decisions derived from it.

use crate::config::settings::ProgressRulesSettings;

/// Tools that must never be denied by the hard gate: `ask_user` hands control back
/// to the human, so failing it would only force a pointless retry.
pub const GATE_EXEMPT_TOOLS: &[&str] = &["ask_user"];

/// Whether a tool name is exempt from the hard gate.
pub fn is_gate_exempt(name: &str) -> bool {
    GATE_EXEMPT_TOOLS
        .iter()
        .any(|exempt| exempt.eq_ignore_ascii_case(name))
}

/// Whether one assistant step counted as silent: it issued tool calls but carried
/// no non-empty text block. Reasoning blocks alone do not count as narration.
pub fn assistant_step_is_silent(content: &[crate::llm::AssistantContentPart]) -> bool {
    !content.iter().any(|part| match part {
        crate::llm::AssistantContentPart::Text { text } => !text.trim().is_empty(),
        _ => false,
    })
}

/// Per-run counter of consecutive silent steps plus whether the current silent run
/// already produced a reminder.
#[derive(Debug, Clone, Default)]
pub struct ProgressTracker {
    silent_steps: u32,
    nudged: bool,
}

impl ProgressTracker {
    /// Record one assistant step.
    ///
    /// - A step with prose resets the run and re-arms the reminder, including a
    ///   text-only step that ends the turn: goal continuation and queued follow-ups
    ///   re-enter the loop and must not inherit a stale silent run.
    /// - A step with tool calls but no prose advances the counter.
    /// - Anything else (no prose and no tool calls) leaves the counter untouched.
    pub fn record_step(&mut self, silent: bool, has_tool_calls: bool) {
        if !silent {
            self.silent_steps = 0;
            self.nudged = false;
        } else if has_tool_calls {
            self.silent_steps = self.silent_steps.saturating_add(1);
        }
    }

    pub fn silent_steps(&self) -> u32 {
        self.silent_steps
    }

    /// The reminder to inject before the next model request, when the silent run
    /// has reached the configured threshold and no reminder was sent yet.
    ///
    /// The counter deliberately keeps its value: if the model ignores the reminder
    /// and stays silent, the gate can fire on the very next batch instead of
    /// granting another full window.
    pub fn take_reminder(&mut self, cfg: &ProgressRulesSettings) -> Option<String> {
        if !cfg.is_enabled() || !cfg.is_nudge_enabled() {
            return None;
        }
        if self.silent_steps < cfg.effective_every_steps() || self.nudged {
            return None;
        }
        self.nudged = true;
        Some(cfg.effective_reminder())
    }

    /// Whether the next tool batch must be denied.
    ///
    /// With the nudge on, the gate only fires after the reminder was already
    /// delivered; with it off (or with an empty reminder) the gate fires as soon
    /// as the threshold is reached.
    pub fn should_gate(&self, cfg: &ProgressRulesSettings) -> bool {
        cfg.is_enabled()
            && cfg.is_gate_enabled()
            && self.silent_steps >= cfg.effective_every_steps()
            && (self.nudged || !cfg.is_nudge_enabled())
    }

    /// Record that the pending batch was denied.
    ///
    /// The counter restarts so the gate fires at most once per silent window: a
    /// model that keeps ignoring both the reminder and the failure text cannot
    /// drive an unbounded stream of back-to-back failed calls.
    pub fn mark_gated(&mut self) {
        self.silent_steps = 0;
        self.nudged = false;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::llm::AssistantContentPart;

    fn text(value: &str) -> AssistantContentPart {
        AssistantContentPart::Text {
            text: value.to_string(),
        }
    }

    fn call() -> AssistantContentPart {
        AssistantContentPart::ToolCall {
            id: "call-1".to_string(),
            name: "bash".to_string(),
            arguments: serde_json::json!({ "command": "ls" }),
        }
    }

    fn cfg() -> ProgressRulesSettings {
        ProgressRulesSettings {
            enabled: Some(true),
            every_steps: Some(3),
            nudge: Some(true),
            fail_on_silent: Some(true),
            reminder: Some("REMIND".to_string()),
            gate_message: Some("GATE".to_string()),
            text: Some(String::new()),
        }
    }

    #[test]
    fn reasoning_and_tool_calls_alone_are_silent_but_text_is_not() {
        assert!(assistant_step_is_silent(&[call()]));
        assert!(!assistant_step_is_silent(&[
            text("查完了，接下来改代码"),
            call()
        ]));
        assert!(assistant_step_is_silent(&[text("   "), call()]));
    }

    #[test]
    fn reminder_fires_once_per_silent_run_at_the_threshold() {
        let mut tracker = ProgressTracker::default();
        let cfg = cfg();
        for _ in 0..2 {
            tracker.record_step(true, true);
            assert_eq!(tracker.take_reminder(&cfg), None);
        }
        tracker.record_step(true, true);
        assert_eq!(tracker.take_reminder(&cfg).as_deref(), Some("REMIND"));
        // Same silent run: no second reminder before narration resets it.
        tracker.record_step(true, true);
        assert_eq!(tracker.take_reminder(&cfg), None);
        // Narration resets and re-arms the reminder.
        tracker.record_step(false, false);
        for _ in 0..3 {
            tracker.record_step(true, true);
        }
        assert_eq!(tracker.take_reminder(&cfg).as_deref(), Some("REMIND"));
    }

    #[test]
    fn gate_waits_for_the_reminder_then_keeps_denying_until_narration() {
        let mut tracker = ProgressTracker::default();
        let cfg = cfg();
        for _ in 0..3 {
            tracker.record_step(true, true);
        }
        // Threshold reached but the reminder has not been delivered yet.
        assert!(!tracker.should_gate(&cfg));
        assert!(tracker.take_reminder(&cfg).is_some());
        // The model ignores the reminder: the gate denies this batch, then the
        // window restarts so it cannot fire on every consecutive step forever.
        tracker.record_step(true, true);
        assert!(tracker.should_gate(&cfg));
        tracker.mark_gated();
        assert!(!tracker.should_gate(&cfg));
        for _ in 0..2 {
            tracker.record_step(true, true);
        }
        assert!(!tracker.should_gate(&cfg));
        tracker.record_step(true, true);
        assert_eq!(tracker.take_reminder(&cfg).as_deref(), Some("REMIND"));
        tracker.record_step(true, true);
        assert!(tracker.should_gate(&cfg));
        tracker.record_step(false, false);
        assert!(!tracker.should_gate(&cfg));
    }

    #[test]
    fn gate_fires_immediately_when_the_nudge_is_disabled() {
        let mut tracker = ProgressTracker::default();
        let mut cfg = cfg();
        cfg.nudge = Some(false);
        for _ in 0..3 {
            tracker.record_step(true, true);
        }
        assert!(tracker.should_gate(&cfg));
    }

    #[test]
    fn disabled_rules_never_remind_or_gate() {
        let mut tracker = ProgressTracker::default();
        let mut cfg = cfg();
        cfg.enabled = Some(false);
        for _ in 0..10 {
            tracker.record_step(true, true);
        }
        assert_eq!(tracker.take_reminder(&cfg), None);
        assert!(!tracker.should_gate(&cfg));
    }

    #[test]
    fn empty_text_disables_the_gate_and_empty_reminder_disables_the_nudge() {
        let mut no_gate = cfg();
        no_gate.gate_message = Some(String::new());
        let mut tracker = ProgressTracker::default();
        for _ in 0..10 {
            tracker.record_step(true, true);
        }
        assert!(!tracker.should_gate(&no_gate));

        let mut no_nudge = cfg();
        no_nudge.reminder = Some(String::new());
        let mut tracker = ProgressTracker::default();
        for _ in 0..10 {
            tracker.record_step(true, true);
        }
        assert_eq!(tracker.take_reminder(&no_nudge), None);
        // Without a reminder the gate is the only enforced layer.
        assert!(tracker.should_gate(&no_nudge));
    }

    #[test]
    fn a_narrated_turn_end_resets_the_run_before_the_next_turn() {
        let mut tracker = ProgressTracker::default();
        let cfg = cfg();
        for _ in 0..5 {
            tracker.record_step(true, true);
        }
        assert_eq!(tracker.silent_steps(), 5);
        // A text-only step ends the turn; goal continuation then re-enters the loop.
        // The stale run must not trigger a reminder on the fresh turn.
        tracker.record_step(false, false);
        assert_eq!(tracker.silent_steps(), 0);
        assert_eq!(tracker.take_reminder(&cfg), None);
        assert!(!tracker.should_gate(&cfg));
    }

    #[test]
    fn a_step_without_prose_or_tool_calls_leaves_the_run_untouched() {
        let mut tracker = ProgressTracker::default();
        let cfg = cfg();
        for _ in 0..3 {
            tracker.record_step(true, true);
        }
        // An empty step (e.g. a provider that ended with neither text nor a call)
        // must neither advance the run nor reset it.
        tracker.record_step(true, false);
        assert_eq!(tracker.silent_steps(), 3);
        assert_eq!(tracker.take_reminder(&cfg).as_deref(), Some("REMIND"));
    }

    #[test]
    fn ask_user_is_exempt_from_the_gate() {
        assert!(is_gate_exempt("ask_user"));
        assert!(is_gate_exempt("ASK_USER"));
        assert!(!is_gate_exempt("bash"));
        assert!(!is_gate_exempt("present"));
    }
}
