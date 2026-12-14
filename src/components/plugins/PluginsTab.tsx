import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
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
import { appToast } from "@/lib/toast";
import type { PluginInfo } from "@/lib/plugins";
import { Select } from "@/components/ui/Select";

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
  const results = usePluginStore((s) => s.results);
  const loading = usePluginStore((s) => s.loading);
  const sessionId = useSessionStore((s) => s.current?.sessionId);
  const lastResult = usePluginStore((s) => s.results.get(sessionId));
  const clearResult = usePluginStore((s) => s.clearResult);
  const invoke = usePluginStore((s) => s.invoke);
  const ensureLoaded = usePluginStore((s) => s.ensureLoaded);
  const openSettings = useAppStore((s) => s.openSettings);
  const setActiveWorkbenchTab = useAppStore((s) => s.setActiveWorkbenchTab);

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
      const draft = session.composerDraft;
      session.setComposerDraft(draft.trim() ? `${draft}\n\n${prompt}` : prompt);
      appToast.success(t("plugins.wb.appended"));
    },
    [lastResult?.sessionId, t]
  );

  const result = lastResult?.result;
  const hasData = result?.data !== undefined;
  const hasResult =
    Boolean(result) &&
    (Boolean(result?.message) || Boolean(result?.prompt) || hasData ||
      result?.debugLog !== undefined || result?.debugError !== undefined);
  const dataText = hasData ? formatData(result?.data) : "";
  const failed = result?.debugError !== undefined;

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex h-9 shrink-0 items-center justify-between gap-2 border-b-[0.5px] border-bd-subtle px-3">
        <div className="flex min-w-0 items-center gap-1.5 text-[12px] font-medium text-tx-secondary">
          <Puzzle className="h-3.5 w-3.5 text-accent" aria-hidden="true" />
          <span>{t("plugins.title")}</span>
        </div>
        <button
          type="button"
          onClick={() => openSettings("plugins")}
          className="inline-flex items-center gap-1 rounded-[var(--ui-radius-pill)] px-2 py-1 text-[11px] text-tx-tertiary transition-colors hover:bg-hover hover:text-tx-primary cursor-pointer"
        >
          <SlidersHorizontal className="h-3 w-3" aria-hidden="true" />
          <span>{t("plugins.wb.manage")}</span>
        </button>
      </div>

      <div className="min-h-0 flex-1 space-y-3 overflow-y-auto p-3">
        {hasResult && lastResult && (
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
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-danger/10 p-2 font-mono text-[11px]">{result.debugError}</pre>
                </div>
              )}

              {result?.debugLog && (
                <div className="space-y-1">
                  <p className="text-[11px] font-medium text-tx-tertiary">{t("plugins.dev.stderr")}</p>
                  <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-canvas/60 p-2 font-mono text-[11px] text-tx-secondary">{result.debugLog}</pre>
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
                  <button
                    type="button"
                    onClick={() => appendPrompt(result.prompt ?? "")}
                    className="mt-1.5 inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-accent-hover cursor-pointer"
                  >
                    {t("plugins.wb.appendDraft")}
                  </button>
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
            </div>
          </section>
        )}

        {loading && enabledPlugins.length === 0 ? (
          <div className="flex items-center gap-2 px-1 py-6 text-[12px] text-tx-tertiary">
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
            <span>{t("common.loading")}</span>
          </div>
        ) : enabledPlugins.length === 0 ? (
          <div className="rounded-[var(--ui-radius-card)] border border-dashed border-bd-subtle px-3 py-6 text-center">
            <Puzzle className="mx-auto mb-2 h-6 w-6 text-tx-muted" aria-hidden="true" />
            <p className="text-[12px] leading-relaxed text-tx-tertiary">
              {t("plugins.wb.empty")}
            </p>
            <button
              type="button"
              onClick={() => openSettings("plugins")}
              className="mt-2 rounded-lg bg-hover px-2.5 py-1 text-[11.5px] text-tx-secondary transition-colors hover:bg-hover-solid hover:text-tx-primary cursor-pointer"
            >
              {t("plugins.wb.manage")}
            </button>
          </div>
        ) : (
          enabledPlugins.map((plugin) => {
            const name = plugin.isBuiltin ? t("plugins.timelineName") : plugin.name;
            const description = plugin.isBuiltin ? t("plugins.timelineDescription") : plugin.description;
            const commands = plugin.commands ?? [];
            const selectedCommand =
              commands.find((command) => command.id === commandSelection[plugin.id])?.id ?? commands[0]?.id ?? "";
            const args = commandArgs[plugin.id] ?? "";
            const runKey = `${plugin.id}\u0000${selectedCommand}`;
            const running = busyKeys.has(runKey);
            const resultForPlugin = results.get(sessionId)?.pluginId === plugin.id ? results.get(sessionId)?.result : undefined;
            const resultFailed = resultForPlugin?.debugError !== undefined;

            return (
              <section
                key={plugin.id}
                aria-label={name}
                className="rounded-[var(--ui-radius-card)] border border-bd-subtle bg-surface p-3"
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="min-w-0">
                    <h2 className="truncate text-[13px] font-semibold text-tx-primary">
                      {name}
                    </h2>
                    {plugin.developmentPath && (
                      <p className="text-[11px] text-accent">{t("plugins.dev.label")}</p>
                    )}
                    <p className="break-all font-mono text-[10px] text-tx-muted">
                      {plugin.id} · v{plugin.version}
                    </p>
                  </div>
                </div>

                {resultFailed && (
                  <pre aria-label={t("plugins.wb.invokeFailed")} className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-danger/10 p-2 font-mono text-[11px] text-danger">{resultForPlugin?.debugError}</pre>
                )}
                {resultForPlugin?.debugLog && (
                  <pre aria-label={t("plugins.dev.stderr")} className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-canvas/60 p-2 font-mono text-[11px] text-tx-secondary">{resultForPlugin.debugLog}</pre>
                )}
                {description && (
                  <p className="mt-1 text-[11.5px] leading-relaxed text-tx-tertiary">
                    {description}
                  </p>
                )}

                {plugin.isBuiltin && plugin.panels?.some((panel) => panel.builtinPanel === "timeline") && (
                  <button
                    type="button"
                    onClick={() => setActiveWorkbenchTab("tasks")}
                    className="mt-3 rounded-lg bg-accent px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-accent-hover cursor-pointer"
                  >
                    {t("plugins.openBuiltinPanel")}
                  </button>
                )}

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
                        className="inline-flex items-center gap-1 rounded-lg bg-accent px-2.5 py-1 text-[11px] font-medium text-white transition-colors hover:bg-accent-hover disabled:cursor-not-allowed disabled:opacity-60 cursor-pointer"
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

                {plugin.panels?.filter((panel) => !panel.builtinPanel).map((panel) => {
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
              </section>
            );
          })
        )}

        {!hasResult && enabledPlugins.length > 0 && (
          <p className="px-1 text-[11px] text-tx-muted">{t("plugins.wb.noResult")}</p>
        )}
      </div>
    </div>
  );
};
