# Freefall attribution

The Windows desktop backend under `src-tauri/src/tools/computer/native/` adapts
selected Rust code from [Freefall](https://github.com/walidboulanouar/freefall)
at commit `8fc22dd0255aebf05d1aa777dd2920ebdcdd472a`.

Upstream is licensed under the MIT License; the full license text is in
`freefall-LICENSE` next to this notice and must be retained when distributing
the bundled application.

Adapted pieces (Freefall `clients/windows/src/`):

- `win/capture.rs`, `win/jpeg.rs`, `frame.rs` → `computer/native/capture.rs`
  (Windows.Graphics.Capture per-window capture, D3D11 readback, downscaling and
  WIC JPEG encoding).
- `win/probe.rs`, `winlist.rs` → `computer/native/window.rs` (process start
  time identity, DWM window bounds, top-level discovery and the UIA root for
  Store app frames).
- `win/ax.rs`, `uia.rs` → `computer/native/uia.rs` (cached UI Automation reads,
  password hiding and pattern-based background press).
- `background.rs`, `win/input.rs`, parts of `keys.rs` → `computer/native/input.rs`
  (background window messages for click, wheel, text and non-modifier keys).

Changes from upstream: capture is restricted to one selected top-level window
and expects a fresh observation before coordinate actions; opaque per-process
window tokens replace executable-name selection; input is synchronous,
single-step and bound to the target window tree with no global pointer or
keyboard injection; UIA output is flattened to bounded JSON; the desktop hooks,
monitor capture, Drive mode and Python Brain are not included.

Key-name/text handling in `computer/native/input.rs` is also based on Freefall's
`keys.rs`, which credits the Windows port in
[aievolutionpl/Voice-control-agent](https://github.com/aievolutionpl/Voice-control-agent)
(`src/freefall/act/windows.py`, MIT License, Copyright (c) 2026 Freefall
contributors; the same MIT license text in `freefall-LICENSE` covers it).
