import { PluginError, runService, type ServiceHostApi } from "@pragent/extension-sdk";

type SessionStats = { total: number; running: number };

async function stats(host: ServiceHostApi, onlyRunning: boolean): Promise<SessionStats> {
  const { sessions } = await host.sessions.loaded();
  const running = sessions.filter((session) => session.isRunning).length;
  return { total: onlyRunning ? running : sessions.length, running };
}

await runService({
  commands: {
    async stats({ host, config }) {
      const onlyRunning = config.onlyRunning === true;
      const data = await stats(host, onlyRunning);
      const message = onlyRunning
        ? `正在运行的会话：${data.running} 个。`
        : `已加载 ${data.total} 个会话，其中 ${data.running} 个正在运行。`;
      return { message, data };
    }
  },
  ui: {
    async call({ method, host }) {
      if (method !== "stats") throw new PluginError("未知面板操作", -32602);
      const config = await host.config.get();
      const onlyRunning = config.onlyRunning === true;
      return { ...await stats(host, onlyRunning), onlyRunning };
    }
  }
});
