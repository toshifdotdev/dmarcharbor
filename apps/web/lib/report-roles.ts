/**
 * report-roles.ts — who may change report-side things: alert rules, alert
 * acknowledgements and scheduled digests.
 *
 * Every one of those writes is `report:update` in the API (alert.routes.ts,
 * notification.routes.ts), held by owner, admin and analyst
 * (apps/api/src/auth/permissions.ts). A viewer reads only. An unknown role (the
 * roster did not load) offers the controls, as the rest of the console does:
 * the API still decides, and says so if it refuses.
 */
export const REPORT_WRITERS = "Owners, admins and analysts";

export function canUpdateReports(role: string | null): boolean {
  return role === null || role === "owner" || role === "admin" || role === "analyst";
}
