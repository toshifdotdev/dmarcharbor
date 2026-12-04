-- Aggregate sign-up funnel counts for outreach campaigns. Counts only: no
-- person, address, IP, user id, form content or URL.
CREATE TABLE "campaign_funnel_counts" (
    "day" DATE NOT NULL,
    "campaign" TEXT NOT NULL,
    "step" TEXT NOT NULL,
    "method" TEXT NOT NULL DEFAULT 'none',
    "detail" TEXT NOT NULL DEFAULT 'none',
    "count" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "campaign_funnel_counts_pkey" PRIMARY KEY ("day","campaign","step","method","detail")
);
