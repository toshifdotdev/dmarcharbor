"use client";

/**
 * start-free-link.tsx — a Start free link that carries an outreach campaign.
 *
 * Renders as a plain link to /sign-up on the server and before hydration. After
 * mount, if the page was opened with a recognised campaign's tagged URL
 * (lib/campaign.ts), it points at /sign-up?campaign=… and a click reports
 * `start_clicked`. On any other page, or with no tags, it stays the plain link
 * and reports nothing. Reading the address after mount keeps static pages
 * static and the server HTML the same for everyone.
 */

import Link from "next/link";
import { useSyncExternalStore, type ComponentProps } from "react";
import { campaignFromUtm, reportFunnelStep, withCampaign, type CampaignId } from "@/lib/campaign";

const noSubscription = () => () => undefined;
const fromAddress = (): CampaignId | null => campaignFromUtm(new URLSearchParams(window.location.search));
const onServer = (): CampaignId | null => null;

export function StartFreeLink({ onClick, ...rest }: Omit<ComponentProps<typeof Link>, "href">) {
  // The server snapshot is null, so the server HTML and hydration agree; the
  // client then reads the address the page opened with.
  const campaign = useSyncExternalStore(noSubscription, fromAddress, onServer);
  return (
    <Link
      {...rest}
      href={withCampaign("/sign-up", campaign)}
      onClick={(event) => {
        if (campaign) reportFunnelStep(campaign, "start_clicked");
        onClick?.(event);
      }}
    />
  );
}
