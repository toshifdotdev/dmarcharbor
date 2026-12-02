"use client";

/**
 * section-nav.tsx — the work areas: a sidebar from lg, a Menu sheet below it.
 *
 * Ordered by how often an operator goes there in a day: watching first
 * (Portfolio, Clients, Alerts), then what goes out (Prospects, Digests,
 * Notifications), then running the workspace (Settings, Billing). A hairline
 * separates the three groups.
 *
 * One list, two forms:
 * - From lg, a sidebar down the left edge (SectionRail), below the bar. It
 *   shows icons and names by default. The control at its top collapses it to
 *   icons only; then each icon keeps its name as the link's accessible name,
 *   and the name appears beside it on hover or keyboard focus. The choice is
 *   kept in a cookie (rail-cookie.ts) so the server draws the width the person
 *   last chose. The list scrolls inside the sidebar in a short window.
 * - Below lg, a Menu button in the shell's second row with the current area
 *   beside it (SectionMenu). It opens the same list in the left sheet, a
 *   native modal dialog: Escape closes it, focus returns to Menu, and choosing
 *   a destination closes it.
 *
 * The current area has aria-current="page", an accent icon and a light accent
 * fill: you are here. Domain detail and setup belong to the area they are
 * reached from, so the mark stays on Portfolio or Clients inside one; the
 * domain's own sections are the row under its header (domain-nav.tsx).
 */

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useId, useRef, useState, type ComponentType, type SVGProps } from "react";
import { clsx } from "clsx";
import { Dialog } from "@/components/ui/dialog";
import { Bell, Board, Card, Envelope, Menu, PanelLeft, People, Sliders, Target, Tray } from "@/components/ui/icons";
import { RAIL_COOKIE } from "./rail-cookie";

type Icon = ComponentType<SVGProps<SVGSVGElement> & { size?: number }>;
type Item = { href: string; label: string; icon: Icon; match: (p: string) => boolean };

const WATCH: Item[] = [
  { href: "/", label: "Portfolio", icon: Board, match: (p) => p === "/" || p.startsWith("/domains/") },
  { href: "/clients", label: "Clients", icon: People, match: (p) => p.startsWith("/clients") || p.startsWith("/onboarding/") },
  { href: "/alerts", label: "Alerts", icon: Bell, match: (p) => p.startsWith("/alerts") },
];
const OUTWARD: Item[] = [
  { href: "/prospects", label: "Prospects", icon: Target, match: (p) => p.startsWith("/prospects") },
  { href: "/digests", label: "Digests", icon: Envelope, match: (p) => p.startsWith("/digests") },
  { href: "/notifications", label: "Notifications", icon: Tray, match: (p) => p.startsWith("/notifications") },
];
const RUN: Item[] = [
  { href: "/settings", label: "Settings", icon: Sliders, match: (p) => p.startsWith("/settings") },
  { href: "/billing", label: "Billing", icon: Card, match: (p) => p.startsWith("/billing") },
];
const GROUPS = [WATCH, OUTWARD, RUN];

function currentItem(pathname: string): Item | null {
  return GROUPS.flat().find((item) => item.match(pathname)) ?? null;
}

/** The current area's fill: the accent, lightly, so a tenant's colour carries. */
const ACTIVE_FILL = "bg-[color-mix(in_oklab,var(--color-act)_10%,transparent)]";

/** A name shown beside a compact control, on hover or keyboard focus. */
type Tip = { label: string; top: number } | null;

function Items({
  pathname,
  compact,
  onNavigate,
  onTip,
}: {
  pathname: string;
  compact: boolean;
  onNavigate?: () => void;
  onTip?: (el: HTMLElement | null, label: string) => void;
}) {
  return (
    <div className="flex flex-col">
      {GROUPS.map((items, g) => (
        <ul key={g} className={clsx("flex flex-col gap-0.5 py-2", g > 0 && "border-t border-rule")}>
          {items.map((item) => {
            const on = item.match(pathname);
            const Glyph = item.icon;
            const tip = compact && onTip
              ? {
                  onMouseEnter: (e: React.MouseEvent<HTMLElement>) => onTip(e.currentTarget, item.label),
                  onMouseLeave: () => onTip(null, item.label),
                  onFocus: (e: React.FocusEvent<HTMLElement>) => {
                    if (e.currentTarget.matches(":focus-visible")) onTip(e.currentTarget, item.label);
                  },
                  onBlur: () => onTip(null, item.label),
                }
              : {};
            return (
              <li key={item.href}>
                <Link
                  href={item.href}
                  aria-current={on ? "page" : undefined}
                  onClick={onNavigate}
                  {...tip}
                  className={clsx(
                    "flex h-9 items-center gap-3 rounded-lg text-ui font-semibold transition-colors duration-100",
                    compact ? "mx-auto w-10 justify-center" : "px-3",
                    on ? clsx(ACTIVE_FILL, "text-fg") : "text-fg-2 hover:bg-paper-3 hover:text-fg",
                  )}
                >
                  <Glyph size={16} className={clsx("shrink-0", on ? "text-act" : "text-fg-3")} />
                  <span className={compact ? "sr-only" : "truncate"}>{item.label}</span>
                </Link>
              </li>
            );
          })}
        </ul>
      ))}
    </div>
  );
}

/** From lg: the sidebar down the left edge, below the bar. */
export function SectionRail({ initialCollapsed }: { initialCollapsed: boolean }) {
  const pathname = usePathname() ?? "/";
  const [collapsed, setCollapsed] = useState(initialCollapsed);
  const [tip, setTip] = useState<Tip>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const navId = useId();

  function toggle() {
    const next = !collapsed;
    setCollapsed(next);
    setTip(null);
    document.cookie = `${RAIL_COOKIE}=${next ? "collapsed" : "expanded"}; path=/; max-age=31536000; samesite=lax`;
  }

  // The name is drawn by the sidebar itself, not inside the list: the list
  // scrolls in a short window, and a scrolling box would clip it.
  function showTip(el: HTMLElement | null, label: string) {
    const root = rootRef.current;
    if (!el || !root) {
      setTip((current) => (current?.label === label ? null : current));
      return;
    }
    const r = el.getBoundingClientRect();
    setTip({ label, top: Math.round(r.top - root.getBoundingClientRect().top + r.height / 2) });
  }

  const toggleLabel = collapsed ? "Expand sidebar" : "Collapse sidebar";

  return (
    <div
      ref={rootRef}
      data-testid="section-rail"
      data-collapsed={collapsed ? "true" : "false"}
      className={clsx(
        "sticky top-[53px] z-20 hidden h-[calc(100dvh-53px)] shrink-0 flex-col border-r border-rule bg-paper lg:flex",
        collapsed ? "w-14" : "w-52",
      )}
    >
      <div className={clsx("flex shrink-0 items-center border-b border-rule py-2", collapsed ? "justify-center" : "px-2")}>
        <button
          type="button"
          onClick={toggle}
          aria-expanded={!collapsed}
          aria-controls={navId}
          aria-label={toggleLabel}
          data-testid="section-rail-toggle"
          onMouseEnter={(e) => collapsed && showTip(e.currentTarget, toggleLabel)}
          onMouseLeave={() => showTip(null, toggleLabel)}
          onFocus={(e) => collapsed && e.currentTarget.matches(":focus-visible") && showTip(e.currentTarget, toggleLabel)}
          onBlur={() => showTip(null, toggleLabel)}
          className={clsx(
            "flex h-9 items-center gap-3 rounded-lg text-ui font-semibold text-fg-3 transition-colors duration-100 hover:bg-paper-3 hover:text-fg",
            collapsed ? "w-10 justify-center" : "w-full px-3",
          )}
        >
          <PanelLeft size={16} className="shrink-0" />
          {collapsed ? null : <span aria-hidden>Collapse</span>}
        </button>
      </div>

      <nav id={navId} aria-label="Sections" onScroll={() => setTip(null)} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 [scrollbar-width:thin]">
        <Items pathname={pathname} compact={collapsed} onTip={showTip} />
      </nav>

      {collapsed && tip ? (
        <span
          aria-hidden
          data-testid="section-rail-tip"
          style={{ top: tip.top }}
          className="pointer-events-none absolute left-[calc(100%+6px)] z-30 -translate-y-1/2 whitespace-nowrap rounded-full border border-rule bg-paper px-2.5 py-1 text-ui font-semibold text-fg shadow-float"
        >
          {tip.label}
        </span>
      ) : null}
    </div>
  );
}

/** Below lg: Menu, the area you are in, and the sheet it opens. */
export function SectionMenu() {
  const pathname = usePathname() ?? "/";
  const [open, setOpen] = useState(false);
  const current = currentItem(pathname);
  const Current = current?.icon;

  // A route change closes the sheet, whichever way it happened.
  useEffect(() => setOpen(false), [pathname]);

  return (
    <div className="flex h-10 items-center gap-3 lg:hidden">
      <button
        type="button"
        onClick={() => setOpen(true)}
        aria-haspopup="dialog"
        aria-expanded={open}
        data-testid="section-menu-button"
        className="-ml-2 inline-flex h-8 items-center gap-1.5 rounded-full px-2 text-ui font-semibold text-fg transition-colors duration-100 hover:bg-paper-3"
      >
        <Menu size={16} />
        Menu
      </button>
      {current && Current ? (
        <span className="flex items-center gap-2 text-ui font-semibold text-fg" data-testid="section-current">
          <Current size={16} className="text-act" />
          <span>
            <span className="sr-only">Section: </span>
            {current.label}
          </span>
        </span>
      ) : null}
      <Dialog open={open} onClose={() => setOpen(false)} title="Sections" variant="sheet" testId="section-menu">
        <nav aria-label="Sections">
          <Items pathname={pathname} compact={false} onNavigate={() => setOpen(false)} />
        </nav>
      </Dialog>
    </div>
  );
}
