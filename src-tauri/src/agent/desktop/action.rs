//! 桌面动作只在结构化调用结束时解析一次。规范参数与工具名组成宿主动作，
//! 截图标识留在当前任务中，不接受模型提交的绑定信息。
use serde_json::{json, Value};

use super::{coordinates, tool_coordinate_fields, DesktopProfile, DesktopTurn};
use crate::tools::COMPUTER_KEYS;

pub(in crate::agent) fn normalize_call(
    profile: DesktopProfile,
    turn: Option<&DesktopTurn>,
    name: &str,
    mut args: Value,
) -> Value {
    // `cua_repl` 及应用/窗口管理原语不依赖单张截图坐标换算，直接透传校验。
    if matches!(
        name,
        "cua_repl" | "computer_launch_app" | "computer_activate_window"
    ) {
        return args;
    }
    match normalize(profile, turn, name, &mut args) {
        Ok(()) => args,
        Err(reason) => json!({"__pragent_json_error": reason}),
    }
}

fn normalize(
    profile: DesktopProfile,
    turn: Option<&DesktopTurn>,
    name: &str,
    args: &mut Value,
) -> Result<(), &'static str> {
    if !profile.allows(name) {
        return Err("当前桌面协议仅允许列窗和读取控件；截图和输入需要图片能力及明确的桌面坐标制式");
    }
    let fields = args.as_object_mut().ok_or("桌面参数必须是对象")?;
    // v1 所有参数都是必填项。核对字段数和每个必填值，拒绝额外的句柄、路径与截图编号。
    let count = match name {
        "computer_windows" => 0,
        "computer_observe" | "computer_inspect" => 1,
        "computer_type" | "computer_key" => 2,
        "computer_click" => 3,
        "computer_scroll" => 4,
        "computer_drag" => 5,
        _ => return Err("未知桌面工具"),
    };
    if fields.len() != count {
        return Err("桌面参数缺失或包含未声明字段");
    }
    if name == "computer_windows" {
        return Ok(());
    }
    let window = fields
        .get("window")
        .and_then(Value::as_str)
        .filter(|token| !token.is_empty() && token.trim() == *token)
        .ok_or("需要 computer_windows 返回的窗口令牌")?;
    match name {
        "computer_type" => {
            let text = fields
                .get("text")
                .and_then(Value::as_str)
                .ok_or("需要文字参数")?;
            if text.is_empty() || text.chars().count() > 2000 || text.chars().any(char::is_control)
            {
                return Err("仅允许 1–2000 个字符的纯文本，不含控制字符");
            }
        }
        "computer_key" => {
            let key = fields
                .get("key")
                .and_then(Value::as_str)
                .ok_or("需要按键参数")?;
            if !COMPUTER_KEYS.contains(&key) {
                return Err("不支持此按键");
            }
        }
        "computer_scroll"
            if !matches!(
                fields.get("delta").and_then(Value::as_i64),
                Some(-20..=-1 | 1..=20)
            ) =>
        {
            return Err("滚动量必须是 -20 到 20 的非零整数");
        }
        _ => {}
    }
    let Some(axes) = tool_coordinate_fields(name) else {
        return Ok(());
    };
    let frame = turn
        .and_then(|t| t.frame.as_ref())
        .filter(|f| f.window == window)
        .ok_or("Missing or changed screenshot; call computer_observe again for this window")?;
    for &axis in axes {
        let dim = if matches!(axis, "x" | "toX") {
            frame.width
        } else {
            frame.height
        };
        let value = fields
            .get(axis)
            .and_then(Value::as_u64)
            .ok_or("坐标必须是非负整数")?;
        let pixel = match profile {
            DesktopProfile::Pixels => u32::try_from(value).ok().filter(|&p| p < dim),
            DesktopProfile::Relative1000 => coordinates::relative_to_pixel(value, dim),
            DesktopProfile::ReadOnly => None,
        }
        .ok_or("坐标不在本次截图或所声明制式的范围内")?;
        fields.insert(axis.into(), json!(pixel));
    }
    if name == "computer_drag" && fields["x"] == fields["toX"] && fields["y"] == fields["toY"] {
        return Err("drag start and end points must differ");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use DesktopProfile::*;

    #[test]
    fn read_only_is_enforced_even_for_unadvertised_calls() {
        for &name in crate::tools::COMPUTER_TOOL_NAMES {
            assert_eq!(
                ReadOnly.allows(name),
                matches!(
                    name,
                    "cua_repl"
                        | "computer_windows"
                        | "computer_inspect"
                        | "computer_launch_app"
                        | "computer_activate_window"
                )
            );
        }
        for (name, args) in [
            ("computer_key", json!({"window":"w", "key":"enter"})),
            ("computer_type", json!({"window":"w", "text":"草稿"})),
            ("computer_observe", json!({"window":"w"})),
        ] {
            assert!(
                normalize_call(ReadOnly, None, name, args.clone())["__pragent_json_error"]
                    .is_string()
            );
            for profile in [Pixels, Relative1000] {
                assert_eq!(normalize_call(profile, None, name, args.clone()), args);
            }
        }
    }

    #[test]
    fn neither_profile_accepts_unbound_or_out_of_contract_input() {
        for (name, args) in [
            ("computer_windows", json!({"observationId":"fake"})),
            ("computer_inspect", json!({"window":"w", "path":[0]})),
            ("computer_type", json!({"window":"w", "text":"line\n"})),
            ("computer_key", json!({"window":"w", "key":"ctrl+v"})),
            ("computer_click", json!({"window":"w", "x":1, "y":2})),
        ] {
            for profile in [Pixels, Relative1000] {
                assert!(
                    normalize_call(profile, None, name, args.clone())["__pragent_json_error"]
                        .is_string()
                );
            }
        }
    }
}
