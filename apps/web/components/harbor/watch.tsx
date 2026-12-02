"use client";

/**
 * watch.tsx — what needs the operator, readable from any screen.
 *
 * Two readings, taken after the page has painted so they never slow it down,
 * then once a minute and whenever the window regains focus:
 *
 *   open alerts     alert events neither acknowledged nor resolved, from the
 *                   workspace's alert list. The list is read 50 at a time, so
 *                   a full page says "50+" rather than pretending to a count.
 *   unread          notifications in the signed-in user's inbox.
 *
 * Each reading has three honest faces: a number, a calm "none", and "not
 * checked" when the read failed. A failed read is never shown as zero: "no
 * open alerts" is a claim, and we only make it when the API said so.
 *
 * Plan trouble (past due, cancelling, ended) is read the same way and shown as
 * a notice under the bar, because it changes what the workspace can do. A
 * failed read shows nothing: failure to ask is not evidence of trouble.
 */

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { clsx } from "clsx";
import { opsCall } from "@/lib/ops-client";
import { listNotifications } from "@/lib/notifications-client";
import type { AlertEventRow, PageEnvelope, ResolvedEntitlements } from "@/lib/types";
import { Notice } from "@/components/ui/notice";
import { Button } from "@/components/ui/button";
import { Bell, Tray } from "@/components/ui/icons";

type Reading = { state: "pending" } | { state: "failed" } | { state: "ok"; n: number; more?: boolean };

function useReadings(organizationId: string) {
  const [alerts, setAlerts] = useState<Reading>({ state: "pending" });
  const [unread, setUnread] = useState<Reading>({ state: "pending" });

  const read = useCallback(async () => {
    const [a, n] = await Promise.all([
      opsCall<PageEnvelope<AlertEventRow>>(`/api/workspaces/${organizationId}/alerts?limit=50`),
      listNotifications({ unreadOnly: true, limit: 1 }),
    ]);
    setAlerts(
      a.ok
        ? { state: "ok", n: a.data.items.filter((e) => !e.acknowledgedAt && !e.resolvedAt).length, more: a.data.hasMore }
        : { state: "failed" },
    );
    setUnread(n.ok ? { state: "ok", n: n.data.unread } : { state: "failed" });
  }, [organizationId]);

  useEffect(() => {
    void read();
    const timer = setInterval(() => void read(), 60_000);
    const onFocus = () => void read();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [read]);

  return { alerts, unread };
}

export function Watch({ organizationId }: { organizationId: string }) {
  const { alerts, unread } = useReadings(organizationId);
  return (
    <div className="flex shrink-0 items-center" role="group" aria-label="Watch">
      <WatchItem
        href="/alerts"
        reading={alerts}
        noun={(n) => `open alert${n === 1 ? "" : "s"}`}
        none="No open alerts"
        mark="alert"
        testId="watch-alerts"
      />
      <span aria-hidden className="mx-1 h-4 w-px bg-rule" />
      <WatchItem
        href="/notifications"
        reading={unread}
        noun={() => "unread"}
        none="Inbox clear"
        mark="unread"
        testId="watch-unread"
      />
    </div>
  );
}

function WatchItem({
  href,
  reading,
  noun,
  none,
  mark,
  testId,
}: {
  href: string;
  reading: Reading;
  noun: (n: number) => string;
  none: string;
  mark: "alert" | "unread";
  testId: string;
}) {
  const live = reading.state === "ok" && reading.n > 0;
  const count = reading.state === "ok" ? `${reading.n}${reading.more ? "+" : ""}` : "";
  const label =
    reading.state === "pending"
      ? "Checking…"
      : reading.state === "failed"
        ? "Not checked"
        : reading.n === 0
          ? none
          : `${count} ${noun(reading.n)}`;
  // The link's whole name, said the same at every width: which page it opens,
  // then the reading. A failed read says it is unknown, never zero.
  const page = mark === "alert" ? "Alerts" : "Notifications";
  const spoken =
    reading.state === "failed"
      ? `${page}: not checked, the count could not be read just now`
      : reading.state === "pending"
        ? `${page}: checking`
        : `${page}: ${reading.n === 0 ? none.toLowerCase() : label}`;
  // Alerts is the workspace's bell; Notifications is your own inbox.
  const Icon = mark === "alert" ? Bell : Tray;
  return (
    <Link
      href={href}
      data-testid={testId}
      data-state={reading.state}
      data-count={reading.state === "ok" ? reading.n : undefined}
      aria-label={spoken}
      title={reading.state === "failed" ? "This could not be read just now. It is unknown, not zero." : spoken}
      className={clsx(
        "relative flex h-9 items-center gap-1.5 whitespace-nowrap rounded-full text-meta font-semibold hover:bg-paper-3",
        // A 36px round target on phones; a labelled pill from lg.
        "w-9 justify-center lg:w-auto lg:justify-start lg:px-2.5",
        live ? "text-fg" : "text-fg-3",
      )}
    >
      <Icon size={16} className="shrink-0" />
      {/* From lg: the words, as before. */}
      <span aria-hidden className="tnum hidden lg:inline">
        {label}
      </span>
      {/* Below lg: a badge only when there is a count to show, or a hollow
          mark when the read failed. Clear and pending show the icon alone. */}
      {live ? (
        <span
          aria-hidden
          className={clsx(
            "tnum absolute -right-0.5 -top-0.5 grid h-[17px] min-w-[17px] place-items-center rounded-full px-1 text-[10.5px] font-bold ring-2 ring-paper lg:hidden",
            // An open alert waits for a person: amber, not red. Unread is yours: the accent.
            mark === "alert" ? "bg-warn-mark text-fg" : "bg-act text-act-ink",
          )}
        >
          {reading.n > 99 ? "99+" : count}
        </span>
      ) : reading.state === "failed" ? (
        <span aria-hidden className="absolute right-0.5 top-0.5 block size-2 rounded-full border border-void bg-paper lg:hidden" />
      ) : null}
    </Link>
  );
}

const TROUBLE: Partial<Record<ResolvedEntitlements["status"], string>> = {
  PAST_DUE: "Payment for this workspace is past due.",
  CANCELLED: "This workspace's subscription has been cancelled.",
  EXPIRED: "This workspace's subscription has ended.",
};

/** Where a dismissed plan notice is remembered, per workspace, in this browser. */
const dismissKey = (organizationId: string) => `dh.plan-watch.dismissed.${organizationId}`;

/** A plan condition that changes what the workspace can do, or nothing. */
export function PlanWatch({ organizationId }: { organizationId: string }) {
  const [ent, setEnt] = useState<ResolvedEntitlements | null>(null);
  const [dismissed, setDismissed] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    try {
      setDismissed(window.localStorage.getItem(dismissKey(organizationId)));
    } catch {
      // Storage refused (private mode): the notice simply stays dismissible per visit.
    }
    void opsCall<ResolvedEntitlements>(`/api/workspaces/${organizationId}/entitlements`).then((r) => {
      if (live && r.ok) setEnt(r.data);
    });
    return () => {
      live = false;
    };
  }, [organizationId]);

  if (!ent) return null;
  const trouble = TROUBLE[ent.status];
  const ending = !trouble && ent.cancelAtPeriodEnd && ent.currentPeriodEnd;
  if (!trouble && !ending) return null;
  // Red is for a payment that failed. A subscription that was cancelled or
  // ran out (a refund, a cancel that took effect) is a state to act on, not
  // a failure: the workspace keeps working on the free plan.
  const failed = ent.status === "PAST_DUE";
  // A cancelled, ended or ending subscription is news once: the workspace keeps
  // working, so the notice can be put away. It is remembered against this exact
  // condition, so a later cancellation or a new end date shows again. A failed
  // payment is never dismissible: it stays until the payment is fixed.
  const fingerprint = `${ent.status}:${ent.cancelAtPeriodEnd ? "ending" : ""}:${ent.currentPeriodEnd ?? ""}`;
  if (!failed && dismissed === fingerprint) return null;
  function dismiss() {
    setDismissed(fingerprint);
    try {
      window.localStorage.setItem(dismissKey(organizationId), fingerprint);
    } catch {
      // Not remembered beyond this page; nothing else depends on it.
    }
  }

  return (
    <div className="border-b border-rule bg-paper px-4 py-2 sm:px-6 lg:px-8">
      <Notice
        tone={failed ? "fail" : "warn"}
        testId="plan-watch"
        title={
          trouble ??
          `The ${ent.label} plan ends on ${new Date(ent.currentPeriodEnd as string).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })}.`
        }
        action={
          <>
            <Link href="/billing" className="link text-ui font-semibold">
              Review billing
            </Link>
            {failed ? null : (
              <Button variant="ghost" size="sm" onClick={dismiss} data-testid="plan-watch-dismiss" aria-label="Dismiss this notice">
                Dismiss
              </Button>
            )}
          </>
        }
      >
        {trouble
          ? "Billing shows the detail and what resolves it."
          : "It is set to cancel at the end of the current period."}
      </Notice>
    </div>
  );
}
