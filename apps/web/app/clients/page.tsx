import type { Metadata } from "next";
import { listClients } from "@/lib/api";
import { getPlanCatalog, getWorkspaceEntitlements } from "@/lib/api-ops";
import { featureOf, includedFrom } from "@/lib/entitlements";
import { readHostBrand } from "@/lib/host-brand";
import { settingsContext } from "@/lib/settings-context";
import type { ClientRow } from "@/lib/types";
import { AppShell } from "@/components/harbor/app-shell";
import { ClientBook, ClientFormJump, type ClientView } from "@/components/harbor/client-book";
import { Plus } from "@/components/ui/icons";
import { PageHeader } from "@/components/harbor/page-header";
import { brandName } from "@/components/harbor/public-frame";
import { RefreshButton } from "@/components/harbor/refresh-button";
import { ClientBookExport, UsageExport } from "@/components/harbor/usage-export";
import { ErrorState } from "@/components/ui/states";

export const metadata: Metadata = { title: "Clients" };

/** The last twelve complete UTC months, newest first: what the usage export accepts. */
function completeMonths(now = new Date()): Array<{ value: string; label: string }> {
  return Array.from({ length: 12 }, (_, index) => {
    const month = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 1 - index, 1));
    return {
      value: `${month.getUTCFullYear()}-${String(month.getUTCMonth() + 1).padStart(2, "0")}`,
      label: month.toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" }),
    };
  });
}

function dateLabel(value: string | null): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
}

/**
 * /clients — the client book: every company this workspace looks after, the
 * domains each one owns, and where each domain stands in setup.
 *
 * What an operator does here, in the order they do it: find a client (the
 * filter), copy the report address to hand to whoever runs its DNS, see which
 * of its domains still need DNS work (ownership state per domain, the policy
 * last read from DNS), add a client or its domains (one, or a pasted list with
 * the ownership records handed back ready to send), and, rarely, remove a
 * client who has left.
 *
 * Posture and report volume live on the Portfolio; this screen is about the
 * structure and the setup work, so it does not repeat measurements. The one
 * exception is the monthly usage file in the header, because billing clients
 * is done from the client list. Beside it, the client book itself as a CSV,
 * for a PSA import or a client's own records.
 *
 * Three states, never two: a failed read is never "no clients yet".
 */
export default async function ClientsPage({ searchParams }: { searchParams: Promise<{ deleted?: string }> }) {
  // settingsContext redirects to /welcome when there is no workspace, and
  // reads the person's role from the roster.
  const { workspaces, active, role } = await settingsContext();
  // Creating a client or a domain is `client:create` / `domain:create`, held by
  // owner and admin (apps/api permissions.ts). An unread roster offers the
  // actions, as the rest of the console does: the API still decides.
  const canAdd = role === null || role === "owner" || role === "admin";
  // A domain deleted from its setup page, named in the notice only when it
  // reads as a domain name, so the address cannot put other words on screen.
  const { deleted } = await searchParams;
  const deletedDomain =
    typeof deleted === "string" && /^(?=.{3,253}$)([a-z0-9-]+\.)+[a-z0-9-]{2,63}$/.test(deleted) ? deleted : null;

  const [entitlements, clients, brand, catalog] = await Promise.all([
    getWorkspaceEntitlements(active.id).catch(() => null),
    listClients(active.id).catch(() => null as ClientRow[] | null),
    readHostBrand(),
    getPlanCatalog().catch(() => null),
  ]);

  const views: ClientView[] = (clients ?? []).map((c) => ({
    id: c.id,
    name: c.name,
    slug: c.slug,
    trustSlug: c.trustSlug ?? null,
    reportAddress: c.reportAddress,
    domains: c.domains.map((d) => ({
      id: d.id,
      slug: d.slug,
      name: d.name,
      status: d.status,
      policy: d.dmarcPolicy,
      addedLabel: dateLabel(d.createdAt),
      scannedLabel: dateLabel(d.lastScanAt),
    })),
  }));

  const domainCount = views.reduce((n, c) => n + c.domains.length, 0);
  const verified = views.reduce((n, c) => n + c.domains.filter((d) => d.status === "VERIFIED").length, 0);
  const waiting = domainCount - verified;

  return (
    <AppShell workspaces={workspaces} activeWorkspace={active} trail={[{ label: "Clients" }]}>
      <div className="flex flex-col gap-7">
        <PageHeader
          title="Clients"
          lede={
            clients === null
              ? "The companies whose domains this workspace looks after."
              : clients.length === 0
                ? "The companies whose domains this workspace looks after. Add the first one, then its domains."
                : `${clients.length} client${clients.length === 1 ? "" : "s"}, ${domainCount} domain${domainCount === 1 ? "" : "s"}. ${
                    waiting === 0
                      ? "Every domain has its ownership verified."
                      : `${waiting} still need${waiting === 1 ? "s" : ""} the ownership record published.`
                  }`
          }
          actions={
            <>
              {/* First, so on a phone they wrap straight under the title,
                  ahead of the exports, the usage line, the filter and the book. */}
              {clients && canAdd ? (
                <ClientFormJump form="client" variant="primary" testId="header-add-client">
                  <Plus size={13} /> Add client
                </ClientFormJump>
              ) : null}
              {clients && clients.length > 0 && canAdd ? (
                <ClientFormJump form="domains" testId="header-add-domain">
                  <Plus size={13} /> Add domain
                </ClientFormJump>
              ) : null}
              {clients && clients.length > 0 ? <ClientBookExport organizationId={active.id} /> : null}
              {clients && clients.length > 0 ? (
                <UsageExport
                  organizationId={active.id}
                  months={completeMonths()}
                  feature={featureOf(entitlements, "reports.usageExport")}
                  includedFrom={includedFrom(catalog, "reports.usageExport")}
                />
              ) : null}
              <RefreshButton />
            </>
          }
        />
        {clients === null ? (
          <ErrorState what="the client list" detail="This is a connection or API problem, not an empty workspace." />
        ) : (
          <ClientBook
            organizationId={active.id}
            canCreate={canAdd}
            // Rename and Delete are `client:update` / `client:delete`, moving a
            // domain is `client:update`, and importing a switch is
            // `domain:create`: owner and admin for all four, like creating.
            canManage={canAdd}
            clients={views}
            productName={brandName(brand)}
            deletedDomain={deletedDomain}
            limits={
              entitlements
                ? {
                    plan: entitlements.label,
                    maxClients: entitlements.maxClients,
                    maxActiveDomains: entitlements.maxActiveDomains,
                    // Counted as the API counts them: across every workspace the owner holds.
                    clientsUsed: entitlements.usage?.client.used,
                    activeDomainsUsed: entitlements.usage?.activeDomain.used,
                  }
                : null
            }
          />
        )}
      </div>
    </AppShell>
  );
}
