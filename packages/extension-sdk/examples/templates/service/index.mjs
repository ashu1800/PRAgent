import { PluginError, runService } from "@pragent/extension-sdk";

// 常驻服务：进程保持运行，可反向调用宿主并复用于多条请求。
await runService({
  commands: {
    async info({ host, sessionId }) {
      if (!sessionId) throw new PluginError("请在会话中运行此命令", -32000);
      const info = await host.session.info(sessionId);
      const data = {
        sessionId: info.sessionId,
        name: info.name,
        model: info.activeModelId,
        running: info.isRunning
      };
      return { message: `当前会话：${info.name ?? info.sessionId}（模型 ${info.activeModelId}）`, data };
    }
  }
});
