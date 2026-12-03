/**
 * campaign.ts — outreach campaigns the sign-up funnel recognises, and the one
 * call that reports a funnel step (apps/api services/campaign-funnel.service.ts
 * keeps the same allowlists and checks every value again).
 *
 * The outreach email links every recipient in a batch to one shared, tagged
 * URL. A campaign is recognised only when all three tags match an entry here;
 * any other tag, or none, is ignored and nothing is reported. The campaign is
 * then carried by its id alone (`?campaign=founding_msp`) through Start free
 * to /sign-up and the sign-up return URL. Nothing is stored in the browser:
 * no cookie and no local storage, so a visitor who leaves the landing page and
 * comes back later is not recognised.
 */

export interface Campaign {
  id: "founding_msp";
  utm: { source: string; medium: string; campaign: string };
}

export const CAMPAIGNS: readonly Campaign[] = [
  { id: "founding_msp", utm: { source: "cold_email", medium: "outreach", campaign: "founding_msp" } },
];

export type CampaignId = Campaign["id"];

/** The parameter that carries a recognised campaign from Start free to /sign-up. */
export const CAMPAIGN_PARAM = "campaign";

export type FunnelStep = "landing_viewed" | "start_clicked" | "signup_viewed" | "signup_attempted";
export type FunnelMethod = "email" | "google" | "microsoft";

/** The campaign a landing URL's UTM tags name, when all three match an entry. */
export function campaignFromUtm(search: URLSearchParams): CampaignId | null {
  const found = CAMPAIGNS.find(
    (c) =>
      search.get("utm_source") === c.utm.source &&
      search.get("utm_medium") === c.utm.medium &&
      search.get("utm_campaign") === c.utm.campaign,
  );
  return found?.id ?? null;
}

/** An allowlisted campaign id from `?campaign=`, or null. */
export function parseCampaign(value: unknown): CampaignId | null {
  return typeof value === "string" && CAMPAIGNS.some((c) => c.id === value) ? (value as CampaignId) : null;
}

/** `path` with the campaign added as `?campaign=`, or unchanged without one. */
export function withCampaign(path: string, campaign: CampaignId | null): string {
  if (!campaign) return path;
  return `${path}${path.includes("?") ? "&" : "?"}${CAMPAIGN_PARAM}=${campaign}`;
}

/**
 * Reports one step. Fire and forget: `keepalive` lets it finish when the page
 * navigates away (a Start free click), and a failure is never the visitor's
 * problem. Sends the step's names only.
 */
export function reportFunnelStep(
  campaign: CampaignId,
  step: FunnelStep,
  extra: { method?: FunnelMethod; detail?: "valid" | "invalid" } = {},
): void {
  try {
    void fetch("/api/funnel", {
      method: "POST",
      headers: { "content-type": "application/json" },
      credentials: "same-origin",
      keepalive: true,
      body: JSON.stringify({ campaign, step, ...extra }),
    }).catch(() => undefined);
  } catch {
    /* counting must never break the page */
  }
}
