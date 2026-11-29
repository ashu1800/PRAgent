import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  AgentStreamEvent,
  CliStartupOptions,
  ConfigBundle,
  DisplayEntry,
  DoctorReport,
  FilePreviewPayload,
  FileTreeNode,
  GitWorkspaceDiff,
  GoalState,
  ImageAttachment,
  InstructionsOverview,
  McpServerConfig,
  McpState,
  ModelDefinition,
  ModelsConfig,
  ApiProtocol,
  PiSettings,
  ProviderTestReport,
  QueuedInput,
  ResourcesBundle,
  SessionLoadedState,
  SessionSummary,
  SessionTreeNode,
  ShellOption,
  SkillInfo,
  SkillsOverview,
  SkillDocument,
  SaveSkillParams,
  ExternalAgentSkillsGroup,
  ImportSkillsParams,
  ImportSkillsResult,
  SubagentTreeSnapshot,
  TeamView,
  TerminalEvent,
  ThinkingLevel,
  TimelineActionResult,
  TimelineAnnotationTarget,
  TimelineControlAction,
  TimelineControlDelivery,
  TimelinePriority,
  TimelineView,
  UiPreferences,
  UpdateCheckResult,
  UpdateDownloadEvent,
  UsageStatsReport,
} from "@/types/ipc";

/**
 * `invoke` with a streaming callback: wraps the Tauri `Channel` boilerplate shared by every
 * event-emitting command (agent stream, terminal PTY, update download).
 */
function invokeWithChannel<T, R>(
  cmd: string,
  args: Record<string, unknown>,
  channelKey: string,
  onMessage: (ev: T) => void
): Promise<R> {
  const channel = new Channel<T>();
  channel.onmessage = onMessage;
  return invoke<R>(cmd, { ...args, [channelKey]: channel });
}

export const api = {
  // Agent
  agentPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[],
    mode: "normal" | "steer" | "followUp",
    onEvent: (ev: AgentStreamEvent) => void
  ): Promise<{ runId: string; queued: boolean }> {
    return invokeWithChannel<AgentStreamEvent, { runId: string; queued: boolean }>(
      "agent_prompt",
      { sessionId, text, images, mode },
      "onEvent",
      onEvent
    );
  },

  agentAbort(sessionId: string): Promise<void> {
    return invoke("agent_abort", { sessionId });
  },

  agentRemoveQueued(
    sessionId: string,
    queueType: "steer" | "followUp",
    itemId: string
  ): Promise<QueuedInput | null> {
    return invoke("agent_remove_queued", { sessionId, queueType, itemId });
  },

  agentSetModel(sessionId: string, provider: string, modelId: string): Promise<ThinkingLevel> {
    return invoke("agent_set_model", { sessionId, provider, modelId });
  },

  agentSetThinking(sessionId: string, level: ThinkingLevel): Promise<void> {
    return invoke("agent_set_thinking", { sessionId, level });
  },

  agentSetPlanMode(sessionId: string, enabled: boolean): Promise<boolean> {
    return invoke("agent_set_plan_mode", { sessionId, enabled });
  },

  agentResolvePlanReview(
    sessionId: string,
    reviewId: string,
    approved: boolean,
    feedback?: string
  ): Promise<void> {
    return invoke("agent_resolve_plan_review", {
      sessionId,
      reviewId,
      approved,
      feedback,
    });
  },

  agentResolveToolApproval(
    sessionId: string,
    approvalId: string,
    approved: boolean,
    allowForSession = false,
    feedback?: string
  ): Promise<void> {
    return invoke("agent_resolve_tool_approval", {
      sessionId,
      approvalId,
      approved,
      allowForSession,
      feedback,
    });
  },

  agentGoalCommand(
    sessionId: string,
    action: "set" | "edit" | "pause" | "resume" | "complete" | "clear",
    objective?: string,
    maxGoalRounds?: number
  ): Promise<GoalState | null> {
    return invoke("agent_goal_command", {
      sessionId,
      action,
      objective,
      maxGoalRounds,
    });
  },

  agentRunInlineBash(
    sessionId: string,
    command: string,
    excludeFromContext: boolean,
    onEvent: (ev: AgentStreamEvent) => void
  ): Promise<DisplayEntry> {
    return invokeWithChannel<AgentStreamEvent, DisplayEntry>(
      "agent_run_inline_bash",
      { sessionId, command, excludeFromContext },
      "onEvent",
      onEvent
    );
  },

  // Sessions
  sessionList(cwd?: string, limit = 100): Promise<SessionSummary[]> {
    return invoke("session_list", { cwd, limit });
  },

  sessionCreate(
    cwd: string,
    provider?: string,
    modelId?: string,
    planMode?: boolean,
    goalObjective?: string,
    maxGoalRounds?: number,
    thinkingLevel?: ThinkingLevel
  ): Promise<SessionLoadedState> {
    return invoke("session_create", {
      cwd,
      provider,
      modelId,
      planMode,
      goalObjective,
      maxGoalRounds,
      thinkingLevel,
    });
  },

  sessionLoad(sessionPath: string): Promise<SessionLoadedState> {
    return invoke("session_load", { sessionPath });
  },

  sessionGetTree(sessionId: string): Promise<SessionTreeNode[]> {
    return invoke("session_get_tree", { sessionId });
  },

  sessionSwitchBranch(
    sessionId: string,
    targetEntryId: string,
    summarizeAbandoned = false
  ): Promise<SessionLoadedState> {
    return invoke("session_switch_branch", {
      sessionId,
      targetEntryId,
      summarizeAbandoned,
    });
  },

  sessionFork(sessionId: string, entryId: string): Promise<SessionLoadedState> {
    return invoke("session_fork", { sessionId, entryId });
  },

  sessionSetLabel(sessionId: string, targetId: string, label: string | null): Promise<void> {
    return invoke("session_set_label", { sessionId, targetId, label });
  },

  sessionRename(sessionId: string, name: string): Promise<void> {
    return invoke("session_rename", { sessionId, name });
  },

  sessionRenameByPath(sessionPath: string, name: string): Promise<void> {
    return invoke("session_rename_by_path", { sessionPath, name });
  },

  sessionCompact(
    sessionId: string,
    customInstructions: string | undefined,
    onEvent: (ev: AgentStreamEvent) => void
  ): Promise<void> {
    return invokeWithChannel<AgentStreamEvent, void>(
      "session_compact",
      { sessionId, customInstructions },
      "onEvent",
      onEvent
    );
  },

  sessionDelete(sessionPath: string): Promise<void> {
    return invoke("session_delete", { sessionPath });
  },

  sessionExportHtml(sessionId: string, outPath: string): Promise<string> {
    return invoke("session_export_html", { sessionId, outPath });
  },

  // Subagents
  subagentListTree(sessionId: string): Promise<SubagentTreeSnapshot> {
    return invoke("subagent_list_tree", { sessionId });
  },

  subagentGetTranscript(
    sessionId: string,
    rootSessionId?: string
  ): Promise<SessionLoadedState> {
    return invoke("subagent_get_transcript", { sessionId, rootSessionId });
  },

  subagentInterrupt(rootSessionId: string, targetId: string): Promise<boolean> {
    return invoke("subagent_interrupt", { rootSessionId, targetId });
  },

  subagentSendMessage(
    rootSessionId: string,
    targetId: string,
    message: string
  ): Promise<string> {
    return invoke("subagent_send_message", { rootSessionId, targetId, message });
  },

  teamSetEnabled(sessionId: string, enabled: boolean): Promise<TeamView> {
    return invoke("team_set_enabled", { sessionId, enabled });
  },

  // Config & Resources
  configGetState(cwd?: string): Promise<ConfigBundle> {
    return invoke("config_get_state", { cwd });
  },

  configGetStartupOptions(): Promise<CliStartupOptions | null> {
    return invoke("config_get_startup_options");
  },

  configSaveSettings(
    settings: PiSettings,
    scope: "global" | "project",
    cwd?: string
  ): Promise<void> {
    return invoke("config_save_settings", { settings, scope, cwd });
  },

  configSaveModels(models: ModelsConfig): Promise<void> {
    return invoke("config_save_models", { models });
  },

  configSaveAuthKey(provider: string, apiKey: string | null): Promise<void> {
    return invoke("config_save_auth_key", { provider, apiKey });
  },

  authOauthLogin(params: {
    providerId: string;
    authUrl: string;
    tokenUrl: string;
    clientId: string;
    clientSecret?: string;
    scopes?: string;
  }): Promise<{ provider: string; expiresAt?: number; hasRefreshToken: boolean }> {
    return invoke("auth_oauth_login", { params });
  },

  authLogout(provider: string): Promise<void> {
    return invoke("auth_logout", { provider });
  },

  configSaveUiPrefs(prefs: UiPreferences): Promise<void> {
    return invoke("config_save_ui_prefs", { prefs });
  },

  configFetchModels(
    baseUrl: string,
    api: ApiProtocol,
    apiKey?: string,
    providerId?: string
  ): Promise<ModelDefinition[]> {
    return invoke("config_fetch_models", { baseUrl, api, apiKey, providerId });
  },

  configTestProvider(
    providerId: string,
    baseUrl?: string,
    api?: ApiProtocol,
    apiKey?: string
  ): Promise<ProviderTestReport> {
    return invoke("config_test_provider", { providerId, baseUrl, api, apiKey });
  },

  systemDoctor(cwd?: string): Promise<DoctorReport> {
    return invoke("system_doctor", { cwd });
  },

  systemListShells(): Promise<ShellOption[]> {
    return invoke("system_list_shells");
  },

  systemPickShell(): Promise<string | null> {
    return invoke("system_pick_shell");
  },

  systemGetUsageStats(): Promise<UsageStatsReport> {
    return invoke("system_get_usage_stats");
  },

  resourcesList(cwd: string): Promise<ResourcesBundle> {
    return invoke("resources_list", { cwd });
  },

  // Custom Instructions (AGENTS.md / AGENTS.override.md)
  instructionsGetOverview(cwd?: string): Promise<InstructionsOverview> {
    return invoke("instructions_get_overview", { cwd });
  },

  instructionsSaveGlobalFile(
    target: "pragent" | "codex",
    kind: "base" | "override",
    content: string
  ): Promise<string> {
    return invoke("instructions_save_global_file", { target, kind, content });
  },

  instructionsDeleteGlobalFile(
    target: "pragent" | "codex",
    kind: "base" | "override"
  ): Promise<void> {
    return invoke("instructions_delete_global_file", { target, kind });
  },

  // Skills Management
  skillsListAll(cwd?: string): Promise<SkillsOverview> {
    return invoke("skills_list_all", { cwd });
  },

  skillsSetEnabled(name: string, enabled: boolean, cwd?: string): Promise<SkillsOverview> {
    return invoke("skills_set_enabled", { name, enabled, cwd });
  },

  skillsReadContent(location: string, cwd?: string): Promise<SkillDocument> {
    return invoke("skills_read_content", { location, cwd });
  },

  skillsSave(params: SaveSkillParams): Promise<SkillInfo> {
    return invoke("skills_save", { params });
  },

  skillsDelete(location: string, cwd?: string): Promise<void> {
    return invoke("skills_delete", { location, cwd });
  },

  skillsScanExternalAgents(cwd?: string): Promise<ExternalAgentSkillsGroup[]> {
    return invoke("skills_scan_external_agents", { cwd });
  },

  skillsImport(params: ImportSkillsParams): Promise<ImportSkillsResult> {
    return invoke("skills_import", { params });
  },

  skillsPickSource(mode: "folder" | "file"): Promise<string | null> {
    return invoke("skills_pick_source", { mode });
  },

  // MCP
  mcpGetState(): Promise<McpState> {
    return invoke("mcp_get_state");
  },

  mcpSaveServer(id: string, server: McpServerConfig): Promise<McpState> {
    return invoke("mcp_save_server", { id, server });
  },

  mcpDeleteServer(id: string): Promise<McpState> {
    return invoke("mcp_delete_server", { id });
  },

  mcpRestartAll(): Promise<McpState> {
    return invoke("mcp_restart_all");
  },

  mcpRestartServer(id: string): Promise<McpState> {
    return invoke("mcp_restart_server", { id });
  },

  // Workspace
  workspacePickDirectory(): Promise<string | null> {
    return invoke("workspace_pick_directory");
  },

  workspaceListTree(cwd: string, relPath?: string, maxDepth = 2): Promise<FileTreeNode[]> {
    return invoke("workspace_list_tree", { cwd, relPath, maxDepth });
  },

  workspaceSearchFiles(cwd: string, query: string, limit = 50): Promise<string[]> {
    return invoke("workspace_search_files", { cwd, query, limit });
  },

  workspaceOpenDir(path: string): Promise<void> {
    return invoke("workspace_open_dir", { path });
  },

  workspaceReadFilePreview(cwd: string, path: string): Promise<FilePreviewPayload> {
    return invoke("workspace_read_file_preview", { cwd, path });
  },

  workspaceGitStatusAndDiff(cwd: string): Promise<GitWorkspaceDiff> {
    return invoke("workspace_git_status_and_diff", { cwd });
  },

  // Terminal
  terminalSpawn(
    cwd: string,
    cols: number,
    rows: number,
    onData: (ev: TerminalEvent) => void
  ): Promise<{ terminalId: string; shellName: string }> {
    return invokeWithChannel<TerminalEvent, { terminalId: string; shellName: string }>(
      "terminal_spawn",
      { cwd, cols, rows },
      "onData",
      onData
    );
  },

  terminalWrite(terminalId: string, data: string): Promise<void> {
    return invoke("terminal_write", { terminalId, data });
  },

  terminalResize(terminalId: string, cols: number, rows: number): Promise<void> {
    return invoke("terminal_resize", { terminalId, cols, rows });
  },

  terminalKill(terminalId: string): Promise<void> {
    return invoke("terminal_kill", { terminalId });
  },

  // Timeline
  timelineGetView(sessionId: string): Promise<TimelineView> {
    return invoke("timeline_get_view", { sessionId });
  },

  timelineAnnotate(
    sessionId: string,
    id: string,
    target: TimelineAnnotationTarget,
    text: string
  ): Promise<TimelineActionResult> {
    return invoke("timeline_annotate", { sessionId, id, target, text });
  },

  timelineControlTask(
    sessionId: string,
    action: TimelineControlAction,
    treeId: string,
    taskId?: string
  ): Promise<TimelineActionResult> {
    return invoke("timeline_control_task", { sessionId, action, treeId, taskId });
  },

  timelineMarkDelivery(
    sessionId: string,
    id: string,
    delivery: TimelineControlDelivery
  ): Promise<TimelineView> {
    return invoke("timeline_mark_delivery", { sessionId, id, delivery });
  },

  timelineSetPriority(
    sessionId: string,
    treeId: string,
    taskId: string,
    priority: TimelinePriority | null
  ): Promise<TimelineView> {
    return invoke("timeline_set_priority", { sessionId, treeId, taskId, priority });
  },

  timelineImportTree(
    sessionId: string,
    callId: string,
    content: string,
    copy: boolean,
    shouldContinue: boolean
  ): Promise<TimelineActionResult> {
    return invoke("timeline_import_tree", {
      sessionId,
      callId,
      content,
      copy,
      shouldContinue,
    });
  },

  timelineImportFromPath(
    sessionId: string,
    path: string,
    copy: boolean,
    shouldContinue: boolean
  ): Promise<TimelineActionResult> {
    return invoke("timeline_import_from_path", {
      sessionId,
      path,
      copy,
      shouldContinue,
    });
  },

  timelineRemoveTree(sessionId: string, treeId: string): Promise<TimelineActionResult> {
    return invoke("timeline_remove_tree", { sessionId, treeId });
  },

  // Updater
  appCheckUpdate(): Promise<UpdateCheckResult> {
    return invoke("app_check_update");
  },

  appDownloadAndInstallUpdate(
    onEvent: (ev: UpdateDownloadEvent) => void
  ): Promise<void> {
    // Rust side names this parameter `channel` (not `onEvent`), keep it in sync.
    return invokeWithChannel<UpdateDownloadEvent, void>(
      "app_download_and_install_update",
      {},
      "channel",
      onEvent
    );
  },

  appRelaunch(): Promise<void> {
    return invoke("app_relaunch");
  },
};
