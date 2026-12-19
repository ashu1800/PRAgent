import { PluginError, runService, type ServiceToolResult } from "@pragent/extension-sdk";

type TextStats = { chars: number; words: number; lines: number };

// 模型工具：由 Agent 在对话中按参数调用，返回文本内容与结构化细节。
await runService({
  tools: {
    async text_stats({ arguments: args }): Promise<ServiceToolResult> {
      const text = args.text;
      if (typeof text !== "string") throw new PluginError("参数 text 必须是字符串", -32602);
      const words = text.trim() ? text.trim().split(/\s+/) : [];
      const details: TextStats = { chars: [...text].length, words: words.length, lines: text.split(/\r?\n/).length };
      return {
        content: [{ type: "text", text: `共 ${details.chars} 个字符、${details.words} 个词、${details.lines} 行。` }],
        details
      };
    }
  }
});
