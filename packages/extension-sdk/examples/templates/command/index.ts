import { PluginError, runExtension } from "@pragent/extension-sdk";

type TextStats = { chars: number; words: number; lines: number };

function stats(text: string): TextStats {
  const words = text.trim() ? text.trim().split(/\s+/) : [];
  return { chars: [...text].length, words: words.length, lines: text.split(/\r?\n/).length };
}

// 一次性命令：宿主每次调用都会启动新进程，处理一条请求后退出。
await runExtension({
  commands: {
    async count({ args }) {
      if (!args.trim()) throw new PluginError("请在命令后输入要统计的文本", -32602);
      const data = stats(args);
      return { message: `共 ${data.chars} 个字符、${data.words} 个词、${data.lines} 行。`, data };
    }
  }
});
