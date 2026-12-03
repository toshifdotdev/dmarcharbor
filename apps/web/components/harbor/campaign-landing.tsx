"use client";

/**
 * campaign-landing.tsx — reports `landing_viewed` when a campaign's landing page
 * is opened with that campaign's tagged URL (lib/campaign.ts). Renders nothing.
 *
 * Once per page load: the ref holds across React's development double run of
 * effects. A reload or a later visit with the tagged URL counts again, which is
 * why the report calls these event counts. An untagged visit reports nothing.
 */

import { useEffect, useRef } from "react";
import { campaignFromUtm, reportFunnelStep } from "@/lib/campaign";

export function CampaignLanding() {
  const counted = useRef(false);
  useEffect(() => {
    if (counted.current) return;
    counted.current = true;
    const campaign = campaignFromUtm(new URLSearchParams(window.location.search));
    if (campaign) reportFunnelStep(campaign, "landing_viewed");
  }, []);
  return null;
}
