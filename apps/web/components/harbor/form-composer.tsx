"use client";

/**
 * form-composer.tsx — a "create" form that lives beside a list from lg, and a
 * header action that brings it to hand at any width.
 *
 * Pages that read list-first (Alerts: events, then rules; Digests: the
 * schedule) keep their create form in a column beside the list from lg. Below
 * lg that column would come after the whole list, so the form is not drawn in
 * the page there: the header action opens the same form in a dialog, as the
 * Clients book does with its forms. From lg the action brings the inline form
 * into view and puts the cursor in its first field.
 *
 * Both paths answer to a plain fragment link (`hash`), so a new tab or another
 * page lands on the form. Escape in the dialog closes it, and focus goes back
 * to the control that opened it (the platform does this for showModal; it is
 * done here as well, because Safari does not focus a clicked link). From lg,
 * Escape inside the form after the header action sends focus back to it.
 *
 * Who is offered the action is the page's decision (role and plan); the API
 * refuses anyone else either way.
 */

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { buttonClass } from "@/components/ui/button";
import { Dialog } from "@/components/ui/dialog";
import { Plus } from "@/components/ui/icons";
import { useToast } from "@/components/ui/toast";

/** From lg the form sits beside the list; below it, it opens in the dialog. */
const WIDE_QUERY = "(min-width: 64rem)";
/** The event a ComposerAction sends; detail is the action element. */
export const eventFor = (hash: string) => `harbor:compose:${hash}`;
/** True from lg, where create forms sit in the page rather than a dialog. */
export const isWide = () => window.matchMedia(WIDE_QUERY).matches;

/** The header action: a fragment link that the matching Composer answers. */
export function ComposerAction({
  hash,
  testId,
  children,
  variant = "primary",
  icon,
}: {
  hash: string;
  testId: string;
  children: ReactNode;
  /** Primary in a page header; secondary for a second way in lower down. */
  variant?: "primary" | "secondary";
  /** The glyph before the words; a plus by default, for "create" actions. */
  icon?: ReactNode;
}) {
  function onClick(event: MouseEvent<HTMLAnchorElement>) {
    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    window.history.replaceState(window.history.state, "", hash);
    window.dispatchEvent(new CustomEvent<HTMLElement>(eventFor(hash), { detail: event.currentTarget }));
  }
  return (
    <a href={hash} id={testId} data-testid={testId} className={buttonClass(variant, "sm")} onClick={onClick}>
      <span className="inline-flex items-center gap-[inherit]">
        {icon ?? <Plus size={13} />} {children}
      </span>
    </a>
  );
}

export function Composer({
  hash,
  triggerId,
  title,
  testId,
  inlineTestId,
  firstField,
  toastTitle,
  renderForm,
}: {
  /** "#new-rule": the inline form's id, and the link both paths answer to. */
  hash: string;
  /** The header action's id, where focus returns. */
  triggerId: string;
  /** The dialog's title, which also names the form inside it. */
  title: string;
  /** The open dialog's data-testid. */
  testId: string;
  /** The inline wrapper's data-testid. */
  inlineTestId: string;
  /** data-testid of the control the cursor goes to: the form's first field. */
  firstField: string;
  toastTitle: string;
  /** The same form for both places. In the dialog it is untitled and reports success. */
  renderForm: (mode: { inDialog: boolean; onCreated?: (body: string) => void }) => ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const inline = useRef<HTMLDivElement | null>(null);
  // Where focus returns: the header action, or whatever held focus when an
  // arrival at the hash opened the form.
  const trigger = useRef<HTMLElement | null>(null);
  const toast = useToast();

  useEffect(() => {
    function reveal(from: HTMLElement | null) {
      trigger.current = from ?? document.getElementById(triggerId);
      if (!isWide()) {
        setOpen(true);
        return;
      }
      const box = inline.current;
      if (!box) return;
      const r = box.getBoundingClientRect();
      const header = document.querySelector("header.sticky")?.getBoundingClientRect().bottom ?? 0;
      if (r.top < header || r.top > window.innerHeight - 160) box.scrollIntoView({ block: "start" });
      (box.querySelector<HTMLElement>(`[data-testid="${firstField}"]`) ?? box.querySelector<HTMLElement>("select, input"))?.focus({
        preventScroll: true,
      });
    }
    const onAction = (event: Event) => reveal((event as CustomEvent<HTMLElement>).detail);
    const fromHash = () => {
      if (window.location.hash === hash) reveal(null);
    };
    window.addEventListener(eventFor(hash), onAction);
    window.addEventListener("hashchange", fromHash);
    fromHash();
    return () => {
      window.removeEventListener(eventFor(hash), onAction);
      window.removeEventListener("hashchange", fromHash);
    };
  }, [hash, triggerId, firstField]);

  // showModal() focuses the dialog's first control, Close. A person who asked
  // for the form wants its first field.
  // A form that reads its data on mount draws its fields a moment later, so
  // this looks for the field for up to three seconds, then gives up quietly
  // (focus stays on Close).
  useEffect(() => {
    if (!open) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const frame = requestAnimationFrame(function look() {
      const field = document.querySelector<HTMLElement>(`dialog[open][data-testid="${testId}"] [data-testid="${firstField}"]`);
      if (field) field.focus();
      else if (tries++ < 30) timer = setTimeout(look, 100);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer) clearTimeout(timer);
    };
  }, [open, testId, firstField]);

  function dropHash() {
    // A dismissed form must not come back on a refresh.
    const { hash: current, pathname, search } = window.location;
    if (current === hash) window.history.replaceState(window.history.state, "", pathname + search);
  }

  function close() {
    setOpen(false);
    dropHash();
    // After the dialog has closed, so the platform's own restore cannot win.
    requestAnimationFrame(() => trigger.current?.focus());
  }

  return (
    <>
      {/* From lg only: below it the dialog carries the form. */}
      <div
        ref={inline}
        id={hash.slice(1)}
        data-testid={inlineTestId}
        className="hidden lg:block lg:scroll-mt-[68px]"
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.defaultPrevented || !trigger.current) return;
          const back = trigger.current;
          trigger.current = null;
          dropHash();
          back.focus();
        }}
      >
        {renderForm({ inDialog: false })}
      </div>
      <Dialog open={open} onClose={close} title={title} testId={testId}>
        {renderForm({
          inDialog: true,
          onCreated: (body) => {
            close();
            toast({ title: toastTitle, body, tone: "ok" });
          },
        })}
      </Dialog>
    </>
  );
}

/**
 * The same behaviour for a form that lives inside a board's own panel (it
 * shares the board's state, so it cannot be handed to Composer): a header
 * ComposerAction, from lg, scrolls the panel into view and puts the cursor in
 * `firstField`; below lg it opens the board's dialog, where the same form is
 * drawn, and the cursor goes to the same field there. Closing the dialog, or
 * Escape in the panel after the action, returns focus to whatever opened it.
 */
export function usePanelComposer({
  hash,
  triggerId,
  enabled,
  panelRef,
  firstField,
  dialogTestId,
}: {
  hash: string;
  triggerId: string;
  enabled: boolean;
  panelRef: { current: HTMLElement | null };
  firstField: string;
  dialogTestId: string;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLElement | null>(null);

  const reveal = (from: HTMLElement | null) => {
    trigger.current = from ?? document.getElementById(triggerId);
    if (!isWide()) {
      setOpen(true);
      return;
    }
    const box = panelRef.current;
    if (!box) return;
    const field = box.querySelector<HTMLElement>(`[data-testid="${firstField}"]`);
    // The field, not the panel's top, decides: a panel that starts on screen
    // can still have its first field below the fold.
    const r = (field ?? box).getBoundingClientRect();
    const header = document.querySelector("header.sticky")?.getBoundingClientRect().bottom ?? 0;
    if (r.top < header || r.bottom > window.innerHeight - 24) box.scrollIntoView({ block: "start" });
    field?.focus({ preventScroll: true });
  };
  const revealRef = useRef(reveal);
  useEffect(() => {
    revealRef.current = reveal;
  });

  useEffect(() => {
    if (!enabled) return;
    const onAction = (event: Event) => revealRef.current((event as CustomEvent<HTMLElement>).detail);
    const fromHash = () => {
      if (window.location.hash === hash) revealRef.current(null);
    };
    window.addEventListener(eventFor(hash), onAction);
    window.addEventListener("hashchange", fromHash);
    fromHash();
    return () => {
      window.removeEventListener(eventFor(hash), onAction);
      window.removeEventListener("hashchange", fromHash);
    };
  }, [enabled, hash]);

  // The dialog's form may draw a moment after showModal(); look for its field.
  useEffect(() => {
    if (!open) return;
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const frame = requestAnimationFrame(function look() {
      const field = document.querySelector<HTMLElement>(`dialog[open][data-testid="${dialogTestId}"] [data-testid="${firstField}"]`);
      if (field) field.focus();
      else if (tries++ < 30) timer = setTimeout(look, 100);
    });
    return () => {
      cancelAnimationFrame(frame);
      if (timer) clearTimeout(timer);
    };
  }, [open, dialogTestId, firstField]);

  function dropHash() {
    const { hash: current, pathname, search } = window.location;
    if (current === hash) window.history.replaceState(window.history.state, "", pathname + search);
  }

  function close() {
    setOpen(false);
    dropHash();
    const back = trigger.current;
    requestAnimationFrame(() => back?.focus());
  }

  function onPanelKeyDown(event: { key: string; defaultPrevented: boolean }) {
    if (event.key !== "Escape" || event.defaultPrevented || !trigger.current) return;
    const back = trigger.current;
    trigger.current = null;
    dropHash();
    back.focus();
  }

  return { open, close, onPanelKeyDown, openFrom: (el: HTMLElement) => reveal(el) };
}
