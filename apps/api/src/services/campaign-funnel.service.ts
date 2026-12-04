import { prisma } from '../database/prisma.js';

/**
 * First-party, cookieless counts for an outreach campaign's sign-up funnel.
 *
 * The outreach email links every recipient in a batch to the same tagged URL
 * (/dmarc-for-msps?utm_source=cold_email&utm_medium=outreach&utm_campaign=founding_msp).
 * The web app recognises the campaign there (apps/web/lib/campaign.ts), carries
 * it as `?campaign=founding_msp` through Start free to /sign-up, and reports
 * four steps to POST /api/funnel: the tagged landing page viewed, Start free
 * clicked, the sign-up page viewed, and a sign-up attempted. The fifth, account
 * created, is counted here on the server, from Better Auth's user-insert hook,
 * so it happens once per account that was really created.
 *
 * These are event counts, not people: a repeat visit or a reload counts again.
 * What is stored is a daily count per campaign, step, method and detail, and
 * nothing else. No cookie, no visitor id, no email address, form content, IP
 * or URL. Every value is checked against the allowlists below, so a caller can
 * add to a count but cannot write a string of its choosing.
 *
 * Counting never fails a request. A database error is logged and dropped,
 * because a lost count is worth less than a refused sign-up.
 */

export const FUNNEL_CAMPAIGNS = ['founding_msp'] as const;
export type FunnelCampaign = (typeof FUNNEL_CAMPAIGNS)[number];

export const FUNNEL_STEPS = ['landing_viewed', 'start_clicked', 'signup_viewed', 'signup_attempted', 'account_created'] as const;
export type FunnelStep = (typeof FUNNEL_STEPS)[number];

/** The steps a browser may report. Account creation is the server's to count. */
export const CLIENT_FUNNEL_STEPS: readonly FunnelStep[] = ['landing_viewed', 'start_clicked', 'signup_viewed', 'signup_attempted'];

export const FUNNEL_METHODS = ['email', 'google', 'microsoft', 'none'] as const;
export type FunnelMethod = (typeof FUNNEL_METHODS)[number];

export const FUNNEL_DETAILS = ['valid', 'invalid', 'none'] as const;
export type FunnelDetail = (typeof FUNNEL_DETAILS)[number];

/** The query parameter the web app carries the campaign in, on /sign-up and the sign-up return URL. */
export const CAMPAIGN_PARAM = 'campaign';

const isOneOf = <T extends string>(list: readonly T[], value: unknown): value is T =>
  typeof value === 'string' && (list as readonly string[]).includes(value);

export const isFunnelCampaign = (value: unknown): value is FunnelCampaign => isOneOf(FUNNEL_CAMPAIGNS, value);

export interface FunnelEvent {
  campaign: FunnelCampaign;
  step: FunnelStep;
  method: FunnelMethod;
  detail: FunnelDetail;
}

/**
 * A browser's report, checked. Null for anything outside the allowlists, a
 * server-only step, or a method or detail the step does not take.
 */
export function parseClientFunnelEvent(body: unknown): FunnelEvent | null {
  if (!body || typeof body !== 'object') return null;
  const { campaign, step, method = 'none', detail = 'none' } = body as Record<string, unknown>;
  if (!isFunnelCampaign(campaign) || !isOneOf(CLIENT_FUNNEL_STEPS, step)) return null;
  if (!isOneOf(FUNNEL_METHODS, method) || !isOneOf(FUNNEL_DETAILS, detail)) return null;
  if (step === 'signup_attempted') {
    // Every attempt names how: email, or the provider button pressed.
    if (method === 'none') return null;
    // Only an email attempt has a form for the browser to check.
    if ((method === 'email') !== (detail !== 'none')) return null;
  } else if (method !== 'none' || detail !== 'none') {
    return null;
  }
  return { campaign, step, method, detail };
}

/** Adds one to the day's count. Never throws. */
export async function countFunnelStep(event: FunnelEvent, now = new Date()): Promise<void> {
  const day = now.toISOString().slice(0, 10);
  try {
    // One statement, so two counts arriving together both land.
    await prisma.$executeRaw`
      INSERT INTO "campaign_funnel_counts" ("day", "campaign", "step", "method", "detail", "count")
      VALUES (${day}::date, ${event.campaign}, ${event.step}, ${event.method}, ${event.detail}, 1)
      ON CONFLICT ("day", "campaign", "step", "method", "detail")
      DO UPDATE SET "count" = "campaign_funnel_counts"."count" + 1`;
  } catch (error) {
    console.error(`[funnel] counting ${event.campaign}/${event.step} failed:`, error instanceof Error ? error.message : error);
  }
}

/** The allowlisted campaign named in a URL's `campaign` parameter, or null. Only the parameter is read. */
export function campaignFromUrl(url: unknown): FunnelCampaign | null {
  if (typeof url !== 'string' || url === '') return null;
  try {
    const value = new URL(url, 'http://localhost').searchParams.get(CAMPAIGN_PARAM);
    return isFunnelCampaign(value) ? value : null;
  } catch {
    return null;
  }
}

/** Better Auth's route templates for a sign-in through Google or Microsoft. */
const SOCIAL_PATHS = new Set(['/callback/:id', '/sign-in/social', '/oauth2/callback/:providerId']);

interface UserCreateContext {
  path?: string;
  body?: unknown;
  params?: Record<string, unknown>;
}

/**
 * Counts `account_created` for a user Better Auth has just inserted, when the
 * sign-up carried an allowlisted campaign. Called from `databaseHooks.user.create.after`,
 * which runs once per inserted user: a sign-up with an address that already has
 * an account inserts nothing and is not counted.
 *
 * The campaign rides the return URL the web app sent: `callbackURL` in the body
 * of /sign-up/email, or the same field kept in the OAuth state across the
 * provider redirect (`readOAuthCallbackUrl`). Only its `campaign` parameter is read.
 */
export async function countAccountCreated(
  context: UserCreateContext | null | undefined,
  readOAuthCallbackUrl: () => Promise<string | null>,
  now = new Date(),
): Promise<void> {
  // Server-side creation (tests, staff tools, seeds) has no request.
  if (!context) return;
  try {
    const path = context.path ?? '';
    let method: FunnelMethod;
    let callbackUrl: unknown;
    if (path === '/sign-up/email') {
      method = 'email';
      callbackUrl = (context.body as { callbackURL?: unknown } | undefined)?.callbackURL;
    } else if (SOCIAL_PATHS.has(path)) {
      const provider = context.params?.id ?? context.params?.providerId;
      if (!isOneOf(['google', 'microsoft'] as const, provider)) return;
      method = provider;
      callbackUrl = await readOAuthCallbackUrl();
    } else {
      return;
    }
    const campaign = campaignFromUrl(callbackUrl);
    if (!campaign) return;
    await countFunnelStep({ campaign, step: 'account_created', method, detail: 'none' }, now);
  } catch (error) {
    console.error('[funnel] counting an account failed:', error instanceof Error ? error.message : error);
  }
}
