import { Router } from 'express';
import { createFunnelRateLimiter } from '../middleware/rate-limit.middleware.js';
import { countFunnelStep, parseClientFunnelEvent } from '../services/campaign-funnel.service.js';
import { sendError } from '../utils/api-error.js';

/**
 * POST /api/funnel — one step of an outreach campaign's sign-up funnel, from the
 * browser (services/campaign-funnel.service.ts). Public: the visitor has no
 * account yet. Body: { campaign, step, method?, detail? }, every value from an
 * allowlist; anything else is refused and not counted.
 */
export const funnelRouter = Router();

funnelRouter.post('/funnel', createFunnelRateLimiter(), async (request, response) => {
  const event = parseClientFunnelEvent(request.body);
  if (!event) {
    sendError(response, 400, 'Not a funnel step this service counts.');
    return;
  }
  await countFunnelStep(event);
  response.status(204).end();
});
