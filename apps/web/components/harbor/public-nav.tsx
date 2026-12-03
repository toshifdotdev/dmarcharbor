"use client";

/**
 * public-nav.tsx — the two menus in the public header (public-frame.tsx).
 *
 * Free tools: from 900px a dropdown in the section nav, with a link to each
 * tool and one to the index. Below 900px the section nav is hidden, so the
 * same links sit in one Menu button beside Start free, with Sign in at the
 * end, which the header itself drops below 440px to make room.
 *
 * Both are the product's menu (components/ui/menu.tsx): Radix supplies the
 * behaviour (opens on click or tap, arrow keys and type-ahead, Escape, outside
 * click, focus back on the trigger). The items are real links, so they can be
 * opened in a new tab like any other link on the page. The tool list comes from
 * lib/tools.ts through the header, trimmed to what a link needs.
 */

import * as M from "@radix-ui/react-dropdown-menu";
import Link from "next/link";
import { clsx } from "clsx";
import { ChevronDown, Menu } from "@/components/ui/icons";
import { MenuContent, MenuLabel, MenuRoot, MenuSeparator, MenuTrigger } from "@/components/ui/menu";

export interface NavTool {
  path: string;
  name: string;
  kind: string;
}

export interface NavLink {
  href: string;
  label: string;
  current: boolean;
}

/** The menu's item look, on a link. */
const linkItem =
  "flex cursor-pointer select-none items-baseline gap-2 rounded-ctl px-2.5 py-2 no-underline outline-none " +
  "data-[highlighted]:bg-paper-3";

function ToolItems({ tools, currentPath }: { tools: NavTool[]; currentPath?: string }) {
  return (
    <>
      {tools.map((tool) => (
        <M.Item key={tool.path} asChild>
          <Link href={tool.path} className={clsx(linkItem, "text-fg")} aria-current={currentPath === tool.path ? "page" : undefined}>
            <span className="shrink-0 font-semibold">{tool.name}</span>
            <span className="min-w-0 truncate text-meta text-fg-3">{tool.kind}</span>
          </Link>
        </M.Item>
      ))}
      <MenuSeparator />
      <M.Item asChild>
        <Link href="/tools" className={clsx(linkItem, "font-semibold text-act")} aria-current={currentPath === "/tools" ? "page" : undefined}>
          View all free tools
        </Link>
      </M.Item>
    </>
  );
}

/** Free tools in the section nav, from 900px. */
export function ToolsMenu({ tools, current, className }: { tools: NavTool[]; current: boolean; className: string }) {
  return (
    <MenuRoot modal={false}>
      <MenuTrigger
        data-testid="nav-tools"
        data-current={current ? "" : undefined}
        className={clsx("group inline-flex items-center gap-1 rounded-sm data-[state=open]:text-fg", className)}
      >
        Free tools
        <ChevronDown size={14} className="mt-px transition-transform duration-150 group-data-[state=open]:rotate-180" />
      </MenuTrigger>
      <MenuContent align="start" className="w-[340px] max-w-[calc(100vw-16px)]" data-testid="nav-tools-menu">
        <ToolItems tools={tools} />
      </MenuContent>
    </MenuRoot>
  );
}

/** Every section link, Free tools with its tools, below 900px. */
export function PublicMobileMenu({ links, tools }: { links: NavLink[]; tools: NavTool[] }) {
  return (
    <MenuRoot modal={false}>
      <MenuTrigger
        data-testid="nav-mobile"
        aria-label="Menu"
        className="inline-flex size-10 shrink-0 items-center justify-center rounded-full text-fg transition-colors duration-100 hover:bg-fg/[0.06] data-[state=open]:bg-fg/[0.06] min-[900px]:hidden"
      >
        <Menu size={18} />
      </MenuTrigger>
      <MenuContent align="end" className="w-[320px] max-w-[calc(100vw-16px)]" data-testid="nav-mobile-menu">
        {links.map((link) =>
          link.href === "/tools" ? (
            <M.Group key={link.href}>
              <MenuSeparator />
              <MenuLabel>Free tools</MenuLabel>
              <ToolItems tools={tools} />
              <MenuSeparator />
            </M.Group>
          ) : (
            <M.Item key={link.href} asChild>
              <Link href={link.href} className={clsx(linkItem, "font-semibold text-fg")} aria-current={link.current ? "page" : undefined}>
                {link.label}
              </Link>
            </M.Item>
          ),
        )}
        <MenuSeparator />
        <M.Item asChild>
          <Link href="/sign-in" className={clsx(linkItem, "font-semibold text-fg")}>
            Sign in
          </Link>
        </M.Item>
      </MenuContent>
    </MenuRoot>
  );
}
