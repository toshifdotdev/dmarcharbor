"use client";

/**
 * domain-nav.tsx — the domain page's own sections, and the one way of jumping
 * to an evidence tab.
 *
 * Five destinations on one page: Overview (the top), Senders, Policy (the
 * ladder), DNS & setup and Reports. Overview and Policy are plain fragment
 * links to ids on the page. The other three open a tab in the Evidence tabs
 * below, through `jumpToEvidence`, which "Review failed senders" uses too.
 *
 * Why a jump needs code. Tabs selects a tab from the URL hash on hashchange,
 * but the browser scrolls before that switch lands, while the previous panel
 * is still in the page; a short panel leaves the page too short to reach the
 * tables, and the scroll stops early. And a hash that already matches fires no
 * hashchange at all, although the tab it names may no longer be selected (a
 * tab chosen with `?tab=`, or after Back). So the jump sets the hash, waits
 * until the intended tab is actually selected, and only then scrolls the
 * tables below the sticky header and moves focus to that tab. A newer jump
 * cancels one still waiting.
 *
 * The tab buttons are found by the id pattern Tabs gives them
 * (`<base>-tab-<id>`, components/ui/tabs.tsx) inside `[data-domain-evidence]`.
 */

import { useEffect, useRef, useState, type MouseEvent, type ReactNode } from "react";
import { clsx } from "clsx";

export type EvidenceTab = "senders" | "setup" | "reports";
const EVIDENCE_TABS: readonly string[] = ["senders", "setup", "reports"];
export function isEvidenceTab(id: string): id is EvidenceTab {
  return EVIDENCE_TABS.includes(id);
}
type Section = "overview" | "senders" | "policy" | "setup" | "reports";

/** Which destination each evidence tab belongs to. */
const TAB_SECTION: Record<string, Section> = {
  senders: "senders",
  sources: "senders",
  subdomains: "senders",
  mailbox: "reports",
  reports: "reports",
  tls: "reports",
  scans: "setup",
  setup: "setup",
};

const ITEMS: Array<{ id: Section; label: string }> = [
  { id: "overview", label: "Overview" },
  { id: "senders", label: "Senders" },
  { id: "policy", label: "Policy" },
  { id: "setup", label: "DNS & setup" },
  { id: "reports", label: "Reports" },
];

/** Frames to wait for the tab to be selected: about half a second. */
const MAX_FRAMES = 30;

function evidenceRoot(): HTMLElement | null {
  return document.querySelector<HTMLElement>("[data-domain-evidence]");
}

function tabButton(tab: string): HTMLElement | null {
  return evidenceRoot()?.querySelector<HTMLElement>(`[role="tab"][id$="-tab-${tab}"]`) ?? null;
}

function selectedTab(): string | null {
  const id = evidenceRoot()?.querySelector('[role="tab"][aria-selected="true"]')?.id ?? "";
  const at = id.lastIndexOf("-tab-");
  return at >= 0 ? id.slice(at + "-tab-".length) : null;
}

let pendingJump = 0;
let pendingFrame = 0;

/**
 * Open one evidence tab and bring it into view. Returns at once; the scroll
 * and focus follow when the tab is selected.
 */
export function jumpToEvidence(tab: EvidenceTab): void {
  const token = ++pendingJump;
  cancelAnimationFrame(pendingFrame);

  if (window.location.hash !== `#${tab}`) {
    // Pushes a history entry and fires hashchange, which Tabs selects from.
    window.location.hash = tab;
  } else if (selectedTab() !== tab) {
    // The hash already names it, so no hashchange will come: select it the
    // way a person would. Tabs keeps the hash as it is.
    tabButton(tab)?.click();
  }

  let frames = 0;
  const land = () => {
    if (token !== pendingJump) return;
    if (selectedTab() !== tab) {
      frames += 1;
      if (frames === MAX_FRAMES) tabButton(tab)?.click();
      if (frames > MAX_FRAMES * 2) return;
      pendingFrame = requestAnimationFrame(land);
      return;
    }
    // The selected panel is in the layout from the same commit as
    // aria-selected, so the page is its final height here.
    evidenceRoot()?.scrollIntoView({ block: "start" });
    tabButton(tab)?.focus({ preventScroll: true });
  };
  pendingFrame = requestAnimationFrame(land);
}

/** A modified click opens the link the browser's own way (new tab, window). */
function plainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}

/** A link that jumps to one evidence tab. */
export function EvidenceLink({
  tab,
  className,
  children,
  ...rest
}: {
  tab: EvidenceTab;
  className?: string;
  children: ReactNode;
  "data-testid"?: string;
  "aria-current"?: "location" | undefined;
}) {
  return (
    <a
      href={`#${tab}`}
      className={className}
      onClick={(event) => {
        if (!plainClick(event)) return;
        event.preventDefault();
        jumpToEvidence(tab);
      }}
      {...rest}
    >
      {children}
    </a>
  );
}

function sectionFromHash(hash: string): Section | null {
  const id = hash.replace(/^#/, "");
  if (id === "overview" || id === "policy") return id;
  return TAB_SECTION[id] ?? null;
}

/** The row of destinations under the domain header. */
export function DomainNav() {
  const [current, setCurrent] = useState<Section>("overview");
  const rowRef = useRef<HTMLUListElement>(null);

  useEffect(() => {
    // On arrival: the hash if it names a destination; else a tab chosen by
    // `?tab=` (anything but the first tab); else the top of the page.
    const first = evidenceRoot()?.querySelector('[role="tab"]')?.id ?? "";
    const chosen = selectedTab();
    setCurrent(
      sectionFromHash(window.location.hash) ??
        (chosen && !first.endsWith(`-tab-${chosen}`) ? (TAB_SECTION[chosen] ?? "overview") : "overview"),
    );

    // A nav link pressed before the page has hydrated is a plain anchor: it
    // sets #reports or #setup and nothing else. The browser cannot scroll to
    // either (only #senders is an id on the page) and Tabs only selects the
    // tab, so the tables stayed far below with focus on the link. Finish that
    // landing the way a jump does. Limited to the nav's own targets, so other
    // arrivals (#tls, #sources, ?tab=) behave as they always have.
    const arrived = window.location.hash.slice(1);
    if (isEvidenceTab(arrived)) jumpToEvidence(arrived);

    const onHash = () => setCurrent(sectionFromHash(window.location.hash) ?? "overview");
    window.addEventListener("hashchange", onHash);

    // A tab chosen by click or arrow key changes the hash with replaceState,
    // which fires no event: follow the selected tab itself.
    const root = evidenceRoot();
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        const el = record.target as HTMLElement;
        if (el.getAttribute("role") === "tab" && el.getAttribute("aria-selected") === "true") {
          const id = el.id.slice(el.id.lastIndexOf("-tab-") + "-tab-".length);
          if (TAB_SECTION[id]) setCurrent(TAB_SECTION[id]);
        }
      }
    });
    if (root) observer.observe(root, { subtree: true, attributes: true, attributeFilter: ["aria-selected"] });
    return () => {
      window.removeEventListener("hashchange", onHash);
      observer.disconnect();
    };
  }, []);

  // On a phone the row scrolls inside itself: keep the current one in view,
  // without moving the page (scrollIntoView would scroll it vertically too).
  useEffect(() => {
    const row = rowRef.current;
    const link = row?.querySelector<HTMLElement>('[aria-current="location"]');
    if (!row || !link) return;
    const left = link.offsetLeft - row.offsetLeft;
    if (left < row.scrollLeft || left + link.offsetWidth > row.scrollLeft + row.clientWidth) {
      row.scrollLeft = Math.max(0, left - 16);
    }
  }, [current]);

  const linkClass = (on: boolean) =>
    clsx(
      "relative flex h-10 items-center whitespace-nowrap px-2.5 text-ui font-semibold transition-colors duration-100",
      on ? "text-fg" : "text-fg-3 hover:text-fg",
      on && "after:absolute after:inset-x-2.5 after:-bottom-px after:h-[3px] after:rounded-full after:bg-act",
    );

  return (
    <nav aria-label="Domain sections" data-testid="domain-nav" className="border-b border-rule">
      <ul
        ref={rowRef}
        className="-mx-2.5 flex items-stretch overflow-x-auto [scrollbar-width:none] max-md:[mask-image:linear-gradient(to_right,black_82%,transparent)]"
      >
        {ITEMS.map((item) => {
          const on = item.id === current;
          return (
            <li key={item.id} className="shrink-0">
              {item.id === "overview" || item.id === "policy" ? (
                <a
                  href={`#${item.id}`}
                  aria-current={on ? "location" : undefined}
                  className={linkClass(on)}
                  data-testid={`domain-nav-${item.id}`}
                >
                  {item.label}
                </a>
              ) : (
                <EvidenceLink
                  tab={item.id}
                  aria-current={on ? "location" : undefined}
                  className={linkClass(on)}
                  data-testid={`domain-nav-${item.id}`}
                >
                  {item.label}
                </EvidenceLink>
              )}
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
