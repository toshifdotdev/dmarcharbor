import Link from "next/link";
import { redirect } from "next/navigation";
import { getSessionUserId } from "@/lib/api";
import { parseCampaign } from "@/lib/campaign";
import { readHostBrand } from "@/lib/host-brand";
import { safeNext } from "@/lib/session";
import { AuthFrame } from "@/components/harbor/auth-frame";
import { AuthPanel } from "@/components/harbor/auth-panel";

/**
 * /sign-up — the first of six stops on the way to reports arriving. The form
 * sits beside the whole route (the panel draws it, so it moves on to "Verify
 * email" once the link is sent), so a newcomer sees what is ahead before
 * typing anything. Someone already signed in goes to the next stop instead.
 *
 * On an agency's verified custom domain the person signing up is a client the
 * agency invited to its portal, not someone starting a workspace: no setup
 * route, a narrow form that says to use the invited address, and the
 * verification link lands on the portal.
 */
export default async function SignUpPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string; campaign?: string | string[] }>;
}) {
  const { next: rawNext, campaign: rawCampaign } = await searchParams;
  const next = safeNext(rawNext);
  const brand = await readHostBrand();
  const portal = brand.state === "verified" ? { agency: brand.workspaceName } : null;
  // The portfolio sends anyone without a workspace on to /welcome itself.
  // Invited to a client portal on our own address: the same reader as on an
  // agency's domain, so no workspace setup route and the portal afterwards.
  const forPortal = portal !== null || (next !== null && next.startsWith("/portal"));
  if (await getSessionUserId()) redirect(next ?? (portal ? "/portal" : "/"));
  // An outreach campaign carried from Start free (lib/campaign.ts). Not on a
  // client portal sign-up, which no campaign leads to.
  const campaign = forPortal ? null : parseCampaign(rawCampaign);

  return (
    <AuthFrame
      width={forPortal ? "narrow" : "route"}
      aside={
        <>
          <span className="hidden text-fg-3 sm:inline">Have an account?</span>
          <Link href={next ? `/sign-in?next=${encodeURIComponent(next)}` : "/sign-in"} className="link font-semibold">
            Sign in
          </Link>
        </>
      }
    >
      <AuthPanel initialMode="sign-up" next={next} route={!forPortal} portal={portal} campaign={campaign} />
    </AuthFrame>
  );
}
