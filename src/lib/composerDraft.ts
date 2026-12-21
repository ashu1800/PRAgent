import { afterViewUpdate } from "./viewTransition";
import { useAppStore } from "@/stores/useAppStore";
import { useSessionStore } from "@/stores/useSessionStore";

export function focusComposer(): void {
  useAppStore.getState().setActiveMainView("chat");
  requestAnimationFrame(() => afterViewUpdate(() => {
    const editor = document.querySelector<HTMLElement>("[data-composer-input]");
    if (!editor || editor.closest("[inert]") || document.querySelector('[aria-modal="true"]')) return;
    editor.focus();
    window.getSelection()?.collapse(editor, editor.childNodes.length);
  }));
}

export function appendComposerReference(reference: string): void {
  const { composerDraft, setComposerDraft } = useSessionStore.getState();
  setComposerDraft(composerDraft ? `${composerDraft}\n\n${reference}` : reference);
  focusComposer();
}
