import { useId, useRef, useState } from "react";
import { Check, ChevronDown, MessageCircleQuestion } from "lucide-react";
import { Collapse } from "@/components/ui/Collapse";
import { useI18n } from "@/lib/i18n";
import { taskReminderKey } from "@/lib/taskReminders";
import { useSessionStore, type PendingUserQuestion } from "@/stores/useSessionStore";
import type { UserQuestionReply } from "@/types/ipc";

const MAX_ANSWER_LENGTH = 2000;

export function UserQuestionCard() {
  const request = useSessionStore((state) => state.pendingUserQuestion);
  return request ? <QuestionForm key={request.requestId} request={request} /> : null;
}

function QuestionForm({ request }: { request: PendingUserQuestion }) {
  const { t } = useI18n();
  const isRunningForQuestion = useSessionStore((state) =>
    Boolean(state.isRunning && state.runningSessionId === state.current?.sessionId)
  );
  const abortRun = useSessionStore((state) => state.abortRun);
  const resolve = useSessionStore((state) => state.resolveUserQuestion);
  const formId = useId();
  const answerRef = useRef<HTMLTextAreaElement>(null);
  const submittingRef = useRef(false);
  const [optionIds, setOptionIds] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [error, setError] = useState<string>();
  const answer = text.trim();
  const tooLong = [...answer].length > MAX_ANSWER_LENGTH;
  const multiSelect = request.question.multiSelect === true;
  const hasSelection = optionIds.length > 0;

  function toggleOption(id: string) {
    setOptionIds((current) => {
      if (!multiSelect) return [id];
      return current.includes(id) ? current.filter((item) => item !== id) : [...current, id];
    });
  }

  function answerReply(): UserQuestionReply {
    return {
      type: "answer",
      ...(multiSelect ? { optionIds } : { optionId: optionIds[0] }),
      text: answer || undefined,
    };
  }

  async function submit(reply: UserQuestionReply) {
    if (submittingRef.current) return;
    submittingRef.current = true;
    setSubmitting(true);
    setError(undefined);
    try {
      await resolve(request, reply);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setSubmitting(false);
      submittingRef.current = false;
    }
  }

  return (
    <form
      aria-labelledby={`${formId}-title`}
      tabIndex={-1}
      data-task-reminder={taskReminderKey({ kind: "question", id: request.requestId })}
      onKeyDown={(event) => {
        if (submitting || event.nativeEvent.isComposing || event.keyCode === 229) return;
        if (collapsed) {
          if ((event.ctrlKey || event.metaKey) && event.key === "Enter") event.preventDefault();
          return;
        }
        const target = event.target as HTMLElement | null;
        if (
          target?.tagName !== "TEXTAREA" &&
          !event.ctrlKey &&
          !event.metaKey &&
          !event.altKey &&
          /^[1-9]$/.test(event.key)
        ) {
          const opt = request.question.options[Number(event.key) - 1];
          if (opt) {
            event.preventDefault();
            toggleOption(opt.id);
          }
          return;
        }
        if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && !tooLong && (hasSelection || answer)) {
          event.preventDefault();
          void submit(answerReply());
        }
      }}
      onSubmit={(event) => {
        event.preventDefault();
        if (!collapsed && !tooLong && (hasSelection || answer)) {
          void submit(answerReply());
        }
      }}
      className="pragent-question-card overflow-hidden rounded-[14px] border border-bd-strong bg-elevated dsw-shadow-popover"
    >
      <h3
        id={`${formId}-title`}
        data-collapsed={collapsed ? "true" : "false"}
        className={`pragent-question-head flex items-center gap-2 px-4 py-2.5 text-[13.5px] font-semibold text-tx-primary ${
          collapsed ? "" : "border-b border-bd-divider"
        }`}
      >
        <MessageCircleQuestion aria-hidden="true" className="pragent-question-icon h-4 w-4 shrink-0 text-accent" />
        <span className="shrink-0">{t("question.title")}</span>
        {collapsed && (
          <>
            <span aria-hidden="true" className="shrink-0 text-tx-secondary">·</span>
            <span
              className="min-w-0 flex-1 truncate text-[12px] font-normal text-tx-secondary"
              title={request.question.question}
            >
              {request.question.question}
            </span>
          </>
        )}
        <span role="status" className="pragent-card-badge ml-auto shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium">
          {t("session.status.awaitingAnswer")}
        </span>
        {isRunningForQuestion && (
          <button
            type="button"
            aria-label={t("composer.stop")}
            title={t("composer.stop")}
            disabled={submitting}
            onClick={() => {
              void abortRun().catch((cause) => setError(cause instanceof Error ? cause.message : String(cause)));
            }}
            className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-tx-secondary hover:bg-hover hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-bd-focus disabled:opacity-40"
          >
            <span aria-hidden="true" className="block h-2.5 w-2.5 rounded-[2px] bg-current" />
          </button>
        )}
        <button
          type="button"
          aria-expanded={!collapsed}
          aria-controls={`${formId}-body`}
          aria-label={t(collapsed ? "question.expand" : "question.collapse")}
          title={t(collapsed ? "question.expand" : "question.collapse")}
          onClick={() => setCollapsed((value) => !value)}
          className="grid h-7 w-7 shrink-0 place-items-center rounded-full text-tx-secondary transition-colors hover:bg-hover hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-bd-focus"
        >
          <ChevronDown
            aria-hidden="true"
            className={`h-3.5 w-3.5 transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${collapsed ? "" : "rotate-180"}`}
          />
        </button>
      </h3>

      <div id={`${formId}-body`}>
        <Collapse open={!collapsed}>

      <div className="max-h-[min(42vh,22rem)] space-y-3 overflow-y-auto overscroll-contain px-4 py-3">
        <p id={`${formId}-question`} className="whitespace-pre-wrap break-words text-[13.5px] leading-relaxed text-tx-primary">
          {request.question.question}
        </p>

        {request.question.options.length > 0 && (
          <fieldset
            aria-describedby={`${formId}-question`}
            disabled={submitting}
            className="pragent-question-options overflow-hidden rounded-xl border border-bd-divider bg-canvas divide-y-[0.5px] divide-bd-subtle"
          >
            <legend className={multiSelect ? "ml-3 px-1 text-[11px] text-tx-secondary" : "sr-only"}>
              {t(multiSelect ? "question.optionsMulti" : "question.options")}
            </legend>
            {request.question.options.map((option, idx) => {
              const selected = optionIds.includes(option.id);
              return (
                <label
                  key={option.id}
                  data-selected={selected ? "true" : undefined}
                  className={`pragent-question-option flex cursor-pointer items-center gap-3 px-3.5 py-2.5 text-[13.5px] transition-colors ${
                    selected ? "bg-accent-subtle/35 text-tx-primary" : "text-tx-primary hover:bg-hover"
                  }`}
                >
                  <span className="relative h-5 w-5 shrink-0 rounded focus-within:ring-2 focus-within:ring-bd-focus focus-within:ring-offset-2 focus-within:ring-offset-canvas">
                    {multiSelect ? (
                      <span aria-hidden="true" className={`grid h-full w-full place-items-center rounded border transition-colors duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${selected ? "border-brand bg-brand text-brand-fg" : "border-bd-strong bg-canvas"}`}>
                        <Check
                          className={`size-3.5 transition-[transform,opacity] duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${selected ? "scale-100 opacity-100" : "scale-60 opacity-0"}`}
                          strokeWidth={2.5}
                        />
                      </span>
                    ) : (
                      <span
                        aria-hidden="true"
                        className={`pragent-question-radio grid h-full w-full place-items-center rounded-full border-[1.5px] bg-canvas transition-colors duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                          selected ? "border-accent" : "border-bd-strong"
                        }`}
                        data-selected={selected ? "true" : undefined}
                      >
                        <span
                          className={`size-2.5 rounded-full bg-accent transition-transform duration-[var(--ui-dur-snap)] ease-[var(--ui-ease-out)] ${
                            selected ? "scale-100" : "scale-0"
                          }`}
                        />
                      </span>
                    )}
                    <input
                      type={multiSelect ? "checkbox" : "radio"}
                      name={`${formId}-choice`}
                      checked={selected}
                      onChange={() => toggleOption(option.id)}
                      className="absolute inset-0 m-0 h-full w-full cursor-pointer opacity-0"
                    />
                  </span>
                  <span className="min-w-0 flex-1 break-words">
                    <span className={selected ? "font-medium" : ""}>{option.label}</span>
                    {option.description && (
                      <span className="mt-0.5 block text-[12px] text-tx-secondary">
                        {option.description}
                      </span>
                    )}
                  </span>
                  {idx < 9 && (
                    <kbd
                      aria-hidden="true"
                      className="pragent-question-kbd shrink-0 rounded border border-bd-subtle bg-surface px-1.5 py-0 font-mono text-[11px] leading-4 text-tx-muted"
                    >
                      {idx + 1}
                    </kbd>
                  )}
                </label>
              );
            })}
          </fieldset>
        )}

        {hasSelection && (
          <button
            type="button"
            disabled={submitting}
            onClick={() => {
              setOptionIds([]);
              answerRef.current?.focus();
            }}
            className="rounded px-1 py-0.5 text-[11.5px] text-tx-secondary underline underline-offset-2 hover:text-tx-primary disabled:opacity-45 cursor-pointer"
          >
            {t("question.textOnly")}
          </button>
        )}

        <label className="block text-[12px] font-medium text-tx-secondary">
          {t(hasSelection ? "question.additionalAnswer" : "question.answer")}
          <textarea
            ref={answerRef}
            rows={2}
            maxLength={MAX_ANSWER_LENGTH * 2}
            value={text}
            disabled={submitting}
            aria-invalid={tooLong || undefined}
            aria-describedby={`${formId}-question${tooLong ? ` ${formId}-length-error` : ""}`}
            onChange={(event) => setText(event.target.value)}
            className="pragent-card-input mt-1.5 block min-h-14 w-full resize-y rounded-[10px] border border-bd-strong bg-canvas px-3 py-2 text-[13.5px] text-tx-primary outline-none transition-colors focus:border-accent"
          />
        </label>
        {tooLong && (
          <p id={`${formId}-length-error`} className="text-xs text-danger">
            {t("question.answerTooLong", { max: MAX_ANSWER_LENGTH })}
          </p>
        )}
        {error && (
          <p role="alert" className="break-words text-xs text-danger">
            {error}
          </p>
        )}
      </div>

      <div className="pragent-card-footer flex flex-wrap justify-end gap-2 border-t border-bd-divider bg-surface/50 px-4 py-2.5">
        <button
          type="button"
          disabled={submitting}
          onClick={() => void submit({ type: "cancel" })}
          className="pragent-card-btn-secondary h-8 cursor-pointer rounded-[var(--ui-radius-pill)] border border-bd-strong bg-canvas px-3.5 text-[12px] font-medium text-tx-secondary hover:bg-hover focus-visible:outline-2 focus-visible:outline-bd-focus disabled:opacity-40"
        >
          {t("question.cancel")}
        </button>
        <button
          type="submit"
          disabled={submitting || tooLong || (!hasSelection && !answer)}
          className="pragent-card-btn-primary h-8 cursor-pointer rounded-[var(--ui-radius-pill)] bg-brand px-4 text-[12px] font-medium text-brand-fg hover:opacity-90 focus-visible:outline-2 focus-visible:outline-bd-focus disabled:opacity-40"
        >
          {t("question.submit")}
        </button>
      </div>
        </Collapse>
      </div>
    </form>
  );
}
