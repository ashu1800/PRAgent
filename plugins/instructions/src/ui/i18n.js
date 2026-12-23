"use strict";

const I18N = {
  zh: {
    "ci.guideTitle": "三步开始使用自定义指令",
    "ci.guideStep1": "① 写一份全局默认指令，所有项目都会生效",
    "ci.guideStep2": "② 需要项目专属规则时，在项目根目录放一份 AGENTS.md",
    "ci.guideStep3": "③ 保存后，下一次发送消息时智能体会自动遵守",
    "ci.guidePrecedence":
      "合并顺序：Codex 全局 → PRAgent 全局 → 项目根目录 → 当前目录；同一目录里 AGENTS.override.md 优先于 AGENTS.md，越靠后优先级越高。",
    "ci.refresh": "刷新",
    "ci.loading": "正在读取指令…",
    "ci.loadFailed": "读取指令失败",
    "ci.workspaceTitle": "当前生效的指令",
    "ci.workspaceNone": "未选择工作区，当前只检查全局指令。",
    "ci.workspaceSummary": "{count} 个文件生效中，共 {bytes}",
    "ci.disabledLimit": "指令总字节上限为 0，已暂停加载指令文件。可在下方「高级设置」中调整。",
    "ci.chainTitle": "生效顺序（从上到下依次拼接，越靠后优先级越高）",
    "ci.chainEmpty": "当前没有找到非空的 AGENTS.md / AGENTS.override.md / 回退文件。",
    "ci.emptyStartHint": "可以从下面的模板开始，或在项目根目录新建 AGENTS.md。",
    "ci.mergedShow": "查看合并后的提示词",
    "ci.mergedHide": "收起合并预览",
    "ci.chainTruncated": "指令总大小已达到 {maxBytes} 上限，后续内容已截断（另有 {skipped} 个文件未载入）。",
    "ci.scopeCodex": "Codex 全局",
    "ci.scopeGlobal": "PRAgent 全局",
    "ci.scopeProject": "项目",
    "ci.active": "当前生效",
    "ci.badgeOverride": "覆盖优先",
    "ci.badgeFallback": "回退文件",
    "ci.badgeTruncated": "已截断",
    "ci.editorTitle": "全局默认指令",
    "ci.editorDesc": "对所有项目生效，保存后下一次对话立即生效。",
    "ci.targetPragent": "PRAgent 全局 (~/.pragent)",
    "ci.targetCodex": "Codex 全局 (~/.codex)",
    "ci.kindBase": "AGENTS.md（常规）",
    "ci.kindOverride": "AGENTS.override.md（覆盖优先）",
    "ci.codexDisabledHint": "已关闭「读取 Codex 全局指令」；这里仍可编辑文件，但运行时不会生效。",
    "ci.templatesLabel": "从模板开始：",
    "ci.templateInserted": "已插入模板，记得点击「保存文件」。",
    "ci.placeholder": "在这里输入 Markdown 格式的指令，例如：\n- 修改代码前先阅读相关文件\n- 完成后运行测试并报告结果",
    "ci.unsaved": "有未保存修改",
    "ci.saved": "已保存到磁盘",
    "ci.notCreated": "尚未创建，保存后会生成文件",
    "ci.save": "保存文件",
    "ci.saving": "正在保存…",
    "ci.delete": "删除文件",
    "ci.confirmDelete": "确认删除？",
    "ci.cancel": "取消",
    "ci.savedNotice": "已保存 {file}",
    "ci.deletedNotice": "已删除 {file}",
    "ci.saveFailed": "保存失败",
    "ci.deleteFailed": "删除失败",
    "ci.settingsSaveFailed": "保存设置失败",
    "ci.switchPrompt": "当前文件有未保存修改，切换后会丢失这些修改。",
    "ci.discardSwitch": "放弃修改并切换",
    "ci.keepEditing": "继续编辑",
    "ci.advancedTitle": "高级设置",
    "ci.advancedHint": "一般保持默认即可。",
    "ci.codexToggle": "读取 Codex 全局指令",
    "ci.codexHint": "同时读取 ~/.codex/AGENTS.md，方便和 Codex 共享同一份规则。",
    "ci.maxBytesTitle": "指令总字节上限",
    "ci.maxBytesHint": "所有指令文件合计最多注入多少内容；超出会截断。设为 0 可暂停加载。",
    "ci.maxBytesPause": "暂停加载",
    "ci.fallbackTitle": "回退文件名",
    "ci.fallbackHint": "目录里没有 AGENTS.md 时，按顺序尝试这些文件，用逗号分隔，例如 CLAUDE.md。",
    "ci.resetDefaults": "恢复默认设置",
    "ci.footerTip": "提示：指令文件会拼接后作为系统提示发送给模型，请不要写入密钥、令牌等敏感信息。",
    "ci.adjusted": "设置已保存",
    "ci.templateWorkingTitle": "全局工作约定",
    "ci.templateWorkingDesc": "先读代码、最小改动、改完跑测试",
    "ci.templateReviewTitle": "审查与安全规范",
    "ci.templateReviewDesc": "检查边界条件，不提交密钥与私有路径",
    "ci.templateOverrideTitle": "临时覆盖指令",
    "ci.templateOverrideDesc": "高优先级临时要求，适合当前阶段",
    "ci.templateChineseTitle": "始终使用中文回复",
    "ci.templateChineseDesc": "固定回复语言，代码和命令保持原样"
  },
  en: {
    "ci.guideTitle": "Get started in three steps",
    "ci.guideStep1": "① Write global default instructions for every project",
    "ci.guideStep2": "② Add AGENTS.md to a project root for project-specific rules",
    "ci.guideStep3": "③ Save and the agent follows them on the next message",
    "ci.guidePrecedence":
      "Merge order: Codex global → PRAgent global → project root → working directory. Within a directory, AGENTS.override.md wins over AGENTS.md, and later files take precedence.",
    "ci.refresh": "Refresh",
    "ci.loading": "Loading instructions…",
    "ci.loadFailed": "Failed to load instructions",
    "ci.workspaceTitle": "Active instructions",
    "ci.workspaceNone": "No workspace selected — checking global instructions only.",
    "ci.workspaceSummary": "{count} file(s) active, {bytes} total",
    "ci.disabledLimit": "The instruction byte limit is 0, so loading is paused. Change it under Advanced settings below.",
    "ci.chainTitle": "Effective order (merged top to bottom, later files take precedence)",
    "ci.chainEmpty": "No non-empty AGENTS.md, AGENTS.override.md, or fallback files found.",
    "ci.emptyStartHint": "Start from a template below, or add AGENTS.md at your project root.",
    "ci.mergedShow": "Show merged prompt",
    "ci.mergedHide": "Hide merged preview",
    "ci.chainTruncated": "Instructions reached the {maxBytes} cap; remaining content was truncated ({skipped} file(s) omitted).",
    "ci.scopeCodex": "Codex global",
    "ci.scopeGlobal": "PRAgent global",
    "ci.scopeProject": "Project",
    "ci.active": "Active now",
    "ci.badgeOverride": "Override",
    "ci.badgeFallback": "Fallback",
    "ci.badgeTruncated": "Truncated",
    "ci.editorTitle": "Global default instructions",
    "ci.editorDesc": "Applies to every project and takes effect on the next conversation turn after saving.",
    "ci.targetPragent": "PRAgent global (~/.pragent)",
    "ci.targetCodex": "Codex global (~/.codex)",
    "ci.kindBase": "AGENTS.md (base)",
    "ci.kindOverride": "AGENTS.override.md (override)",
    "ci.codexDisabledHint": "Codex global reading is disabled below; this file can still be edited but is not used at runtime.",
    "ci.templatesLabel": "Start from a template:",
    "ci.templateInserted": "Template inserted — remember to save the file.",
    "ci.placeholder": "Write Markdown instructions here, for example:\n- Read related files before editing\n- Run tests when done and report results",
    "ci.unsaved": "Unsaved changes",
    "ci.saved": "Saved on disk",
    "ci.notCreated": "Not created yet — saving will create the file",
    "ci.save": "Save file",
    "ci.saving": "Saving…",
    "ci.delete": "Delete file",
    "ci.confirmDelete": "Confirm delete?",
    "ci.cancel": "Cancel",
    "ci.savedNotice": "Saved {file}",
    "ci.deletedNotice": "Deleted {file}",
    "ci.saveFailed": "Save failed",
    "ci.deleteFailed": "Delete failed",
    "ci.settingsSaveFailed": "Failed to save settings",
    "ci.switchPrompt": "The current file has unsaved changes that will be lost if you switch.",
    "ci.discardSwitch": "Discard and switch",
    "ci.keepEditing": "Keep editing",
    "ci.advancedTitle": "Advanced settings",
    "ci.advancedHint": "Defaults work for most people.",
    "ci.codexToggle": "Read Codex global instructions",
    "ci.codexHint": "Also read ~/.codex/AGENTS.md to share rules with Codex.",
    "ci.maxBytesTitle": "Total byte limit",
    "ci.maxBytesHint": "Maximum bytes injected from all instruction files; overflow is truncated. Set to 0 to pause loading.",
    "ci.maxBytesPause": "Paused",
    "ci.fallbackTitle": "Fallback filenames",
    "ci.fallbackHint": "Checked in order when AGENTS.md is missing, comma-separated, for example CLAUDE.md.",
    "ci.resetDefaults": "Reset to defaults",
    "ci.footerTip": "Tip: instructions are merged into the system prompt. Never put secrets or tokens in these files.",
    "ci.adjusted": "Settings saved",
    "ci.templateWorkingTitle": "Working agreements",
    "ci.templateWorkingDesc": "Read first, keep edits small, run tests",
    "ci.templateReviewTitle": "Review & safety",
    "ci.templateReviewDesc": "Check edge cases and never commit secrets",
    "ci.templateOverrideTitle": "Temporary override",
    "ci.templateOverrideDesc": "Higher-priority focus rules for this phase",
    "ci.templateChineseTitle": "Always reply in Chinese",
    "ci.templateChineseDesc": "Fix reply language while keeping code intact"
  }
};

const TEMPLATES = {
  zh: [
    {
      id: "working",
      titleKey: "ci.templateWorkingTitle",
      descKey: "ci.templateWorkingDesc",
      body:
        "# 全局工作约定\n\n" +
        "- 修改代码前先阅读相关文件和调用方。\n" +
        "- 保持改动最小，并遵循项目现有代码风格。\n" +
        "- 完成后运行相关测试，并报告实际结果。\n"
    },
    {
      id: "review",
      titleKey: "ci.templateReviewTitle",
      descKey: "ci.templateReviewDesc",
      body:
        "# 代码审查与安全规范\n\n" +
        "- 检查边界条件、错误处理与并发问题。\n" +
        "- 不提交密钥、令牌或本机私有路径。\n" +
        "- 指出风险时给出具体文件路径与修改建议。\n"
    },
    {
      id: "override",
      titleKey: "ci.templateOverrideTitle",
      descKey: "ci.templateOverrideDesc",
      body:
        "# 临时覆盖指令（优先级高于普通指令）\n\n" +
        "- 当前阶段只完成核心修复，不做无关重构。\n" +
        "- 输出保持简洁，直接给出结论与验证方式。\n"
    },
    {
      id: "chinese",
      titleKey: "ci.templateChineseTitle",
      descKey: "ci.templateChineseDesc",
      body:
        "# 回复语言\n\n" +
        "- 始终使用简体中文回复。\n" +
        "- 代码标识符、命令和文件路径保持原样。\n"
    }
  ],
  en: [
    {
      id: "working",
      titleKey: "ci.templateWorkingTitle",
      descKey: "ci.templateWorkingDesc",
      body:
        "# Working agreements\n\n" +
        "- Read related files and callers before editing code.\n" +
        "- Keep changes focused and follow existing project conventions.\n" +
        "- Run relevant tests afterwards and report actual results.\n"
    },
    {
      id: "review",
      titleKey: "ci.templateReviewTitle",
      descKey: "ci.templateReviewDesc",
      body:
        "# Review & safety rules\n\n" +
        "- Check edge cases, error handling, and concurrency issues.\n" +
        "- Never commit secrets, tokens, or machine-specific paths.\n" +
        "- Point out risks with exact file paths and suggested fixes.\n"
    },
    {
      id: "override",
      titleKey: "ci.templateOverrideTitle",
      descKey: "ci.templateOverrideDesc",
      body:
        "# Temporary override (takes precedence)\n\n" +
        "- Focus on the core fix for this phase without unrelated refactoring.\n" +
        "- Keep replies concise with clear conclusions and verification.\n"
    },
    {
      id: "chinese",
      titleKey: "ci.templateChineseTitle",
      descKey: "ci.templateChineseDesc",
      body:
        "# Reply language\n\n" +
        "- Always reply in Simplified Chinese.\n" +
        "- Keep code identifiers, commands, and file paths unchanged.\n"
    }
  ]
};

function translate(lang, key, vars) {
  const table = I18N[lang] || I18N.zh;
  let text = table[key] ?? I18N.zh[key] ?? key;
  if (vars) {
    for (const [name, value] of Object.entries(vars)) {
      text = text.replaceAll(`{${name}}`, String(value));
    }
  }
  return text;
}
