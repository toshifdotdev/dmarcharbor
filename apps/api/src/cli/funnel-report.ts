/**
 * The outreach campaign funnel, as aggregate event counts by campaign and step
 * (services/campaign-funnel.service.ts).
 *
 *   npm run funnel:report --workspace apps/api              # every day recorded
 *   npm run funnel:report --workspace apps/api -- 2026-12-01 # from a day (UTC)
 *
 * It is compiled into the API image, so in production, on the instance:
 *
 *   cd /opt/dmarcharbor && docker compose --env-file compose.env -f compose.prod.yaml \
 *     exec -T api node dist/cli/funnel-report.js 2026-12-01
 *
 * The same numbers in SQL, for a database console:
 *
 *   SELECT campaign, step, method, detail, SUM(count) AS count
 *   FROM campaign_funnel_counts
 *   WHERE day >= DATE '2026-12-01'
 *   GROUP BY campaign, step, method, detail
 *   ORDER BY campaign,
 *     array_position(ARRAY['landing_viewed','start_clicked','signup_viewed','signup_attempted','account_created'], step),
 *     method, detail;
 *
 * What each count measures is printed under the table.
 */
import { prisma } from '../database/prisma.js';
import { FUNNEL_STEPS } from '../services/campaign-funnel.service.js';

const from = process.argv[2];
if (from !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(from)) {
  console.error('usage: funnel-report [YYYY-MM-DD]');
  process.exit(2);
}

const rows = await prisma.campaignFunnelCount.groupBy({
  by: ['campaign', 'step', 'method', 'detail'],
  where: from ? { day: { gte: new Date(`${from}T00:00:00Z`) } } : {},
  _sum: { count: true },
});
const days = await prisma.campaignFunnelCount.aggregate({
  where: from ? { day: { gte: new Date(`${from}T00:00:00Z`) } } : {},
  _min: { day: true },
  _max: { day: true },
});
await prisma.$disconnect();

const order = (step: string) => FUNNEL_STEPS.indexOf(step as (typeof FUNNEL_STEPS)[number]);
const campaigns = [...new Set(rows.map((r) => r.campaign))].sort();
const span = days._min.day ? `${days._min.day.toISOString().slice(0, 10)} to ${days._max.day!.toISOString().slice(0, 10)} (UTC)` : 'no days recorded';
console.log(`Campaign funnel event counts, ${span}\n`);
if (campaigns.length === 0) console.log('No counts yet.');

for (const campaign of campaigns) {
  const mine = rows.filter((r) => r.campaign === campaign).sort((a, b) => order(a.step) - order(b.step) || a.method.localeCompare(b.method) || a.detail.localeCompare(b.detail));
  const total = (step: string) => mine.filter((r) => r.step === step).reduce((n, r) => n + (r._sum.count ?? 0), 0);
  console.log(campaign);
  for (const step of FUNNEL_STEPS) {
    console.log(`  ${step.padEnd(18)} ${String(total(step)).padStart(6)}`);
    for (const r of mine.filter((x) => x.step === step && (x.method !== 'none' || x.detail !== 'none'))) {
      const label = r.detail === 'none' ? r.method : `${r.method}, ${r.detail}`;
      console.log(`    ${label.padEnd(16)} ${String(r._sum.count ?? 0).padStart(6)}`);
    }
  }
  console.log('');
}

console.log(`These are event counts, not people: a repeat visit, a reload or a second try counts again.
What each count measures:
  landing_viewed    /dmarc-for-msps opened in a browser with the campaign's tagged URL
  start_clicked     clicks on a Start free link on a page opened with the campaign's tagged URL
  signup_viewed     /sign-up pages opened in a browser with the campaign carried through
  signup_attempted  presses of Create account (email: "valid" or "invalid" is the browser's own
                    check of the form at that moment) or of a Google or Microsoft button
  account_created   accounts the server created from a sign-up carrying the campaign, once per
                    account (email accounts are counted when created, before the address is
                    verified; a sign-up with an address that already has an account adds none)`);
