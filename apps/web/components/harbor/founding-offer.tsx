import Link from "next/link";
import type { HostBrand } from "@/lib/host-brand";
import { isOwnPublicHost } from "@/lib/site-origin";

/**
 * The founding offer, above the public header on / and /pricing.
 *
 * Shown on our own host only: never on an agency's verified white-label domain,
 * and never on an unverified or unknown host pointed at the deployment.
 *
 * One short line and two links. The terms, redemption steps and renewal live
 * in the FAQ ("What is the founding offer?"), so the strip never promises more
 * than a line can carry. The offer is a request, not a plan: approval and the
 * two private Dodo Payments codes are handled by email. Start free stays the
 * page's main action: these are text links in a strip, never buttons.
 */

const REQUEST_HREF =
  "mailto:toshif@dmarcharbor.com?subject=Founding%20offer&body=" +
  encodeURIComponent(
    [
      "Hi DMARC Harbor,",
      "",
      "I'd like to request the founding offer.",
      "",
      "Company:",
      "Roughly how many clients we manage email for:",
      "The email address I'll sign up with:",
      "The plan I expect after the free month (Fairway, Harbor or Admiralty, monthly or annual):",
    ].join("\n"),
  );

const link =
  "whitespace-nowrap font-semibold underline decoration-1 underline-offset-[3px] transition-colors duration-100 hover:decoration-current";

export async function FoundingOffer({ brand }: { brand: HostBrand }) {
  if (brand.state === "verified" || brand.state === "unverified") return null;
  if (brand.state !== "default" && !(await isOwnPublicHost())) return null;

  return (
    <aside aria-label="Founding offer" data-testid="founding-offer" className="border-b border-rule bg-paper">
      <p className="page-wrap py-2.5 text-[14px] leading-[1.45] text-fg sm:text-center sm:text-[14.5px]">
        <strong className="font-bold">First 10 MSPs:</strong> One free month of Harbor, guided setup for up to five
        client domains, then 30% off your first year.{" "}
        <a href={REQUEST_HREF} data-testid="founding-offer-request" className={`${link} text-act decoration-act/40`}>
          Request the offer &rarr;
        </a>{" "}
        <Link href="/faq#what-is-the-founding-offer" data-testid="founding-offer-terms" className={`${link} ml-2 text-fg-2 decoration-rule-2 hover:text-fg`}>
          How it works
        </Link>
      </p>
    </aside>
  );
}
