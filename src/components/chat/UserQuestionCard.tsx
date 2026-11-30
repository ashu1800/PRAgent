import { useId, useRef, useState } from "react";
import { MessageCircleQuestion } from "lucide-react";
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
  const resolve = useSessionStore((state) => state.resolveUserQuestion);
  const formId = useId();
  const answerRef = useRef<HTMLTextAreaElement>(null);
  const submittingRef = useRef(false);
  const [optionId, setOptionId] = useState<string>();
  const [text, setText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string>();
  const answer = text.trim();
  const tooLong = [...answer].length > MAX_ANSWER_LENGTH;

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
      onSubmit={(event) => {
        event.preventDefault();
        if (!tooLong && (optionId || answer)) {
          void submit({ type: "answer", optionId, text: answer || undefined });
        }
      }}
      className="my-4 overflow-hidden rounded-2xl border border-bd-strong bg-elevated dsw-shadow-popover"
    >
      <h3 id={`${formId}-title`} className="flex items-center gap-2 border-b border-bd-subtle px-4 py-2.5 text-sm font-semibold text-tx-primary">
        <MessageCircleQuestion aria-hidden="true" className="h-4 w-4 shrink-0 text-accent" />
        {t("question.title")}
        <span role="status" className="ml-auto text-xs font-normal text-tx-secondary">
          {t("session.status.awaitingAnswer")}
        </span>
      </h3>
      <div className="max-h-[min(55vh,28rem)] space-y-3 overflow-y-auto overscroll-contain px-4 py-3">
        <p id={`${formId}-question`} className="whitespace-pre-wrap break-words text-sm leading-relaxed text-tx-primary">
          {request.question.question}
        </p>
        {request.question.options.length > 0 && (
          <fieldset aria-describedby={`${formId}-question`} disabled={submitting} className="space-y-1.5">
            <legend className="mb-1.5 text-xs font-medium text-tx-secondary">{t("question.options")}</legend>
            {request.question.options.map((option) => (
              <label key={option.id} className="flex cursor-pointer items-start gap-2.5 rounded-lg border border-bd-subtle bg-canvas px-3 py-2 text-sm text-tx-primary hover:bg-hover has-[:checked]:border-accent">
                <input
                  type="radio"
                  name={`${formId}-choice`}
                  checked={optionId === option.id}
                  onChange={() => setOptionId(option.id)}
                  className="mt-1 shrink-0 accent-[var(--color-accent)]"
                />
                <span className="min-w-0 break-words">
                  {option.label}
                  {option.description && <span className="mt-0.5 block text-xs text-tx-secondary">{option.description}</span>}
                </span>
              </label>
            ))}
            {optionId && (
              <button
                type="button"
                onClick={() => {
                  setOptionId(undefined);
                  answerRef.current?.focus();
                }}
                className="rounded px-1 py-1 text-xs text-tx-secondary underline underline-offset-2 hover:text-tx-primary focus-visible:outline-2 focus-visible:outline-bd-focus"
              >
                {t("question.textOnly")}
              </button>
            )}
          </fieldset>
        )}
        <label className="block text-xs font-medium text-tx-secondary">
          {t(optionId ? "question.additionalAnswer" : "question.answer")}
          <textarea
            ref={answerRef}
            rows={2}
            maxLength={MAX_ANSWER_LENGTH * 2}
            value={text}
            disabled={submitting}
            aria-invalid={tooLong || undefined}
            aria-describedby={`${formId}-question${tooLong ? ` ${formId}-length-error` : ""}`}
            onChange={(event) => setText(event.target.value)}
            className="mt-1.5 block min-h-16 w-full resize-y rounded-lg border border-bd-strong bg-canvas px-3 py-2 text-sm text-tx-primary focus-visible:outline-2 focus-visible:outline-bd-focus"
          />
        </label>
        {tooLong && <p id={`${formId}-length-error`} className="text-xs text-danger">{t("question.answerTooLong", { max: MAX_ANSWER_LENGTH })}</p>}
        {error && <p role="alert" className="break-words text-xs text-danger">{error}</p>}
      </div>
      <div className="flex flex-wrap justify-end gap-2 border-t border-bd-subtle px-4 py-2.5">
        <button
          type="button"
          disabled={submitting}
          onClick={() => void submit({ type: "cancel" })}
          className="min-h-9 cursor-pointer rounded-lg border border-bd-strong px-3 text-xs font-medium text-tx-secondary hover:bg-hover focus-visible:outline-2 focus-visible:outline-bd-focus disabled:opacity-40"
        >
          {t("question.cancel")}
        </button>
        <button
          type="submit"
          disabled={submitting || tooLong || (!optionId && !answer)}
          className="min-h-9 cursor-pointer rounded-lg bg-brand px-3.5 text-xs font-semibold text-brand-fg hover:opacity-90 focus-visible:outline-2 focus-visible:outline-bd-focus disabled:opacity-40"
        >
          {t("question.submit")}
        </button>
      </div>
    </form>
  );
}
