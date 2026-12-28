import { Channel, invoke } from "@tauri-apps/api/core";
import type {
  AgentStreamEvent,
  ApiProtocol,
  BashJobReceipt,
  BashJobRecovered,
  BashJobSnapshot,
  BashJobSummary,
  CodingToolStatus,
  CliStartupOptions,
  ComputerUseProbeResult,
  ComputerUseProbeRoute,
  ConfigBundle,
  DisplayEntry,
  DiffHunk,
  DoctorReport,
  ExternalAgentSkillsGroup,
  FilePreviewPayload,
  FileRewindPreview,
  FileTreeNode,
  FingerprintProgress,
  FingerprintReference,
  GitCommitOutcome,
  GitWorkspaceDiff,
  GoalState,
  ImageAttachment,
  InstalledIde,
  ImportSkillsParams,
  ImportSkillsResult,
  JobWakeAck,
  McpNotification,
  McpPromptGet,
  McpPromptPage,
  McpResourcePage,
  McpResourceRead,
  McpServerConfig,
  McpState,
  McpToolExposure,
  ModelDefinition,
  ModelFingerprint,
  ModelsConfig,
  NavigationRequest,
  NavigationResult,
  PiSettings,
  PermissionMode,
  ProjectMcpStatus,
  PullRequestLookup,
  QueuedInput,
  RemoteGitStatus,
  RemoteWorkspaceConnection,
  ResourcesBundle,
  RunReport,
  SaveSkillParams,
  SearchEngineHealth,
  SessionLoadedState,
  SessionImportResult,
  SessionImportScan,
  SessionImportSource,
  SessionImportTarget,
  SessionSearchFilters,
  SessionSearchResult,
  SessionSummary,
  SessionTreeNode,
  ShellOption,
  SkillDocument,
  SkillInfo,
  SkillsOverview,
  SshWorkspaceTarget,
  SubagentTreeSnapshot,
  TaskArtifactEdit,
  TaskArtifactLink,
  TaskArtifacts,
  TaskEvidence,
  TaskEvidenceTarget,
  TeamView,
  TerminalEvent,
  ThinkingLevel,
  TimelineActionResult,
  TimelineAnnotationTarget,
  TimelineControlAction,
  TimelineControlDelivery,
  TimelinePriority,
  TimelineView,
  TrayRunStatus,
  TrayUiState,
  UiPreferences,
  UpdateCheckResult,
  UpdateDownloadEvent,
  UpdateDownloadResult,
  UpdateInstallResult,
  UsageStatsReport,
  UserQuestionReply,
  WebSearchEngine,
  WebSearchTestReport,
  WorkspaceAgentEvent,
  WorkspaceAgentStatus,
  WslWorkspaceTarget,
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
  composerClipboardPaths(): Promise<string[]> {
    return invoke<string[]>("composer_clipboard_paths");
  },
  composerStagePaths(cwd: string, paths: string[]): Promise<string[]> {
    return invoke<string[]>("composer_stage_paths", { cwd, paths });
  },
  composerStageFiles(files: Array<{ name: string; data: string }>): Promise<string[]> {
    return invoke<string[]>("composer_stage_files", { files });
  },
  previewRemoteImage(url: string): Promise<ImageAttachment> {
    return invoke("preview_remote_image", { url });
  },
  copyImageToClipboard(payload: { data?: string; url?: string }): Promise<void> {
    return invoke<void>("copy_image_to_clipboard", payload);
  },
  // Agent
  agentPrompt(
    sessionId: string,
    text: string,
    images: ImageAttachment[],
    mode: "normal" | "steer" | "followUp",
    onEvent: (ev: AgentStreamEvent) => void,
    expandResources = false,
  ): Promise<{ runId: string; queued: boolean }> {
    return invokeWithChannel<AgentStreamEvent, { runId: string; queued: boolean }>(
      "agent_prompt",
      { sessionId, text, images, mode, expandResources },
      "onEvent",
      onEvent
    );
  },

  agentAbort(sessionId: string, queuedInput?: { runId: string; itemId: string }): Promise<void> {
    return invoke("agent_abort", { sessionId, queuedInput });
  },

  agentStopComputerObservation(sessionId: string, runId: string, taskId: string): Promise<boolean> {
    return invoke("agent_stop_computer_observation", { sessionId, runId, taskId });
  },
  computerUseOverlayUpdate(payload: Record<string, unknown>): Promise<void> {
    return invoke("computer_use_overlay_update", { payload });
  },
  computerUseOverlayHide(): Promise<void> {
    return invoke("computer_use_overlay_hide");
  },


  /**
   * Re-runs the run that failed right after `entryId`, reusing the persisted user
   * message instead of appending a duplicate prompt to the transcript.
   */
  agentRetry(
    sessionId: string,
    entryId: string,
    onEvent: (ev: AgentStreamEvent) => void
  ): Promise<{ runId: string; queued: boolean }> {
    return invokeWithChannel<AgentStreamEvent, { runId: string; queued: boolean }>(
      "agent_retry",
      { sessionId, entryId },
      "onEvent",
      onEvent
    );
  },

  agentSendRecovered(sessionId: string, itemId: string, onEvent: (event: AgentStreamEvent) => void): Promise<{ runId: string; queued: boolean }> {
    return invokeWithChannel("agent_send_recovered", { sessionId, itemId }, "onEvent", onEvent);
  },

  agentRemoveQueued(
    sessionId: string,
    queueType: "steer" | "followUp",
    itemId: string
  ): Promise<QueuedInput | null> {
    return invoke("agent_remove_queued", { sessionId, queueType, itemId });
  },

  agentUpdateQueued(
    sessionId: string,
    queueType: "steer" | "followUp",
    itemId: string,
    text: string
  ): Promise<QueuedInput | null> {
    return invoke("agent_update_queued", { sessionId, queueType, itemId, text });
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

  agentSetPermissionMode(sessionId: string, permissionMode: PermissionMode): Promise<PermissionMode> {
    return invoke("agent_set_permission_mode", { sessionId, permissionMode });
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
    feedback?: string,
    observationId?: string
  ): Promise<void> {
    return invoke("agent_resolve_tool_approval", {
      sessionId,
      approvalId,
      approved,
      allowForSession,
      feedback,
      observationId,
    });
  },

  agentResolveUserQuestion(
    sessionId: string,
    runId: string,
    requestId: string,
    reply: UserQuestionReply
  ): Promise<void> {
    return invoke("agent_resolve_user_question", { sessionId, runId, requestId, reply });
  },

  jobsList(sessionId: string): Promise<BashJobSummary[]> {
    return invoke("jobs_list", { sessionId });
  },

  jobsReceipts(sessionId: string): Promise<BashJobReceipt[]> {
    return invoke("jobs_receipts", { sessionId });
  },

  jobsRecovered(sessionId: string): Promise<BashJobRecovered[]> {
    return invoke("jobs_recovered", { sessionId });
  },

  agentRunReport(sessionId: string): Promise<RunReport | null> {
    return invoke("agent_run_report", { sessionId });
  },

  jobsSnapshot(sessionId: string, jobId: string): Promise<BashJobSnapshot> {
    return invoke("jobs_snapshot", { sessionId, jobId });
  },

  jobsStop(sessionId: string, jobId: string): Promise<BashJobSummary> {
    return invoke("jobs_stop", { sessionId, jobId });
  },

  /**
   * Hands a finished detached job's notice to the session's live run.
   * - `injected`: pushed into the running turn, the model will continue at its next boundary.
   * - `already-delivered`: another window/attempt already woke the run; do not wake it again.
   * - `no-run`: nobody is running, so the caller should start a fresh turn.
   * - `unavailable`: unknown/still-running/foreign job; fall back to the plain delivery path.
   */
  jobsWake(sessionId: string, jobId: string): Promise<JobWakeAck> {
    return invoke("jobs_wake", { sessionId, jobId });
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
  sessionList(cwd?: string, limit = 100, sessionIds?: string[]): Promise<SessionSummary[]> {
    return invoke("session_list", { cwd, limit, sessionIds });
  },

  sessionImportScan(source: SessionImportSource, limit?: number): Promise<SessionImportScan> {
    return invoke("session_import_scan", { source, limit });
  },

  sessionImportApply(
    source: SessionImportSource,
    ids: string[],
    target: SessionImportTarget,
    cwd?: string
  ): Promise<SessionImportResult> {
    return invoke("session_import_apply", { source, ids, target, cwd });
  },

  /** 导出 PRAgent 专属 .pragent 单会话文件；true 成功，false 用户取消。 */
  sessionExportPragent(sessionId: string): Promise<boolean> {
    return invoke("session_export_pragent", { sessionId });
  },

  /** 导入 .pragent 单会话文件为新副本；返回新会话 id，null 为用户取消。 */
  sessionImportPragent(): Promise<string | null> {
    return invoke("session_import_pragent");
  },

  sessionCreate(
    cwd: string,
    provider?: string,
    modelId?: string,
    planMode?: boolean,
    goalObjective?: string,
    maxGoalRounds?: number,
    thinkingLevel?: ThinkingLevel,
    worktreeRevision?: string,
  ): Promise<SessionLoadedState> {
    return invoke("session_create", {
      cwd,
      provider,
      modelId,
      planMode,
      goalObjective,
      maxGoalRounds,
      thinkingLevel,
      worktreeRevision,
    });
  },

  sessionSearch(query: string, filters: SessionSearchFilters): Promise<SessionSearchResult> {
    return invoke("session_search", { query, filters });
  },

  sessionPreviewFileRewind(sessionId: string, turnId: string): Promise<FileRewindPreview> {
    return invoke("session_preview_file_rewind", { sessionId, turnId });
  },

  sessionApplyFileRewind(sessionId: string, turnId: string, token: string): Promise<number> {
    return invoke("session_apply_file_rewind", { sessionId, turnId, token });
  },

  sessionLoad(sessionPath: string): Promise<SessionLoadedState> {
    return invoke("session_load", { sessionPath });
  },

  sessionGetToolImage(sessionId: string, entryId: string, contentIndex: number): Promise<string> {
    return invoke("session_get_tool_image", { sessionId, entryId, contentIndex });
  },

  /** 按需取回历史显示负载中被省略为末尾预览的工具结果全文。 */
  sessionGetToolText(sessionId: string, entryId: string, contentIndex: number): Promise<string> {
    return invoke("session_get_tool_text", { sessionId, entryId, contentIndex });
  },

  sessionGetTree(sessionId: string): Promise<SessionTreeNode[]> {
    return invoke("session_get_tree", { sessionId });
  },

  sessionSwitchBranch(
    sessionId: string,
    targetEntryId: string,
    summarizeAbandoned = false,
    requiredEntryId?: string,
  ): Promise<SessionLoadedState> {
    return invoke("session_switch_branch", {
      sessionId,
      targetEntryId,
      summarizeAbandoned,
      requiredEntryId,
    });
  },

  sessionFork(sessionId: string, entryId: string, beforeUserMessage?: boolean, worktreeRevision?: string): Promise<SessionLoadedState> {
    return invoke("session_fork", { sessionId, entryId, beforeUserMessage, worktreeRevision });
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

  sessionClear(sessionId: string): Promise<SessionLoadedState> {
    return invoke("session_clear", { sessionId });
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

  taskGetEvidence(sessionId: string, target: TaskEvidenceTarget): Promise<TaskEvidence | null> {
    return invoke("task_get_evidence", { sessionId, target });
  },

  taskListArtifacts(sessionId: string, target: TaskEvidenceTarget): Promise<TaskArtifacts> {
    return invoke("task_list_artifacts", { sessionId, target });
  },

  taskEditArtifact(sessionId: string, target: TaskEvidenceTarget, revision: string, edit: TaskArtifactEdit): Promise<TaskArtifacts> {
    return invoke("task_edit_artifact", { sessionId, target, revision, edit });
  },

  taskArtifactDestination(sessionId: string, target: TaskEvidenceTarget, revision: string, id: string): Promise<TaskArtifactLink> {
    return invoke("task_artifact_destination", { sessionId, target, revision, id });
  },

  // Config & Resources
  configGetState(cwd?: string): Promise<ConfigBundle> {
    return invoke("config_get_state", { cwd });
  },

  mcpProjectStatus(cwd: string): Promise<ProjectMcpStatus> {
    return invoke("mcp_project_status", { cwd });
  },

  mcpSetProjectApproval(cwd: string, expectedRevision: string | null, approved: boolean): Promise<ProjectMcpStatus> {
    return invoke("mcp_set_project_approval", { cwd, expectedRevision, approved });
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

  configSaveAuthKey(provider: string, apiKey: string | null, keyId?: string | null): Promise<void> {
    return invoke("config_save_auth_key", { provider, apiKey, keyId });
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
    providerId?: string,
    keyId?: string
  ): Promise<ModelDefinition[]> {
    return invoke("config_fetch_models", { baseUrl, api, apiKey, providerId, keyId });
  },

  fingerprintReference(action: "status" | "automatic" | "manual"): Promise<FingerprintReference> {
    return invoke("fingerprint_reference", { action });
  },

  testModelFingerprint(provider: string, modelId: string, expectedKeyId: string, expectedApi: ApiProtocol, onProgress: (progress: FingerprintProgress) => void) {
    return invokeWithChannel<FingerprintProgress, ModelFingerprint>(
      "test_model_fingerprint", { provider, modelId, expectedKeyId, expectedApi }, "onProgress", onProgress
    );
  },

  configProbeComputerUse(
    requestId: string, sessionId?: string, confirmed?: ComputerUseProbeRoute, recheck = false
  ): Promise<ComputerUseProbeResult> {
    return invoke("config_probe_computer_use", { requestId, sessionId, confirmed, recheck });
  },

  configCancelComputerUseProbe(requestId: string): Promise<void> {
    return invoke("config_cancel_computer_use_probe", { requestId });
  },

  configTestWebSearch(opts: {
    engine?: WebSearchEngine;
    searxngUrl?: string;
    apiKey?: string;
    fallbackEnabled?: boolean;
    timeoutSecs?: number;
    proxyUrl?: string;
    query?: string;
  }): Promise<WebSearchTestReport> {
    return invoke("config_test_web_search", opts);
  },

  webSearchHealth(): Promise<SearchEngineHealth[]> {
    return invoke("web_search_health");
  },

  resetWebSearchHealth(): Promise<void> {
    return invoke("reset_web_search_health");
  },

  /** Manually clears the smart-context cache; resolves to the number of cached results removed. Does not affect the current session's visible transcript. */
  smartContextClear(): Promise<number> {
    return invoke("smart_context_clear");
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

  mcpListResources(id: string, templates: boolean, cursor?: string): Promise<McpResourcePage> {
    return invoke("mcp_list_resources", { id, templates, cursor });
  },

  mcpReadResource(id: string, uri: string): Promise<McpResourceRead> {
    return invoke("mcp_read_resource", { id, uri });
  },

  mcpListPrompts(id: string, cursor?: string): Promise<McpPromptPage> {
    return invoke("mcp_list_prompts", { id, cursor });
  },

  mcpGetPrompt(id: string, name: string, args?: Record<string, string>): Promise<McpPromptGet> {
    return invoke("mcp_get_prompt", { id, name, arguments: args ?? null });
  },

  mcpSubscribeResource(id: string, uri: string): Promise<void> {
    return invoke("mcp_subscribe_resource", { id, uri });
  },

  mcpUnsubscribeResource(id: string, uri: string): Promise<void> {
    return invoke("mcp_unsubscribe_resource", { id, uri });
  },

  mcpSubscribedResources(id: string): Promise<string[]> {
    return invoke("mcp_subscribed_resources", { id });
  },

  mcpDrainNotifications(id?: string): Promise<McpNotification[]> {
    return invoke("mcp_drain_notifications", id ? { id } : {});
  },

  mcpReadAppPreview(id: string, toolName: string, uri: string): Promise<string> {
    return invoke("mcp_read_app_preview", { id, toolName, uri });
  },

  mcpOAuthLogin(id: string): Promise<McpState> {
    return invoke("mcp_oauth_login", { id });
  },

  mcpOAuthLogout(id: string): Promise<McpState> {
    return invoke("mcp_oauth_logout", { id });
  },

  mcpSetOAuthClientSecret(id: string, expectedRevision: string, secret: string | null): Promise<McpState> {
    return invoke("mcp_set_oauth_client_secret", { id, expectedRevision, secret });
  },

  mcpSaveServer(id: string, server: McpServerConfig): Promise<McpState> {
    return invoke("mcp_save_server", { id, server });
  },

  mcpSetToolExposure(id: string, toolName: string, exposure: McpToolExposure | null): Promise<McpState> {
    return invoke("mcp_set_tool_exposure", { id, toolName, exposure });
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
  remoteWorkspaceConnectWsl(target: WslWorkspaceTarget): Promise<RemoteWorkspaceConnection> {
    return invoke("remote_workspace_connect_wsl", { target });
  },

  remoteWorkspaceConnectSsh(target: SshWorkspaceTarget): Promise<RemoteWorkspaceConnection> {
    return invoke("remote_workspace_connect_ssh", { target });
  },

  async remoteWorkspaceTree(connectionId: string, path?: string): Promise<FileTreeNode[]> {
    const result = await invoke<{ files: FileTreeNode[] }>("remote_workspace_query", {
      connectionId, query: { kind: "tree", path },
    });
    return result.files;
  },

  remoteWorkspacePreview(connectionId: string, path: string): Promise<FilePreviewPayload> {
    return invoke("remote_workspace_query", { connectionId, query: { kind: "preview", path } });
  },

  remoteWorkspaceGitStatus(connectionId: string): Promise<RemoteGitStatus> {
    return invoke("remote_workspace_query", { connectionId, query: { kind: "gitStatus" } });
  },

  remoteWorkspaceDisconnect(connectionId: string): Promise<void> {
    return invoke("remote_workspace_disconnect", { connectionId });
  },

  remoteWorkspacePrompt(connectionId: string, message: string, onEvent: (event: WorkspaceAgentEvent) => void): Promise<WorkspaceAgentStatus> {
    return invokeWithChannel("remote_workspace_prompt", { connectionId, message }, "onEvent", onEvent);
  },

  remoteWorkspaceStopPrompt(connectionId: string): Promise<void> {
    return invoke("remote_workspace_stop_prompt", { connectionId });
  },

  remoteWorkspaceTerminal(connectionId: string, cols: number, rows: number, onData: (event: TerminalEvent) => void): Promise<{ terminalId: string; shellName: string }> {
    return invokeWithChannel("remote_workspace_terminal", { connectionId, cols, rows }, "onData", onData);
  },

  codingToolsStatus(cwd?: string): Promise<CodingToolStatus> {
    return invoke("coding_tools_status", { cwd });
  },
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

  workspaceOpenFile(path: string): Promise<void> {
    return invoke("workspace_open_file", { path });
  },

  workspaceOpenFileInBrowser(path: string): Promise<void> {
    return invoke("workspace_open_file_in_browser", { path });
  },

  workspaceRevealPath(path: string): Promise<void> {
    return invoke("workspace_reveal_path", { path });
  },

  workspaceDetectIdes(): Promise<InstalledIde[]> {
    return invoke("workspace_detect_ides");
  },

  workspaceOpenInIde(path: string, ideId: string): Promise<void> {
    return invoke("workspace_open_in_ide", { path, ideId });
  },

  workspaceReadFilePreview(cwd: string, path: string): Promise<FilePreviewPayload> {
    return invoke("workspace_read_file_preview", { cwd, path });
  },

  workspaceNavigate(cwd: string, request: NavigationRequest): Promise<NavigationResult> {
    return invoke("workspace_navigate", { cwd, request });
  },

  workspaceGitStatusAndDiff(cwd: string): Promise<GitWorkspaceDiff> {
    return invoke("workspace_git_status_and_diff", { cwd });
  },

  workspacePullRequest(cwd: string, number?: number): Promise<PullRequestLookup> {
    return invoke("workspace_pull_request", { cwd, number });
  },

  workspaceGitStage(cwd: string, path: string): Promise<void> {
    return invoke("workspace_git_stage", { cwd, path });
  },

  workspaceGitUnstage(cwd: string, path: string): Promise<void> {
    return invoke("workspace_git_unstage", { cwd, path });
  },

  workspaceGitStageHunk(cwd: string, path: string, hunk: DiffHunk): Promise<void> {
    return invoke("workspace_git_stage_hunk", { cwd, path, hunk });
  },

  workspaceGitUnstageHunk(cwd: string, path: string, hunk: DiffHunk): Promise<void> {
    return invoke("workspace_git_unstage_hunk", { cwd, path, hunk });
  },

  workspaceGitCommit(cwd: string, message: string, snapshot: string): Promise<GitCommitOutcome> {
    return invoke("workspace_git_commit", { cwd, message, snapshot });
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

  appDownloadUpdate(
    onEvent: (ev: UpdateDownloadEvent) => void
  ): Promise<UpdateDownloadResult> {
    // Rust side names this parameter `channel` (not `onEvent`), keep it in sync.
    return invokeWithChannel<UpdateDownloadEvent, UpdateDownloadResult>(
      "app_download_update",
      {},
      "channel",
      onEvent
    );
  },

  appInstallUpdate(): Promise<UpdateInstallResult> {
    return invoke("app_install_update");
  },

  appRelaunch(): Promise<void> {
    return invoke("app_relaunch");
  },

  // System Tray Popup
  trayGetState(): Promise<TrayUiState> {
    return invoke("tray_get_state");
  },

  trayShowMain(): Promise<void> {
    return invoke("tray_show_main");
  },

  trayNewSession(): Promise<void> {
    return invoke("tray_new_session");
  },

  trayToggleTheme(): Promise<UiPreferences> {
    return invoke("tray_toggle_theme");
  },

  trayHideMenu(): Promise<void> {
    return invoke("tray_hide_menu");
  },

  trayQuitApp(): Promise<void> {
    return invoke("tray_quit_app");
  },

  trayRunStatus(): Promise<TrayRunStatus> {
    return invoke("tray_run_status");
  },

  trayOpenSession(sessionPath: string): Promise<void> {
    return invoke("tray_open_session", { sessionPath });
  },

};
