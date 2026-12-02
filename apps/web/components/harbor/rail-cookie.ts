/**
 * rail-cookie.ts — the cookie that keeps the section rail's width.
 *
 * A plain module, shared by AppShell (server, reads it) and section-nav.tsx
 * (client, writes it). Exported from the "use client" file it would reach the
 * server as a client reference, not the string, and never match a cookie.
 */
export const RAIL_COOKIE = "hb-rail";
