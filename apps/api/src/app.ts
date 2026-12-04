import { toNodeHandler } from 'better-auth/node';
import { authOptionsRouter } from './routes/auth.routes.js';
import cors from 'cors';
import express from 'express';
import { auth } from './auth/auth.config.js';
import { env } from './config/env.js';
import { alertRouter } from './routes/alert.routes.js';
import { onboardingRouter, publicReportRouter } from './routes/onboarding.routes.js';
import { scanRouter } from './routes/scan.routes.js';
import { funnelRouter } from './routes/funnel.routes.js';
import { clientRouter } from './routes/client.routes.js';
import { switchRouter } from './routes/switch.routes.js';
import { entitlementRouter } from './routes/entitlement.routes.js';
import { exportRouter } from './routes/export.routes.js';
import { erasureRouter } from './routes/erasure.routes.js';
import { apiV1Router } from './routes/api-v1.routes.js';
import { apiKeyRouter } from './routes/api-key.routes.js';
import { webhookRouter } from './routes/webhook.routes.js';
import { portalRouter } from './routes/portal.routes.js';
import { brandingRouter } from './routes/branding.routes.js';
import { reportInboxRouter } from './routes/report-inbox.routes.js';
import { slackRouter } from './routes/slack.routes.js';
import { teamsRouter } from './routes/teams.routes.js';
import { dnsAutomationRouter } from './routes/dns-automation.routes.js';
import { hostedDmarcRouter } from './routes/hosted-dmarc.routes.js';
import { managedSpfRouter } from './routes/managed-spf.routes.js';
import { hostedBimiRouter } from './routes/hosted-bimi.routes.js';
import { hostedBimiPublicRouter } from './routes/hosted-bimi-public.routes.js';
import { hostedMtaStsRouter } from './routes/hosted-mta-sts.routes.js';
import { hostedMtaStsPublicRouter } from './routes/hosted-mta-sts-public.routes.js';
import { psaRouter } from './routes/psa.routes.js';
import { dpaRouter, wellKnownRouter } from './routes/dpa.routes.js';
import { ssoRouter } from './routes/sso.routes.js';
import { billingRouter } from './routes/billing.routes.js';
import { refundRouter } from './routes/refund.routes.js';
import { trustRouter } from './routes/trust.routes.js';
import { monthlyReportRouter } from './routes/monthly-report.routes.js';
import { usageExportRouter } from './routes/usage-export.routes.js';
import { mfaRouter } from './routes/mfa.routes.js';
import { portalErrorHandler } from './middleware/portal.middleware.js';
import { globalErrorHandler } from './middleware/global-error.middleware.js';
import { domainScanRouter } from './routes/domain-scan.routes.js';
import { mailboxComplianceRouter } from './routes/mailbox-compliance.routes.js';
import { domainRegistrationRouter } from './routes/domain-registration.routes.js';
import { prospectRouter, publicProspectRouter } from './routes/prospect.routes.js';
import { policyProposalRouter } from './routes/policy-proposal.routes.js';
import { forensicRouter } from './routes/forensic.routes.js';
import { inboundReportRouter } from './routes/inbound-report.routes.js';
import { notificationRouter } from './routes/notification.routes.js';
import { reportRouter } from './routes/report.routes.js';
import { tlsReportRouter } from './routes/tls-report.routes.js';
import { sessionRouter } from './routes/session.routes.js';
import { sessionManagementRouter } from './routes/session-management.routes.js';
import { systemRouter } from './routes/system.routes.js';
import { requestContext } from './middleware/request-context.middleware.js';
import { createAuthRateLimiter, createSessionReadRateLimiter, createWorkspaceRateLimiter } from './middleware/rate-limit.middleware.js';
import { requireCurrentDpa } from './middleware/dpa-consent.middleware.js';
import { requireTrustedOrigin } from './middleware/origin-check.middleware.js';
import { requireWorkspaceMfa } from './middleware/mfa-requirement.middleware.js';
import { sendError } from './utils/api-error.js';
import { withReadableAuthErrors } from './middleware/auth-error-rewrite.middleware.js';
import { lifecycleRouter } from './routes/lifecycle.routes.js';
import { assistantRouter } from './routes/assistant.routes.js';
import helmet from 'helmet';

export function createApp(): express.Express {
  const app = express();

  /**
   * Tell Express how many proxies sit in front of this process.
   *
   * Without it, `request.ip` is the address of the nearest proxy, so every
   * IP-keyed rate limiter collapses into a single bucket for the whole service
   * the moment this is deployed behind a load balancer, an ingress or a CDN.
   * One tenant exhausting that bucket then denies the service to every other
   * tenant, and audit records show the proxy's address rather than the
   * customer's.
   *
   * Defaults to zero, which trusts nothing. A wrong non-zero value is worse
   * than no setting at all, because a client can then forge `X-Forwarded-For`
   * and walk straight past every limit, so it is explicit and never guessed.
   */
  app.set('trust proxy', env.TRUST_PROXY_HOPS);
  if (env.NODE_ENV === 'production' && env.TRUST_PROXY_HOPS === 0) {
    console.warn(
      '[config] TRUST_PROXY_HOPS is 0 in production. If this service sits behind a load balancer or ingress, ' +
        'every IP-keyed rate limit will share one bucket across all tenants until it is set to the real hop count.',
    );
  }

  /**
   * Response headers.
   *
   * `crossOriginResourcePolicy` is relaxed to cross-origin because the browser
   * application is served from a different origin to this API and reads these
   * responses with credentials; the strict default would block them. The
   * cross-origin embedding policy is disabled for the same reason: it breaks
   * loading assets across origins, which a CSP here cannot meaningfully police
   * since this service returns JSON and no HTML.
   *
   * Note this protects API responses. The dashboard HTML is served by apps/web,
   * which sets no security headers of its own and needs the same treatment
   * there, most importantly a CSP, which is the one header that only matters on
   * a page that renders markup.
   */
  app.use(
    helmet({
      crossOriginEmbedderPolicy: false,
      crossOriginResourcePolicy: { policy: 'cross-origin' },
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          'default-src': ["'none'"],
          'frame-ancestors': ["'none'"],
          'base-uri': ["'none'"],
          'form-action': ["'none'"],
        },
      },
      referrerPolicy: { policy: 'no-referrer' },
      strictTransportSecurity: { maxAge: 31_536_000, includeSubDomains: true },
      frameguard: { action: 'deny' },
    }),
  );

  app.use(requestContext);
  app.use(cors({ origin: env.CORS_ORIGINS, credentials: true }));
  // Cross-site request forgery: a state-changing request carrying the session
  // cookie must come from a page we serve (origin-check.middleware.ts).
  app.use('/api', requireTrustedOrigin());
  // Ahead of the Better Auth handler, which owns /api/auth/* and would otherwise
  // answer this itself. Read by the sign-in page, so it cannot require a session.
  app.use('/api/auth', authOptionsRouter);

  // Ahead of the Better Auth handler so it covers every auth path, not only the
  // ones this codebase registers. This is the brake on credential stuffing, and
  // it also covers the two-factor endpoints because they live under /api/auth.
  app.use('/api/auth', createAuthRateLimiter());
  // Reading one's own session is not a credential attempt and is asked on every
  // page render, so it has its own, larger budget (see isSessionRead).
  app.use('/api/auth', createSessionReadRateLimiter());

  app.all('/api/auth/*splat', withReadableAuthErrors(toNodeHandler(auth)));

  /**
   * The workspace two-step requirement, immediately after the auth handler.
   *
   * Mounted here rather than beside the DPA gate further down because it must
   * cover every workspace router, including those deliberately mounted before
   * that gate. It reads the workspace id from the path, so it is inert for
   * /api/me, /api/workspaces and every /api/auth route.
   */
  /**
   * The authenticated brake, for every workspace and account route.
   *
   * The routers below are mounted ahead of the general limiter further down, so
   * report uploads, digest sends, share links and the member and session routes
   * had no limit at all. Scoped to these two prefixes so health checks, the
   * report ingest worker and the payment webhooks, each arriving from a few
   * addresses, never share a budget with people. The general limiter skips the
   * same prefixes, so nothing is counted twice.
   */
  // The staff routes too: the staff key is a single shared secret, and the
  // route that resets a person's second factor sat ahead of every limiter.
  app.use(['/api/workspaces', '/api/me', '/api/staff'], createWorkspaceRateLimiter());
  app.use('/api', requireWorkspaceMfa());
  app.use('/api', systemRouter);
  app.use('/api', inboundReportRouter);
  app.use('/api', publicReportRouter);
  app.use('/api', reportRouter);
  app.use('/api', tlsReportRouter);
  app.use('/api', forensicRouter);
  app.use('/api', alertRouter);
  app.use('/api', onboardingRouter);
  app.use('/api', mailboxComplianceRouter);
  app.use('/api', domainRegistrationRouter);
  // The prospect's page: no workspace in the path, so the guards above are inert.
  app.use('/api', publicProspectRouter);
  app.use('/api', notificationRouter);
  /**
   * A larger body reader for one path, registered BEFORE the 10kb parser below.
   *
   * The largest legal bulk import is 500 domains at 253 characters each, about
   * 126KB. Under the global limit a paste of a few hundred names was refused by
   * the parser as "request entity too large" - an answer naming neither the limit
   * nor the fix, and arriving before the controller could say "a single import
   * takes at most 500 domains".
   *
   * Order is the whole mechanism: body-parser skips a body it has already read,
   * so this has to run first to have any effect at all, and the global parser
   * then leaves it alone. Scoped to this one path on purpose - a 256KB parser on
   * every endpoint is a larger blast radius for no benefit, since nothing else in
   * the app posts a list.
   */
  app.use('/api/workspaces/:organizationId/clients/:clientId/domains/bulk', express.json({ limit: '256kb' }));
  // Same reason for the switch import: 100 domain names plus JSON syntax is
  // under 40KB, but the parser has to be in place before the global one to
  // matter, and the route's own 400 should be the answer to an oversized list.
  app.use('/api/workspaces/:organizationId/clients/:clientId/switch-kit', express.json({ limit: '256kb' }));

  // The raw body is retained alongside the parsed one because both payment
  // providers sign the exact bytes they sent. Re-serialising the parsed object
  // produces different bytes, so a signature verified against it fails
  // intermittently, which is the classic "webhook works sometimes" bug.
  // Payment webhooks first, with room for a provider's full payload: a Paddle
  // transaction with items, totals and payments runs past 10 KB, and a 413
  // there is a payment the provider retries until it gives up.
  app.use(
    ['/api/webhooks/razorpay', '/api/webhooks/paddle', '/api/webhooks/dodo'],
    express.json({
      limit: '1mb',
      verify: (request, _response, buffer) => {
        (request as unknown as { rawBody?: string }).rawBody = buffer.toString('utf8');
      },
    }),
  );
  app.use(
    express.json({
      limit: '10kb',
      verify: (request, _response, buffer) => {
        (request as unknown as { rawBody?: string }).rawBody = buffer.toString('utf8');
      },
    }),
  );
  /**
   * Form posts, which only the SAML consumer uses today.
   *
   * A SAML identity provider POSTs the assertion as application/x-www-form-urlencoded
   * and nothing else, so without this parser request.body is an empty object on the
   * one route in the product that a third party posts a HTML form to. The controller
   * then reads SAMLResponse as '' and RelayState as null, which fails as a bad relay
   * state rather than a parse error, so the login simply never works and nothing in
   * the logs says why. Express runs a parser only for the content types it matches,
   * so this costs the JSON routes nothing.
   */
  // That one route only. A form body parsed everywhere let a cross-site HTML
  // form deliver fields to any route that reads strings.
  app.use('/api/sso/:connectionId/saml/acs', express.urlencoded({ extended: false, limit: '256kb' }));
  app.use('/api', sessionRouter);
  app.use('/api', sessionManagementRouter);
  app.use('/api', mfaRouter);

  /**
   * A brake on the authenticated surface, which had no limit of any kind.
   *
   * Mounted after the routers that are deliberately public (report shares, inbound
   * reports, the compliance verifier) and after the session router that establishes
   * workspace context, so this covers the routes that cost real work: exports,
   * erasures, packs, scans, billing and webhooks. Each of those already has its own
   * narrower limiter where one made sense; this is the backstop that used to be absent.
   */
  app.use(
    '/api',
    createWorkspaceRateLimiter(undefined, {
      // Counted by the earlier mount, or signed by a provider that retries a
      // refused delivery rather than giving up (a 429 only delays a payment).
      skip: (request) => /^\/(workspaces|me|staff|webhooks)(\/|$)/i.test(request.path),
    }),
  );

  /**
   * An agreement the business has superseded is not agreement enough to keep
   * operating under.
   *
   * `dpaAcceptanceFor` already computed `requiresReconsent` and nothing read it,
   * so a published change to the agreement took effect for nobody. This is the
   * enforcement: it refuses a workspace-scoped request whose acceptance names an
   * older version, writes included.
   *
   * Mounted once, ahead of the workspace routers, and safe there because it
   * reads the path rather than `request.params` - which an `app.use` cannot see
   * - and because it is inert for any path without a workspace in it.
   * `dpaRouter` below is the one router deliberately left outside it, since that
   * is where the new acceptance is recorded.
   */
  app.use('/api', requireCurrentDpa());

  app.use('/api', clientRouter);
  app.use('/api', switchRouter);
  app.use('/api', entitlementRouter);
  app.use('/api', exportRouter);
  app.use('/api', erasureRouter);
  app.use('/api', apiKeyRouter);
  app.use('/api', webhookRouter);
  app.use('/api', portalRouter);
  app.use('/api', brandingRouter);
  app.use('/api', billingRouter);
  app.use('/api', refundRouter);
  app.use('/api', trustRouter);
  app.use('/api', monthlyReportRouter);
  app.use('/api', usageExportRouter);
  // Delete routes for what the app creates. Mounted here, behind the same DPA
  // gate every other authenticated route sits behind.
  app.use('/api', lifecycleRouter);
  app.use('/api', reportInboxRouter);
  app.use('/api', slackRouter);
  app.use('/api', teamsRouter);
  app.use('/api', prospectRouter);
  app.use('/api', dnsAutomationRouter);
  app.use('/api', hostedDmarcRouter);
  app.use('/api', policyProposalRouter);
  app.use('/api', managedSpfRouter);
  app.use('/api', hostedBimiRouter);
  app.use('/api', hostedMtaStsRouter);
  app.use('/api', psaRouter);
  app.use('/api', assistantRouter);

  // Deliberately not through the guard above: this is the route that records the
  // acceptance, and it has to stay reachable for someone stuck on the old one.
  app.use('/api', dpaRouter);
// RFC 9116 requires this at the host root, and a header-only document should not
// depend on a JavaScript runtime starting up to be found.
app.use(wellKnownRouter);
  /**
   * The bytes a published BIMI record points at, at the host root.
   *
   * Mounted here, beside the well-known document, because the URL is written
   * into a customer's DNS and must not sit under /api. It is above the /api 404
   * catch-all and above the error handler, so nothing in the workspace routes
   * can shadow it. The route reads no session and sets no cookie.
   */
  app.use(hostedBimiPublicRouter);
  /**
   * The MTA-STS policy, at the path RFC 8461 §3.3 fixes.
   *
   * Also at the host root, for the same reason: the URL is written into a
   * customer's DNS. The domain is taken from the Host header, so the route can
   * only answer for a hostname that already points at us.
   */
  app.use(hostedMtaStsPublicRouter);
  app.use('/api', ssoRouter);
  app.use(portalErrorHandler);
  app.use('/api/v1', apiV1Router);
  app.use('/api', domainScanRouter);
  app.use('/api', scanRouter);
  // Public, after the JSON parser: the outreach campaign's sign-up funnel counts.
  app.use('/api', funnelRouter);

  app.use('/api', (_request, response) => {
    sendError(response, 404, 'The requested endpoint does not exist.');
  });

  /**
   * Last, after every router, and after the catch-all above.
   *
   * Ordering is the whole point of it. An `app.use` error handler placed before a
   * router never sees the errors that router raises, which is what left
   * `apiV1Router`, `domainScanRouter` and `scanRouter` answering with Express's
   * default `text/plain` body. This sits beneath all of them, so nothing can
   * bypass it.
   */
  app.use(globalErrorHandler);

  return app;
}
