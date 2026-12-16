"use strict";

// UI strings for the standalone Progress rules plugin iframe.
const I18N = {
  zh: {
    "pr.title": "过程纪律",
    "pr.everySteps": "提醒间隔",
    "pr.everyStepsHint": "连续多少个「只调用工具、没有正文」的步骤后触发提醒或硬闸。",
    "pr.stepsUnit": "步",
    "pr.nudge": "注入提醒",
    "pr.nudgeHint": "达到阈值时向模型注入一条一次性提醒，要求先通报再继续。",
    "pr.gate": "硬闸",
    "pr.gateHint": "忽略提醒后，下一次工具调用直接失败并返回错误，直到模型补上正文。子智能体与 ask_user 不受影响。",
    "pr.promptNote": "该段落会覆盖「尽量少打断用户」的默认风格要求：长任务中智能体会主动逐步通报。",
    "pr.text": "提示词段落",
    "pr.textHint": "每次请求都会重新渲染，对话压缩不会把它摘要掉；留空则不再追加。",
    "pr.reminder": "提醒文本",
    "pr.reminderHint": "作为临时上下文注入，不写入会话记录；留空则关闭提醒。",
    "pr.gateMessage": "硬闸失败文本",
    "pr.gateMessageHint": "工具调用被拒绝时返回给模型的原因；留空则关闭硬闸。",
    "pr.reset": "恢复默认",
    "pr.loading": "正在加载…",
    "pr.loadFailed": "读取设置失败",
    "pr.saveFailed": "保存设置失败"
  },
  en: {
    "pr.title": "Progress rules",
    "pr.everySteps": "Reminder interval",
    "pr.everyStepsHint": "Consecutive tool-only steps before a reminder or the hard gate fires.",
    "pr.stepsUnit": "steps",
    "pr.nudge": "Inject reminder",
    "pr.nudgeHint": "Add a one-off reminder at the threshold, asking the model to narrate before continuing.",
    "pr.gate": "Hard gate",
    "pr.gateHint": "After an ignored reminder, the next tool call fails until the model narrates. Subagents and ask_user are exempt.",
    "pr.promptNote": "This section overrides the default 'stay quiet' style guidance: long tasks now report progress step by step.",
    "pr.text": "Prompt section",
    "pr.textHint": "Re-rendered on every request so conversation compaction cannot summarize it away; leave empty to omit.",
    "pr.reminder": "Reminder text",
    "pr.reminderHint": "Injected as transient context, never persisted; leave empty to disable.",
    "pr.gateMessage": "Gate failure text",
    "pr.gateMessageHint": "Reason returned to the model when a call is denied; leave empty to disable the gate.",
    "pr.reset": "Reset to default",
    "pr.loading": "Loading…",
    "pr.loadFailed": "Could not load settings",
    "pr.saveFailed": "Could not save settings"
  }
};

function translate(lang, key, vars) {
  const table = lang === "zh" ? I18N.zh : I18N.en;
  let text = table[key];
  if (text === undefined) text = I18N.en[key];
  if (text === undefined) text = I18N.zh[key];
  if (text === undefined) return key;
  if (vars) {
    for (const name of Object.keys(vars)) {
      text = text.split("{" + name + "}").join(String(vars[name]));
    }
  }
  return text;
}
