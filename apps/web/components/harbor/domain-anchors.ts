/**
 * domain-anchors.ts — where a jump on the domain page lands.
 *
 * A plain module, not part of domain-nav.tsx: a value exported from a
 * "use client" file reaches a server component as a client reference, not as
 * the string, so the page would render a function into its class names.
 *
 * Below the sticky app header: 122px under lg (bar, Menu row, trail line),
 * 53px from lg, where the sections are the rail and the bar is one row.
 * Plus breathing room.
 */
export const DOMAIN_ANCHOR_OFFSET = "scroll-mt-[136px] lg:scroll-mt-[68px]";
