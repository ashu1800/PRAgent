import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ListTree,
  Loader2,
  Play,
  Puzzle,
  SlidersHorizontal,
  X,
} from "lucide-react";
import { useI18n } from "@/lib/i18n";
import { usePluginStore } from "@/stores/usePluginStore";
import { useSessionStore } from "@/stores/useSessionStore";
import { useAppStore } from "@/stores/useAppStore";
import { appendComposerReference } from "@/lib/composerDraft";
import { appToast } from "@/lib/toast";
import { builtinPluginKey, pluginToolTabId, type PluginInfo } from "@/lib/plugins";
import { Select } from "@/components/ui/Select";
import { PluginUiPanel } from "./PluginUiPanel";

const DATA_RENDER_LIMIT = 20_000;

function formatData(data: unknown): string {
  if (typeof data === "string") return data;
  try {
    return JSON.stringify(data, null, 2) ?? String(data);
  } catch {
    return String(data);
  }
}

function fieldKey(pluginId: string, panelId: string, fieldId: string): string {
  return `${pluginId}\u0000${panelId}\u0000${fieldId}`;
}

export const PluginsTab: React.FC = () => {
  const { t } = useI18n();
  const plugins = usePluginStore((s) => s.plugins);
  const loading = usePluginStore((s) => s.loading);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const lastResult = usePluginStore((s) => s.results.get(sessionId));
  const clearResult = usePluginStore((s) => s.clearResult);
  const invoke = usePluginStore((s) => s.invoke);
  const ensureLoaded = usePluginStore((s) => s.ensureLoaded);
  const openSettings = useAppStore((s) => s.openSettings);
  const setActiveMainView = useAppStore((s) => s.setActiveMainView);

  const [selectedId, setSelectedId] = useState(lastResult?.pluginId);
  const [commandArgs, setCommandArgs] = useState<Record<string, string>>({});
  const [commandSelection, setCommandSelection] = useState<Record<string, string>>({});
  const [fieldValues, setFieldValues] = useState<Record<string, string>>({});
  const pendingKeys = useRef(new Set<string>());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    void ensureLoaded();
  }, [ensureLoaded]);

  const enabledPlugins = useMemo(
    () => plugins.filter((plugin) => plugin.enabled),
    [plugins]
  );

  useEffect(() => {
    if (lastResult && pendingKeys.current.size === 0) setSelectedId(lastResult.pluginId);
  }, [lastResult]);

  const runCommand = useCallback(
    async (
      plugin: PluginInfo,
      commandId: string,
      args: string,
      inputs: Record<string, string>
    ) => {
      const key = `${plugin.id}\u0000${commandId}`;
      if (pendingKeys.current.has(key)) return;
      pendingKeys.current.add(key);
      setBusyKeys(new Set(pendingKeys.current));
      try {
        await invoke(
          plugin.id,
          commandId,
          args,
          inputs,
          useSessionStore.getState().current?.sessionId
        );
      } catch (e) {
        appToast.error(`${t("plugins.wb.invokeFailed")}: ${String(e)}`);
      } finally {
        pendingKeys.current.delete(key);
        setBusyKeys(new Set(pendingKeys.current));
      }
    },
    [invoke, t]
  );

  const appendPrompt = useCallback(
    (prompt: string) => {
      const session = useSessionStore.getState();
      const currentSessionId = session.current?.sessionId;
      if (!currentSessionId) {
        appToast.error(t("plugins.wb.appendNoSession"));
        return;
      }
      if (lastResult?.sessionId !== currentSessionId) {
        appToast.error(t("plugins.wb.appendSessionChanged"));
        return;
      }
      appendComposerReference(prompt);
      appToast.success(t("plugins.wb.appended"));
    },
    [lastResult?.sessionId, t]
  );

  const pluginName = (item: PluginInfo) => {
    const key = builtinPluginKey(item);
    if (key === "timeline") return t("plugins.timelineName");
    if (key === "progressRules") return t("plugins.progressRulesName");
    return item.name;
  };
  const pluginDescription = (item: PluginInfo) => {
    const key = builtinPluginKey(item);
    if (key === "timeline") return t("plugins.timelineDescription");
    if (key === "progressRules") return t("plugins.progressRulesDescription");
    return item.description;
  };
  const pluginIcon = (item: PluginInfo) => {
    const key = builtinPluginKey(item);
    if (key === "timeline") return ListTree;
    if (key === "progressRules") return SlidersHorizontal;
    return Puzzle;
  };
  const plugin = enabledPlugins.find((item) => item.id === selectedId) ?? enabledPlugins[0];
  const commands = plugin?.commands ?? [];
  const selectedCommand = plugin
    ? commands.find((item) => item.id === commandSelection[plugin.id])?.id ?? commands[0]?.id ?? ""
    : "";
  const args = plugin ? commandArgs[plugin.id] ?? "" : "";
  const running = plugin && busyKeys.has(`${plugin.id}\u0000${selectedCommand}`);
  const description = plugin ? pluginDescription(plugin) : undefined;
  const toolTabPanel = plugin?.panels?.find(
    (panel) => panel.ui === "ui.html" && panel.placement === "tool-tab"
  );
  const result = lastResult && lastResult.pluginId === plugin?.id ? lastResult.result : undefined;
  const hasData = result?.data !== undefined;
  const hasResult =
    Boolean(result) &&
    (Boolean(result?.message) || Boolean(result?.prompt) || hasData ||
      result?.debugLog !== undefined || result?.debugError !== undefined);
  const dataText = hasData ? formatData(result?.data) : "";
  const failed = result?.debugError !== undefined;

  const resultPanel = hasResult && lastResult && (
          <section
            aria-label={t("plugins.wb.result")}
            aria-live="polite"
            className="rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface p-3"
          >
            <div className="flex items-start justify-between gap-2">
              <div className="min-w-0">
                <h2 className="text-[12.5px] font-semibold text-tx-primary">
                  {t("plugins.wb.result")}
                </h2>
                <p className="mt-0.5 break-all font-mono text-[10.5px] text-tx-tertiary">
                  {t("plugins.wb.resultMeta", {
                    name: lastResult.pluginName,
                    command: lastResult.command,
                  })}
                </p>
              </div>
              <button
                type="button"
                onClick={() => clearResult(sessionId)}
                aria-label={t("plugins.wb.clearResult")}
                className="shrink-0 rounded-[var(--ui-radius-pill)] p-1 text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
              >
                <X className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            </div>

            <div className="mt-2 space-y-2">
              {failed && (
                <div className="space-y-1 text-danger">
                  <p className="text-[11px] font-medium">{t("plugins.wb.invokeFailed")}</p>
                  <pre aria-label={t("plugins.wb.invokeFailed")} className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-danger/10 p-2 font-mono text-[11px]">{result.debugError}</pre>
                </div>
              )}

              {result?.debugLog && (
                <div className="space-y-1">
                  <p className="text-[11px] font-medium text-tx-tertiary">{t("plugins.dev.stderr")}</p>
                  <pre aria-label={t("plugins.dev.stderr")} className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-canvas/60 p-2 font-mono text-[11px] text-tx-secondary">{result.debugLog}</pre>
                </div>
              )}

              {!failed && result?.message && (
                <div>
                  <p className="mb-0.5 text-[10.5px] font-medium uppercase tracking-wide text-tx-tertiary">
                    {t("plugins.wb.message")}
                  </p>
                  <p className="whitespace-pre-wrap break-words text-[12px] leading-relaxed text-tx-secondary">
                    {result.message}
                  </p>
                </div>
              )}

              {!failed && result?.prompt && (
                <div>
                  <p className="mb-0.5 text-[10.5px] font-medium uppercase tracking-wide text-tx-tertiary">
                    {t("plugins.wb.prompt")}
                  </p>
                  <p className="max-h-48 overflow-y-auto whitespace-pre-wrap break-words rounded-lg bg-canvas/60 p-2 text-[12px] leading-relaxed text-tx-secondary">
                    {result.prompt}
                  </p>
                </div>
              )}

              {!failed && dataText && (
                <div>
                  <p className="mb-0.5 text-[10.5px] font-medium uppercase tracking-wide text-tx-tertiary">
                    {t("plugins.wb.data")}
                  </p>
                  <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-canvas/60 p-2 font-mono text-[11px] leading-relaxed text-tx-secondary">
                    {dataText.length > DATA_RENDER_LIMIT
                      ? `${dataText.slice(0, DATA_RENDER_LIMIT)}\n…`
                      : dataText}
                  </pre>
                </div>
              )}
              {!failed && (result?.message || result?.prompt || dataText) && (
                <button
                  type="button"
                  onClick={() =>
                    appendPrompt(
                      [result?.message, result?.prompt, dataText]
                        .filter((part): part is string => Boolean(part))
                        .join("\n\n")
                    )
                  }
                  className="pragent-btn-primary inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium cursor-pointer"
                >
                  {t("plugins.wb.appendDraft")}
                </button>
              )}
            </div>
          </section>
  );

  return (
    <div className="flex h-full min-w-0 text-[13px] text-tx-secondary">
      {plugin && (
        <nav
          aria-label={t("plugins.wb.enabled")}
          className="hidden w-[clamp(216px,24cqw,284px)] shrink-0 flex-col border-r border-bd-subtle bg-surface/40 @min-[760px]:flex"
        >
          <h2 className="flex h-12 shrink-0 items-center gap-2 border-b border-bd-subtle px-4 font-medium text-tx-primary">
            {t("plugins.wb.enabled")}
            <span className="text-xs tabular-nums text-tx-muted">{enabledPlugins.length}</span>
          </h2>
          <div className="min-h-0 flex-1 space-y-1 overflow-y-auto p-2">
            {enabledPlugins.map((item) => {
              const selected = plugin.id === item.id;
              const Icon = pluginIcon(item);
              return (
                <button
                  key={item.id}
                  type="button"
                  aria-pressed={selected}
                  onClick={() => setSelectedId(item.id)}
                  className={`relative flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left transition-colors focus-visible:ring-1 focus-visible:ring-accent cursor-pointer ${
                    selected
                      ? "bg-[color-mix(in_srgb,var(--ui-text-primary)_7.5%,transparent)] font-medium text-tx-primary before:absolute before:left-0 before:top-1.5 before:bottom-1.5 before:w-[2px] before:rounded-full before:bg-accent"
                      : "text-tx-secondary hover:bg-hover hover:text-tx-primary"
                  }`}
                >
                  <Icon aria-hidden="true" className="size-4 shrink-0" strokeWidth={1.6} />
                  <span className="truncate">{pluginName(item)}</span>
                  {!selected && item.id === lastResult?.pluginId && (
                    <span title={t("plugins.wb.result")} className="ml-auto size-1.5 shrink-0 rounded-full bg-accent" />
                  )}
                </button>
              );
            })}
          </div>
        </nav>
      )}
      <div className="flex min-w-0 flex-1 flex-col">
        <header className="flex h-12 shrink-0 items-center gap-2.5 border-b border-bd-subtle px-4 @min-[760px]:px-[22px]">
          <Puzzle className="size-4 shrink-0 text-tx-muted" strokeWidth={1.65} aria-hidden="true" />
          {plugin ? (
            <>
              <h1 className="hidden min-w-0 truncate font-medium text-tx-primary @min-[760px]:block">{pluginName(plugin)}</h1>
              <div className="min-w-0 max-w-[60%] @min-[760px]:hidden">
                <Select
                  value={plugin.id}
                  ariaLabel={t("plugins.wb.enabled")}
                  onChange={setSelectedId}
                  className="h-8 w-full min-w-0 gap-2 rounded-lg border border-bd-subtle bg-surface px-2 text-[13px] text-tx-primary"
                >
                  {enabledPlugins.map((item) => <option key={item.id} value={item.id}>{pluginName(item)}</option>)}
                </Select>
              </div>
            </>
          ) : <h1 className="font-medium text-tx-primary">{t("plugins.title")}</h1>}
          <button
            type="button"
            onClick={() => openSettings("plugins")}
            className="ml-auto inline-flex h-8 shrink-0 items-center gap-1.5 rounded-lg px-2 text-xs hover:bg-hover hover:text-tx-primary"
          >
            <SlidersHorizontal className="size-3.5" aria-hidden="true" />
            {t("plugins.wb.manage")}
          </button>
        </header>
        {loading && !plugin ? (
          <div className="m-auto flex items-center gap-2 text-xs text-tx-tertiary">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>{t("common.loading")}</span>
          </div>
        ) : !plugin ? (
          <div className="m-auto max-w-md px-6 text-center">
            <Puzzle className="mx-auto mb-2 h-6 w-6 text-tx-muted" aria-hidden="true" />
            <p className="leading-relaxed text-tx-tertiary">{t("plugins.wb.empty")}</p>
          </div>
        ) : (
          <section key={plugin.id} aria-label={pluginName(plugin)} className="min-h-0 flex-1 overflow-y-auto">
            <div className="mx-auto w-full max-w-[840px] px-4 py-6 @min-[760px]:px-9 @min-[760px]:py-8">
              <div className="flex flex-wrap items-start gap-4 rounded-xl border-[0.5px] border-bd-subtle bg-surface/55 p-5">
                <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border-[0.5px] border-bd-subtle bg-canvas text-accent">
                  {(() => {
                    const Icon = pluginIcon(plugin);
                    return (
                      <Icon className="h-4 w-4" strokeWidth={1.65} aria-hidden="true" />
                    );
                  })()}
                </div>
                <div className="min-w-0 flex-1 space-y-1.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="text-[15px] font-semibold text-tx-primary">{pluginName(plugin)}</div>
                    <span className="rounded-[5px] bg-hover px-1.5 py-0.5 font-mono text-[10.5px] text-tx-muted">
                      {plugin.id} · v{plugin.version}
                    </span>
                    {plugin.developmentPath && (
                      <span className="rounded-[5px] bg-accent-subtle px-1.5 py-0.5 text-[10.5px] font-medium text-accent">
                        {t("plugins.dev.label")}
                      </span>
                    )}
                  </div>
                  {description && <p className="break-words text-[12.5px] leading-relaxed text-tx-secondary">{description}</p>}
                  {plugin && toolTabPanel && (
                    <div className="pt-2">
                      <button
                        type="button"
                        onClick={() => setActiveMainView(pluginToolTabId(plugin.id, toolTabPanel.id))}
                        className="pragent-btn-primary inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12px] font-medium cursor-pointer"
                      >
                        {t("plugins.openBuiltinPanel")}
                      </button>
                    </div>
                  )}
                </div>
              </div>

                {commands.length > 0 && (
                  <div className="mt-3 space-y-1.5">
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-tx-tertiary">
                      {t("plugins.wb.commands")}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Select
                        value={selectedCommand}
                        ariaLabel={t("plugins.wb.selectCommand")}
                        onChange={(value) =>
                          setCommandSelection((prev) => ({
                            ...prev,
                            [plugin.id]: value,
                          }))
                        }
                        className="min-w-0 max-w-[220px] flex-1 rounded-lg border border-bd-subtle bg-composer px-2 py-1 text-[11.5px] text-tx-primary outline-none focus:border-accent"
                      >
                        {commands.map((command) => (
                          <option key={command.id} value={command.id}>
                            {command.title} ({command.id})
                          </option>
                        ))}
                      </Select>
                      <input
                        type="text"
                        value={args}
                        aria-label={t("plugins.wb.argsPlaceholder")}
                        placeholder={t("plugins.wb.argsPlaceholder")}
                        onChange={(e) =>
                          setCommandArgs((prev) => ({
                            ...prev,
                            [plugin.id]: e.target.value,
                          }))
                        }
                        className="min-w-0 flex-[2] rounded-lg border border-bd-subtle bg-composer px-2 py-1 text-[11.5px] text-tx-primary outline-none focus:border-accent"
                      />
                      <button
                        type="button"
                        disabled={running || !selectedCommand}
                        onClick={() => {
                          if (!selectedCommand) return;
                          void runCommand(plugin, selectedCommand, args, {});
                        }}
                        className="pragent-btn-primary inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-medium disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
                      >
                        {running ? (
                          <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" />
                        ) : (
                          <Play className="h-3 w-3" aria-hidden="true" />
                        )}
                        <span>{t("plugins.wb.run")}</span>
                      </button>
                    </div>
                  </div>
                )}

                {plugin.panels?.map((panel) => {
                  if (panel.ui === "ui.html") {
                    if ((panel.placement ?? "workbench") !== "workbench") return null;
                    return (
                      <div key={panel.id} className="mt-3">
                        <PluginUiPanel
                          plugin={plugin}
                          panel={panel}
                          sessionId={sessionId}
                          defaultHeight={360}
                        />
                      </div>
                    );
                  }
                  const inputs: Record<string, string> = {};
                  for (const field of panel.fields ?? []) {
                    inputs[field.id] =
                      fieldValues[fieldKey(plugin.id, panel.id, field.id)] ?? "";
                  }
                  return (
                    <div
                      key={panel.id}
                      className="mt-3 space-y-2 rounded-lg border border-bd-subtle/70 bg-canvas/30 p-2.5"
                    >
                      <h3 className="text-[12px] font-semibold text-tx-secondary">
                        {panel.title}
                      </h3>
                      <p className="whitespace-pre-wrap break-words text-[11.5px] leading-relaxed text-tx-tertiary">
                        {panel.text || t("plugins.wb.panelTextEmpty")}
                      </p>

                      {(panel.fields ?? []).length > 0 && (
                        <div className="space-y-1.5">
                          {(panel.fields ?? []).map((field) => {
                            const id = `plugin-field-${plugin.id}-${panel.id}-${field.id}`;
                            return (
                              <div key={field.id} className="space-y-0.5">
                                <label
                                  htmlFor={id}
                                  className="block text-[10.5px] text-tx-tertiary"
                                >
                                  {field.label}
                                </label>
                                <input
                                  id={id}
                                  type="text"
                                  value={inputs[field.id] ?? ""}
                                  onChange={(e) =>
                                    setFieldValues((prev) => ({
                                      ...prev,
                                      [fieldKey(plugin.id, panel.id, field.id)]:
                                        e.target.value,
                                    }))
                                  }
                                  className="w-full rounded-lg border border-bd-subtle bg-composer px-2 py-1 text-[11.5px] text-tx-primary outline-none focus:border-accent"
                                />
                              </div>
                            );
                          })}
                        </div>
                      )}

                      {(panel.actions ?? []).length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5">
                          {panel.actions.map((action) => {
                            const actionKey = `${plugin.id}\u0000${action.command}`;
                            const actionRunning = busyKeys.has(actionKey);
                            return (
                              <button
                                key={`${panel.id}-${action.command}`}
                                type="button"
                                disabled={actionRunning}
                                onClick={() =>
                                  void runCommand(plugin, action.command, "", inputs)
                                }
                                className="inline-flex items-center gap-1 rounded-lg bg-hover px-2.5 py-1 text-[11px] text-tx-secondary transition-colors hover:bg-hover-solid hover:text-tx-primary disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
                              >
                                {actionRunning ? (
                                  <Loader2
                                    className="h-3 w-3 animate-spin"
                                    aria-hidden="true"
                                  />
                                ) : (
                                  <Play className="h-3 w-3" aria-hidden="true" />
                                )}
                                <span>{action.label}</span>
                              </button>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })}

                {plugin.prompts && plugin.prompts.length > 0 && (
                  <div className="mt-3 space-y-1">
                    <p className="text-[10.5px] font-medium uppercase tracking-wide text-tx-tertiary">
                      {t("plugins.wb.prompts")}
                    </p>
                    <p className="text-[10.5px] leading-relaxed text-tx-tertiary">
                      {t("plugins.wb.promptsHint", { id: plugin.id })}
                    </p>
                    <ul className="space-y-0.5">
                      {plugin.prompts.map((prompt) => (
                        <li
                          key={prompt.id}
                          className="break-all font-mono text-[10.5px] text-tx-muted"
                        >
                          /plugin:{plugin.id}:prompt:{prompt.id}
                          {prompt.title ? ` · ${prompt.title}` : ""}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {!plugin.isBuiltin && commands.length === 0 &&
                  !plugin.panels?.length &&
                  !plugin.prompts?.length && (
                  <p className="mt-2 text-[11px] text-tx-tertiary">
                    {t("plugins.wb.noCommands")}
                  </p>
                )}
              {resultPanel}
              {!hasResult && commands.length > 0 && (
                <p className="mt-6 text-xs text-tx-muted">{t("plugins.wb.noResult")}</p>
              )}
            </div>
          </section>
        )}
      </div>
    </div>
  );
};
