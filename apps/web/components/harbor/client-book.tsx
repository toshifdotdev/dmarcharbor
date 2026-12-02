"use client";

/**
 * client-book.tsx — the client book: every client, its domains, and where each
 * domain stands in setup.
 *
 * One table, grouped by client, because an operator scans it like a ledger.
 * Each client is drawn as a line, the way the map draws a sender: an origin at
 * the client's name, and a station for each of its domains beneath, filled in
 * ink once the ownership record is live and hollow until it is. The client's
 * rua address sits under its name with a copy control, because handing that
 * address to whoever runs a client's DNS is the most common job on this page.
 *
 * Two things narrow it at once: a filter over client and domain names, and
 * "Needs DNS work", which leaves only the domains whose ownership record is
 * not live yet: the morning's to-do list.
 *
 * Beside it from lg, the two forms that build the book (client-forms.tsx).
 * Below lg they would come after the whole book, so the same components open
 * in a dialog from the header, a client row, or an arrival at #add-client or
 * #add-domains. "Add domains" on a client row points the domain form at that
 * client and puts the cursor in it. Only owner and admin, who may create
 * (`canCreate`), are offered any of this.
 *
 * Deleting a client is rare and takes evidence with it, so it is a dialog that
 * names the domains going, asks for the client's name typed out when there are
 * any, and reports back what the API says it removed. A client whose contact
 * still holds portal access is refused by the API; the refusal says where to
 * revoke it.
 *
 * Renaming a client (its name, its slug, or both) is a small dialog on the
 * client row; moving a domain to another client is "Move" on the domain row,
 * which opens the confirmation in domain-move.tsx. Both answer with a notice
 * above the table saying what changed.
 *
 * Test hooks kept: client-usage, data-client-id, data-domain-id,
 * copy-report-address-<id>, switch-domains-<id> (in the same row as the
 * client's name), monthly-reports-<id>, delete-client, delete-client-confirm,
 * delete-client-confirm-button, delete-client-error, state-empty.
 * Added: rename-client-<id>, rename-client-confirm, rename-client-confirm-button,
 * move-domain-<id>.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useMemo, useRef, useState } from "react";
import { clsx } from "clsx";
import {
  deleteClient,
  previewWorkspaceDeletion,
  renameClient,
  type DeletionSummary,
  type HostedDeletionPreview,
  type ManagedSpfDeletionPreview,
} from "@/lib/ops-client";
import { limitReached } from "@/lib/entitlements";
import { summariseDeletion } from "@/lib/deletion-words";
import { domainHref, onboardingHref } from "@/lib/route-hrefs";
import type { DomainStatus } from "@/lib/types";
import { Button, ButtonLink, buttonClass } from "@/components/ui/button";
import { CopyButton, DnsRecord } from "@/components/ui/copy";
import { Dialog } from "@/components/ui/dialog";
import { Field, Input, SearchInput, Segmented } from "@/components/ui/field";
import { ChevronDown, External, Plus } from "@/components/ui/icons";
import { MenuContent, MenuItem, MenuRoot, MenuTrigger } from "@/components/ui/menu";
import { Notice } from "@/components/ui/notice";
import { Nil } from "@/components/ui/table";
import { AddClient, AddDomains } from "./client-forms";
import { MoveDomainDialog, movedLine } from "./domain-move";
import { UsageLine } from "./plan-refusal";
import { EnforcementBar } from "./enforcement-bar";
import { PolicyStrip } from "./policy-strip";

export interface DomainView {
  id: string;
  slug: string;
  name: string;
  status: DomainStatus;
  policy: string | null;
  addedLabel: string | null;
  scannedLabel: string | null;
}

export interface ClientView {
  id: string;
  name: string;
  slug: string;
  trustSlug: string | null;
  /** The address this client publishes in rua. */
  reportAddress: string;
  domains: DomainView[];
}

const OWNERSHIP: Record<DomainStatus, { label: string; hint: string }> = {
  VERIFIED: { label: "Verified", hint: "The ownership record is live." },
  PENDING: { label: "Awaiting ownership record", hint: "Publish the ownership TXT record, then check DNS on the setup page." },
  FAILED: { label: "Ownership record gone", hint: "It was verified, and the record has since been removed from DNS." },
};

const summarise = (s: DeletionSummary) => summariseDeletion(s);

/* The client line's geometry, in px from the cell's left edge. */
const LINE = "left-[14.5px] w-[3px]";

/**
 * Each client is its own line in the book, so each gets a line colour, chosen
 * from its id so it stays the same when the list is filtered or re-sorted.
 * Red is never a client's line: it means forged or failed.
 */
const CLIENT_LINES = ["bg-route-blue", "bg-route-purple", "bg-route-orange", "bg-route-green", "bg-route-yellow"] as const;
function clientLine(id: string): string {
  let h = 0;
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) >>> 0;
  return CLIENT_LINES[h % CLIENT_LINES.length]!;
}

/** Which of the two forms beside the book a jump opens, and the hash for each. */
export type ClientForm = "client" | "domains";
const FORM_HASH: Record<ClientForm, string> = { client: "#add-client", domains: "#add-domains" };
const FORM_EVENT = "harbor:client-form";

/** From lg the forms sit beside the book; below it they stack after it. */
const WIDE_QUERY = "(min-width: 64rem)";
const wide = () => window.matchMedia(WIDE_QUERY).matches;

/**
 * A header action that brings one of the book's forms into view and puts the
 * cursor in it: the page header is above the filter and the list, so on a
 * phone, where the forms come after the whole book, the action is still the
 * first thing under the title. A plain fragment link underneath, so a new tab
 * or another page (`/clients#add-domains`) lands on the same form.
 */
export function ClientFormJump({
  form,
  variant = "secondary",
  children,
  testId,
}: {
  form: ClientForm;
  variant?: "primary" | "secondary";
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <a
      href={FORM_HASH[form]}
      data-testid={testId}
      className={buttonClass(variant, "sm")}
      onClick={(event) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        window.history.replaceState(window.history.state, "", FORM_HASH[form]);
        window.dispatchEvent(new CustomEvent<ClientForm>(FORM_EVENT, { detail: form }));
      }}
    >
      {/* The same inner span as ButtonLink, so the icon sits beside the words. */}
      <span className="inline-flex items-center gap-[inherit]">{children}</span>
    </a>
  );
}

export function ClientBook({
  organizationId,
  clients,
  limits,
  productName = "this service",
  deletedDomain = null,
  canCreate = true,
  canManage = true,
}: {
  organizationId: string;
  clients: ClientView[];
  /**
   * Whether this person may rename, delete and move (`client:update`,
   * `client:delete`) and import a provider switch (`domain:create`): owner and
   * admin. False hides those row actions; the API refuses them either way.
   */
  canManage?: boolean;
  /**
   * Whether this person may create clients and domains (`client:create` and
   * `domain:create`: owner and admin). False hides both forms, the dialog, the
   * per-client Add domains links and the hash entry points; the API refuses a
   * create from any other role either way.
   */
  canCreate?: boolean;
  limits: {
    plan: string;
    maxClients: number;
    maxActiveDomains: number;
    /** What the quota counts, across every workspace the owner holds. Absent from an older API. */
    clientsUsed?: number;
    activeDomainsUsed?: number;
  } | null;
  /** The product's name as this host shows it (white label), for the deletion warnings. */
  productName?: string;
  /** A domain just deleted from its setup page, from ?deleted=, already checked to be a domain name. */
  deletedDomain?: string | null;
}) {
  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<"all" | "dns">("all");
  // A client created a moment ago is a valid target before the refresh lands.
  const [justCreated, setJustCreated] = useState<{ id: string; name: string } | null>(null);
  const [target, setTarget] = useState<string>(clients[0]?.id ?? "");
  const [removing, setRemoving] = useState<ClientView | null>(null);
  const [removed, setRemoved] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<ClientView | null>(null);
  const [moving, setMoving] = useState<{ domain: DomainView; client: ClientView } | null>(null);
  // A domain deleted from its own page lands here, and is said so.
  const [changed, setChanged] = useState<{ title: string; line: string } | null>(
    deletedDomain
      ? { title: "Domain deleted", line: `${deletedDomain} was deleted, with its reports, scans, alerts and share links.` }
      : null,
  );
  const domainInput = useRef<HTMLInputElement | null>(null);
  const formsRef = useRef<HTMLDivElement | null>(null);
  // Below lg the forms would sit after the whole book, so they open in a
  // dialog instead; `null` while closed.
  const [dialog, setDialog] = useState<ClientForm | null>(null);
  // A client added in the dialog, said so above the domain form it moves to.
  const [addedInDialog, setAddedInDialog] = useState<string | null>(null);
  // An analyst or viewer who arrived at #add-client or #add-domains.
  const [refusedHash, setRefusedHash] = useState(false);
  const arrivalRead = useRef(false);

  const choices = useMemo(() => {
    const list = clients.map((c) => ({ id: c.id, name: c.name }));
    if (justCreated && !list.some((c) => c.id === justCreated.id)) list.unshift(justCreated);
    return list;
  }, [clients, justCreated]);
  const effectiveTarget = choices.some((c) => c.id === target) ? target : (choices[0]?.id ?? "");

  const domainTotal = clients.reduce((n, c) => n + c.domains.length, 0);
  const needsDns = clients.reduce((n, c) => n + c.domains.filter((d) => d.status !== "VERIFIED").length, 0);
  // The API counts clients and active domains across the owner's workspaces;
  // this workspace's own count is the fallback for an API that does not say.
  const clientsUsed = limits?.clientsUsed ?? clients.length;
  const domainsUsed = limits?.activeDomainsUsed ?? null;
  const atLimit = limits !== null && limitReached({ used: clientsUsed, limit: limits.maxClients });
  const domainsAtLimit =
    limits !== null && domainsUsed !== null && limitReached({ used: domainsUsed, limit: limits.maxActiveDomains });

  const q = query.trim().toLowerCase();
  const visible = clients
    .map((c) => {
      const clientHit = !q || c.name.toLowerCase().includes(q) || c.slug.includes(q);
      let domains = c.domains;
      if (scope === "dns") domains = domains.filter((d) => d.status !== "VERIFIED");
      if (q && !clientHit) domains = domains.filter((d) => d.name.includes(q));
      const show = (clientHit || domains.length > 0) && (scope === "all" || domains.length > 0);
      return show ? { ...c, domains } : null;
    })
    .filter((c): c is ClientView => c !== null);

  function addDomainsTo(id: string) {
    setTarget(id);
    if (!wide()) {
      setAddedInDialog(null);
      setDialog("domains");
      return;
    }
    formsRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    // After the scroll starts, so the focus does not jump the page twice.
    setTimeout(() => domainInput.current?.focus({ preventScroll: true }), 250);
  }

  // The dialog's first field takes the cursor once it is shown. showModal()
  // puts focus on the first control, the Close button; a person who asked for
  // the form wants to type in it. A form the plan or an empty book replaces
  // with a notice keeps focus on Close.
  useEffect(() => {
    if (!dialog) return;
    const frame = requestAnimationFrame(() => {
      const box = document.querySelector<HTMLElement>('dialog[open][data-testid="client-form-dialog"]');
      const field =
        dialog === "client"
          ? box?.querySelector<HTMLElement>('[data-testid="client-name"]')
          : (box?.querySelector<HTMLElement>('[data-testid="domain-name"]') ??
            box?.querySelector<HTMLElement>('[data-testid="bulk-domain-input"]'));
      field?.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [dialog]);

  // The header's Add client and Add domain, and an arrival at #add-client or
  // #add-domains. From lg: bring that inline form into view (it is already in
  // view beside the book) and put the cursor in its first field. Below lg:
  // open it in the dialog. A role that cannot create gets neither, only a
  // line saying who can. Domains need a client, so asking for the domain form
  // with no client yet opens the client form.
  useEffect(() => {
    function open(asked: ClientForm) {
      if (!canCreate) {
        setRefusedHash(true);
        return;
      }
      const form: ClientForm = asked === "domains" && clients.length === 0 ? "client" : asked;
      if (!wide()) {
        setAddedInDialog(null);
        setDialog(form);
        return;
      }
      const root = formsRef.current;
      const section = root?.querySelector<HTMLElement>(`[data-client-form="${form}"]`);
      if (!root || !section) return;
      const r = section.getBoundingClientRect();
      const header = document.querySelector("header.sticky")?.getBoundingClientRect().bottom ?? 0;
      if (r.top < header || r.top > window.innerHeight - 120) {
        section.scrollIntoView({ block: "start" });
      }
      const field =
        form === "client"
          ? section.querySelector<HTMLElement>('[data-testid="client-name"]')
          : (domainInput.current ?? section.querySelector<HTMLElement>("input, textarea, select"));
      field?.focus({ preventScroll: true });
    }
    const onJump = (event: Event) => open((event as CustomEvent<ClientForm>).detail);
    const fromHash = () => {
      if (window.location.hash === FORM_HASH.client) open("client");
      else if (window.location.hash === FORM_HASH.domains) open("domains");
    };
    // The arrival hash is read once. The effect runs again when a create
    // refreshes the book (clients.length), and must not reopen a form then.
    if (!arrivalRead.current) {
      arrivalRead.current = true;
      fromHash();
    }
    window.addEventListener(FORM_EVENT, onJump);
    window.addEventListener("hashchange", fromHash);
    return () => {
      window.removeEventListener(FORM_EVENT, onJump);
      window.removeEventListener("hashchange", fromHash);
    };
    // Read once per arrival; the role and the book's emptiness are fixed for
    // the life of the page (a create refreshes it).
  }, [canCreate, clients.length]);

  const clientLimitLine = limits
    ? `The ${limits.plan} plan allows ${limits.maxClients} client${limits.maxClients === 1 ? "" : "s"}, and ${
        limits.clientsUsed !== undefined ? "your workspaces have" : "this workspace has"
      } ${clientsUsed}. Delete one you no longer look after, or move to a plan with more.`
    : null;
  const domainLimitLine =
    domainsAtLimit && limits && domainsUsed !== null
      ? `The ${limits.plan} plan allows ${limits.maxActiveDomains} active domain${limits.maxActiveDomains === 1 ? "" : "s"}, and your workspaces have ${domainsUsed}.`
      : null;

  return (
    <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_320px]">
      <div className="flex min-w-0 flex-col gap-4">
        {limits ? (
          <p className="text-meta text-fg-3" data-testid="client-usage">
            <UsageLine quota="client" used={clientsUsed} limit={limits.maxClients} noun="clients" /> and{" "}
            {domainsUsed !== null ? (
              <UsageLine quota="activeDomain" used={domainsUsed} limit={limits.maxActiveDomains} noun="active domains" />
            ) : (
              // Without the API's count only this workspace's total is known,
              // which is not the active count: say each for what it is.
              <span className="tnum">
                <span className="font-semibold text-fg-2">{domainTotal}</span> domain{domainTotal === 1 ? "" : "s"} in this
                workspace, with up to {limits.maxActiveDomains} active allowed
              </span>
            )}{" "}
            on the {limits.plan} plan
            {limits.clientsUsed !== undefined ? ", counted across every workspace you own" : ""}.
          </p>
        ) : null}

        {refusedHash ? (
          <Notice tone="info" title="Adding clients and domains needs an owner or admin" role="status" testId="create-refused">
            Your role in this workspace can see the client book but not add to it. An owner or admin can add clients and
            domains, or change your role.
          </Notice>
        ) : null}
        {removed ? (
          <Notice tone="ok" title="Client deleted" action={<Button size="sm" variant="ghost" onClick={() => setRemoved(null)}>Dismiss</Button>}>
            {removed}
          </Notice>
        ) : null}
        {changed ? (
          <Notice
            tone="ok"
            title={changed.title}
            role="status"
            action={
              <Button size="sm" variant="ghost" onClick={() => setChanged(null)}>
                Dismiss
              </Button>
            }
          >
            {changed.line}
          </Notice>
        ) : null}

        {clients.length === 0 ? (
          <section role="status" data-testid="state-empty" className="flex flex-col gap-3 border-t border-rule pt-6">
            <h2 className="text-h3 font-bold text-fg">No clients yet</h2>
            <p className="max-w-[60ch] text-body text-fg-2">
              {canCreate
                ? "A client is a company whose mail domains you look after. Start with Add client, then add its domains: each one gets two records to publish, and the Portfolio fills in as reports arrive."
                : "A client is a company whose mail domains you look after. An owner or admin of this workspace adds them, and they appear here with their domains."}
            </p>
          </section>
        ) : (
          <>
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <SearchInput
                aria-label="Filter clients and domains"
                placeholder="Filter clients and domains"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                className="w-full sm:w-[280px]"
              />
              <Segmented
                label="Which domains"
                size="sm"
                value={scope}
                onChange={setScope}
                options={[
                  { value: "all", label: `All ${domainTotal}` },
                  { value: "dns", label: `Needs DNS work ${needsDns}` },
                ]}
              />
              {q || scope === "dns" ? (
                <span className="tnum text-meta text-fg-3" aria-live="polite">
                  {visible.length} of {clients.length} client{clients.length === 1 ? "" : "s"}
                </span>
              ) : null}
            </div>

            {/* A container, so the book follows the width it is given rather
                than the window's (the sidebar and the forms column take their
                share). From 56rem it is a table; below, each client and domain
                stacks, so nothing needs a sideways swipe. */}
            <div className="@container">
            <div className="relative @min-[56rem]:overflow-x-auto">
              <table className="w-full border-collapse text-left text-ui @max-[56rem]:block @min-[56rem]:min-w-[780px]">
                <caption className="sr-only">Clients and their domains</caption>
                <thead className="border-b border-rule-2 @max-[56rem]:hidden">
                  <tr>
                    <th scope="col" className="legend py-2 pl-9 pr-2.5 align-bottom font-semibold">
                      Client and domains
                    </th>
                    <th scope="col" className="legend w-[190px] px-2.5 py-2 align-bottom font-semibold">
                      Ownership
                    </th>
                    <th scope="col" className="legend w-[250px] px-2.5 py-2 align-bottom font-semibold">
                      Policy in DNS
                    </th>
                    <th scope="col" className="legend w-[104px] px-2.5 py-2 align-bottom font-semibold">
                      Added
                    </th>
                    <th scope="col" className="w-[170px] px-2.5 py-2">
                      <span className="sr-only">Actions</span>
                    </th>
                  </tr>
                </thead>
                {visible.length === 0 ? (
                  <tbody className="@max-[56rem]:block">
                    <tr className="@max-[56rem]:block">
                      <td colSpan={5} className="px-3 py-10 text-center text-ui text-fg-3 @max-[56rem]:block">
                        {scope === "dns" && !q ? "Every domain has its ownership verified." : "Nothing matches that filter."}
                      </td>
                    </tr>
                  </tbody>
                ) : (
                  visible.map((c) => {
                    const all = clients.find((x) => x.id === c.id) ?? c;
                    return (
                      <ClientGroup
                        key={c.id}
                        client={c}
                        total={all.domains.length}
                        onAddDomains={canCreate ? () => addDomainsTo(c.id) : null}
                        onDelete={canManage ? () => setRemoving(all) : null}
                        onRename={canManage ? () => setRenaming(all) : null}
                        onMove={(d) => setMoving({ domain: d, client: all })}
                        canMove={canManage && clients.length > 1}
                        canSwitch={canManage}
                      />
                    );
                  })
                )}
              </table>
            </div>
            </div>
            <p className="max-w-[90ch] text-meta text-fg-3">
              Each client&rsquo;s report address goes in the rua tag of the DMARC record on every domain under it.
              Domains whose ownership record is not live yet open on their setup page.
            </p>
          </>
        )}
      </div>

      {canCreate ? (
        // From lg the forms sit beside the book. Below lg they are not drawn
        // in the page at all: the header and each client row open the same
        // components in the dialog below, instead of a form after the list.
        <div ref={formsRef} className="hidden flex-col gap-8 self-start lg:sticky lg:top-[104px] lg:flex">
          <div id="add-client" data-client-form="client" className="lg:scroll-mt-[68px]">
            <AddClient
              organizationId={organizationId}
              atLimit={atLimit}
              limitLine={clientLimitLine}
              onCreated={(c) => {
                setJustCreated({ id: c.id, name: c.name });
                setTarget(c.id);
              }}
            />
          </div>
          <div id="add-domains" data-client-form="domains" className="border-t border-rule pt-7 lg:scroll-mt-[68px]">
            <AddDomains
              ref={domainInput}
              organizationId={organizationId}
              clients={choices}
              target={effectiveTarget}
              onTarget={setTarget}
              domainLimit={domainLimitLine}
            />
          </div>
        </div>
      ) : (
        <p className="self-start text-ui text-fg-3 lg:border-t lg:border-rule lg:pt-3" data-testid="create-role-note">
          Adding clients and domains needs an owner or admin of this workspace.
        </p>
      )}

      {canCreate ? (
        <Dialog
          open={dialog !== null}
          onClose={() => {
            setDialog(null);
            setAddedInDialog(null);
            // A dismissed form must not come back on a refresh: drop the
            // #add-client or #add-domains that opened it. A fresh link (the
            // Portfolio's Add domain) carries its own hash and still opens it.
            const { hash, pathname, search } = window.location;
            if (hash === FORM_HASH.client || hash === FORM_HASH.domains) {
              window.history.replaceState(window.history.state, "", pathname + search);
            }
          }}
          title={dialog === "client" ? "Add a client" : "Add domains"}
          testId="client-form-dialog"
        >
          {dialog === "client" ? (
            <AddClient
              titled={false}
              organizationId={organizationId}
              atLimit={atLimit}
              limitLine={clientLimitLine}
              onCreated={(c) => {
                setJustCreated({ id: c.id, name: c.name });
                setTarget(c.id);
                // "Create a client, then give it a domain": the domain form,
                // pointed at the new client, takes the dialog's place.
                setAddedInDialog(c.name);
                setDialog("domains");
              }}
            />
          ) : dialog === "domains" ? (
            <div className="flex flex-col gap-4">
              {addedInDialog ? (
                <p role="status" className="flex items-baseline gap-2 text-ui text-fg-2">
                  <span aria-hidden className="block size-2 shrink-0 translate-y-[-1px] bg-ok" />
                  <span>
                    <span className="font-semibold text-ok">{addedInDialog} added.</span> Add its first domain now, or close
                    this and come back to it.
                  </span>
                </p>
              ) : null}
              <AddDomains
                titled={false}
                organizationId={organizationId}
                clients={choices}
                target={effectiveTarget}
                onTarget={setTarget}
                domainLimit={domainLimitLine}
              />
            </div>
          ) : null}
        </Dialog>
      ) : null}

      <DeleteClientDialog
        organizationId={organizationId}
        client={removing}
        productName={productName}
        onClose={() => setRemoving(null)}
        onDeleted={(line) => {
          setRemoving(null);
          setRemoved(line);
        }}
      />

      <RenameClientDialog
        organizationId={organizationId}
        client={renaming}
        onClose={() => setRenaming(null)}
        onRenamed={(line) => {
          setRenaming(null);
          setChanged({ title: "Client renamed", line });
        }}
      />

      <MoveDomainDialog
        organizationId={organizationId}
        domain={moving ? { id: moving.domain.id, name: moving.domain.name } : null}
        from={moving ? { id: moving.client.id, name: moving.client.name } : { id: "", name: "" }}
        clients={clients.map((c) => ({ id: c.id, name: c.name }))}
        onClose={() => setMoving(null)}
        onMoved={(result) => {
          setMoving(null);
          setChanged({ title: "Domain moved", line: movedLine(result) });
        }}
      />
    </div>
  );
}

/**
 * One client: its heading row (origin, name, rua address, actions) and a row
 * per domain, joined by the client's line. The switch link must stay in the
 * heading row, the first row that names the client.
 */
function ClientGroup({
  client: c,
  total,
  onAddDomains,
  onDelete,
  onRename,
  onMove,
  canMove,
  canSwitch,
}: {
  client: ClientView;
  /** Every domain the client has, whatever the filter leaves. */
  total: number;
  /** Null for a role that cannot create domains: the link is not offered. */
  onAddDomains: (() => void) | null;
  /** Null for a role that cannot delete clients (owner and admin can). */
  onDelete: (() => void) | null;
  /** Null for a role that cannot rename clients (owner and admin can). */
  onRename: (() => void) | null;
  onMove: (domain: DomainView) => void;
  /** False while there is only one client, or for a role that cannot move. */
  canMove: boolean;
  /** Whether Switch provider is offered: importing a switch is `domain:create`. */
  canSwitch: boolean;
}) {
  const hasRows = c.domains.length > 0;
  const line = clientLine(c.id);
  // A dialog opened from the More menu returns focus to whatever held it when
  // it opened. The menu is still closing then, so put focus on More first:
  // Escape or Close in the dialog lands back on it.
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const later = (run: () => void) => () =>
    window.setTimeout(() => {
      moreRef.current?.focus();
      run();
    }, 0);
  return (
    <tbody data-client-id={c.id} className="@max-[56rem]:block">
      <tr className="@max-[56rem]:block">
        <th scope="rowgroup" colSpan={5} className="relative px-2.5 pb-1.5 pl-9 pt-6 text-left align-top font-normal @max-[56rem]:block @max-[56rem]:pr-0">
          {/* The client's line runs down from its origin to the last domain. */}
          <span aria-hidden className={clsx("absolute bottom-[-1px] top-[33px]", LINE, hasRows ? line : "border-l-[3px] border-dashed border-fg-4")} />
          <span aria-hidden className="absolute left-[9px] top-[27px] size-[14px] rounded-full border-[3px] border-fg bg-paper" />
          <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
            <div className="min-w-0">
              <p className="flex flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <span className="min-w-0 text-body font-bold text-fg [overflow-wrap:anywhere]">{c.name}</span>
                <span className="tnum text-meta text-fg-3">
                  {total} domain{total === 1 ? "" : "s"}
                </span>
                {c.domains.length > 0 ? (
                  // Where this client is up to, before a client call: its
                  // domains by policy, and how many are at reject.
                  <span className="inline-flex items-center gap-2 self-center" data-testid={`client-enforcement-${c.id}`}>
                    <EnforcementBar policies={c.domains.map((d) => d.policy)} thin className="w-[72px]" />
                    <span className="tnum text-meta text-fg-3">
                      {c.domains.filter((d) => d.policy?.toLowerCase() === "reject").length} of {c.domains.length} at reject
                    </span>
                  </span>
                ) : null}
                {c.trustSlug ? (
                  <a
                    href={`/trust/${c.trustSlug}`}
                    target="_blank"
                    rel="noreferrer"
                    className="link inline-flex items-center gap-1 text-meta font-semibold"
                  >
                    Trust Center <External size={11} />
                  </a>
                ) : null}
              </p>
              <p data-copy-scope className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-meta">
                <span className="text-fg-3">Report address</span>
                <code data-copy-value className="data break-all text-fg">
                  {c.reportAddress}
                </code>
                <CopyButton value={c.reportAddress} label={`Copy the report address for ${c.name}`} testId={`copy-report-address-${c.id}`} />
              </p>
            </div>
            <div className="-mr-1 flex flex-wrap items-center gap-0.5 @max-[56rem]:-ml-2.5 @max-[56rem]:mr-0">
              {onAddDomains ? (
                <Button size="sm" variant="ghost" onClick={onAddDomains} aria-label={`Add domains to ${c.name}`}>
                  <Plus size={13} /> Add domains
                </Button>
              ) : null}
              <ButtonLink
                href={`/clients/reports?client=${encodeURIComponent(c.id)}`}
                size="sm"
                variant="ghost"
                data-testid={`monthly-reports-${c.id}`}
                aria-label={`Monthly reports for ${c.name}`}
              >
                Monthly reports
              </ButtonLink>
              {canSwitch ? (
                <ButtonLink
                  href={`/clients/switch?client=${encodeURIComponent(c.id)}`}
                  size="sm"
                  variant="ghost"
                  data-testid={`switch-domains-${c.id}`}
                  aria-label={`Switch provider for ${c.name}: move its domains from another DMARC provider`}
                  title="Move this client's domains from another DMARC provider"
                >
                  Switch provider
                </ButtonLink>
              ) : null}
              {/* Rare actions: buttons where the table fits, a More menu where
                  the book stacks. */}
              {onRename ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={onRename}
                  data-testid={`rename-client-${c.id}`}
                  aria-label={`Rename ${c.name}`}
                  className="@max-[56rem]:hidden"
                >
                  Rename
                </Button>
              ) : null}
              {onDelete ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={onDelete}
                  data-testid="delete-client"
                  aria-label={`Delete ${c.name}`}
                  className="@max-[56rem]:hidden"
                >
                  Delete
                </Button>
              ) : null}
              {onRename || onDelete ? (
                <MenuRoot modal={false}>
                  <MenuTrigger
                    ref={moreRef}
                    className={buttonClass("ghost", "sm", "@min-[56rem]:hidden")}
                    aria-label={`More actions for ${c.name}`}
                    data-testid={`client-more-${c.id}`}
                  >
                    <span className="inline-flex items-center gap-1">
                      More <ChevronDown size={13} />
                    </span>
                  </MenuTrigger>
                  <MenuContent align="end" className="min-w-[180px]">
                    {onRename ? <MenuItem onSelect={later(onRename)}>Rename</MenuItem> : null}
                    {onDelete ? (
                      <MenuItem tone="danger" onSelect={later(onDelete)}>
                        Delete
                      </MenuItem>
                    ) : null}
                  </MenuContent>
                </MenuRoot>
              ) : null}
            </div>
          </div>
        </th>
      </tr>
      {hasRows ? (
        c.domains.map((d, i) => (
          <DomainRow
            key={d.id}
            domain={d}
            line={line}
            last={i === c.domains.length - 1}
            onMove={canMove ? () => onMove(d) : null}
          />
        ))
      ) : (
        <tr className="border-b border-rule @max-[56rem]:block">
          <td colSpan={5} className="relative py-2.5 pl-9 pr-2.5 text-meta text-fg-3 @max-[56rem]:block">
            <span aria-hidden className={clsx("absolute top-[-1px] h-[16px] border-l-[3px] border-dashed border-fg-4", LINE)} />
            <span aria-hidden className="absolute left-[11px] top-[13px] size-[10px] rounded-full border-[2.5px] border-rule-2 bg-paper" />
            No domains yet.
            {onAddDomains ? (
              <>
                {" "}
                <button type="button" className="link font-semibold" onClick={onAddDomains}>
                  Add the first
                </button>
              </>
            ) : null}
          </td>
        </tr>
      )}
    </tbody>
  );
}

function DomainRow({
  domain: d,
  line,
  last,
  onMove,
}: {
  domain: DomainView;
  /** The client's line colour, a bg-route-* class. */
  line: string;
  last: boolean;
  /** Null while there is no other client to move it to. */
  onMove: (() => void) | null;
}) {
  const own = OWNERSHIP[d.status];
  const live = d.status === "VERIFIED";
  return (
    // Where the book stacks, the row is a wrapping line of its own: the name
    // across the top, then ownership, policy and the date, then the links. The
    // row, not the name cell, holds the client's line then, so it runs the
    // row's full height.
    <tr
      data-domain-id={d.id}
      className="border-b border-rule align-baseline @max-[56rem]:relative @max-[56rem]:flex @max-[56rem]:flex-wrap @max-[56rem]:items-center @max-[56rem]:gap-x-4 @max-[56rem]:gap-y-1.5 @max-[56rem]:pb-2.5 @max-[56rem]:pl-9 @max-[56rem]:pt-2"
    >
      <td className="relative py-2 pl-9 pr-2.5 @max-[56rem]:static @max-[56rem]:basis-full @max-[56rem]:p-0">
        <span aria-hidden className={clsx("absolute top-[-1px]", line, LINE, last ? "h-[19px]" : "bottom-[-1px]")} />
        <span
          aria-hidden
          className={clsx(
            "absolute left-[11px] top-[12px] size-[10px] rounded-full border-[2.5px] bg-paper",
            live ? "border-fg" : "border-rule-2",
          )}
        />
        <Link
          href={live ? domainHref(d.slug) : onboardingHref(d.slug)}
          className="data font-semibold text-fg [overflow-wrap:anywhere] hover:text-act hover:underline"
        >
          {d.name}
        </Link>
      </td>
      <td className="px-2.5 py-2 @max-[56rem]:p-0">
        <OwnershipWord status={d.status} label={own.label} hint={own.hint} />
      </td>
      <td className="px-2.5 py-2 @max-[56rem]:flex @max-[56rem]:items-center @max-[56rem]:gap-2 @max-[56rem]:p-0">
        <span className="legend hidden @max-[56rem]:inline">Policy</span>
        <PolicyStrip
          inline
          policy={d.policy}
          emptyLabel="not scanned yet"
          title={d.scannedLabel ? `Read from DNS on ${d.scannedLabel}` : "DNS has not been scanned for this domain yet"}
        />
      </td>
      <td className="tnum whitespace-nowrap px-2.5 py-2 text-meta text-fg-3 @max-[56rem]:p-0">
        <span className="hidden @max-[56rem]:inline">Added </span>
        {d.addedLabel ?? <Nil label="not recorded" />}
      </td>
      <td className="whitespace-nowrap px-2.5 py-2 text-right text-meta @max-[56rem]:basis-full @max-[56rem]:p-0 @max-[56rem]:text-left">
        {/* Taller targets where the book stacks: a thumb, not a pointer. */}
        <Link href={onboardingHref(d.slug)} className="link font-semibold @max-[56rem]:inline-block @max-[56rem]:py-1.5">
          Setup
        </Link>
        <span aria-hidden className="px-1.5 text-fg-4">
          ·
        </span>
        <Link href={domainHref(d.slug)} className="link font-semibold @max-[56rem]:inline-block @max-[56rem]:py-1.5">
          Evidence
        </Link>
        {onMove ? (
          <>
            <span aria-hidden className="px-1.5 text-fg-4">
              ·
            </span>
            <button
              type="button"
              className="link font-semibold @max-[56rem]:py-1.5"
              onClick={onMove}
              data-testid={`move-domain-${d.id}`}
              aria-label={`Move ${d.name} to another client`}
            >
              Move
            </button>
          </>
        ) : null}
      </td>
    </tr>
  );
}

/** Ownership as a state word with its shape: square live, ring awaited, diamond gone. */
function OwnershipWord({ status, label, hint }: { status: DomainStatus; label: string; hint: string }) {
  return (
    <span
      title={hint}
      className={clsx(
        "inline-flex items-center gap-1.5 whitespace-nowrap text-meta font-semibold",
        status === "VERIFIED" ? "text-ok" : status === "FAILED" ? "text-fail" : "text-warn",
      )}
    >
      <span
        aria-hidden
        className={clsx(
          "block shrink-0",
          status === "VERIFIED" && "size-2 bg-ok",
          status === "FAILED" && "size-[7px] rotate-45 bg-fail",
          status === "PENDING" && "size-[9px] rounded-full border-2 border-warn-mark",
        )}
      />
      {label}
    </span>
  );
}

function DeleteClientDialog({
  organizationId,
  client,
  productName,
  onClose,
  onDeleted,
}: {
  organizationId: string;
  client: ClientView | null;
  productName: string;
  onClose: () => void;
  onDeleted: (line: string) => void;
}) {
  const router = useRouter();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<{ message: string; portal: boolean } | null>(null);
  const [shownFor, setShownFor] = useState<string | null>(null);
  const [hosted, setHosted] = useState<HostedDeletionPreview[]>([]);
  const [managedSpf, setManagedSpf] = useState<ManagedSpfDeletionPreview[]>([]);
  const [counts, setCounts] = useState<DeletionSummary | null>(null);

  useEffect(() => {
    if (!client) {
      setHosted([]);
      setManagedSpf([]);
      setCounts(null);
      return;
    }
    let active = true;
    setCounts(null);
    previewWorkspaceDeletion(organizationId, client.id)
      .then((result) => {
        if (active && result.ok) {
          setHosted(result.data.hostedDmarc ?? []);
          setManagedSpf(result.data.managedSpf ?? []);
          setCounts(result.data.summary);
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [client, organizationId]);

  // A fresh dialog per client: reset the typed name and any refusal.
  if (client && client.id !== shownFor) {
    setShownFor(client.id);
    setTyped("");
    setError(null);
  }

  const n = client?.domains.length ?? 0;
  const needsName = n > 0;
  const confirmed = !needsName || typed.trim().toLowerCase() === client?.name.toLowerCase();

  async function run() {
    if (!client || !confirmed || busy) return;
    setBusy(true);
    setError(null);
    const res = await deleteClient(organizationId, client.id);
    setBusy(false);
    if (!res.ok) {
      setError({ message: res.error.message ?? "The client could not be deleted.", portal: res.error.code === "PORTAL_ACCESS_STILL_GRANTED" });
      return;
    }
    onDeleted(`${res.data.deleted} was deleted, with ${summarise(res.data.summary)}.`);
    router.refresh();
  }

  return (
    <Dialog
      open={client !== null}
      onClose={busy ? () => {} : onClose}
      title={client ? `Delete ${client.name}?` : ""}
      testId="delete-client-confirm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button variant="danger" onClick={run} disabled={!confirmed} busy={busy} busyLabel="Deleting" data-testid="delete-client-confirm-button">
            {n > 0 ? "Delete the client and its evidence" : "Delete the client"}
          </Button>
        </>
      }
    >
      {client ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
          className="flex flex-col gap-3"
        >
          {n === 0 ? (
            <p className="text-body text-fg-2">The client has no domains, so nothing else is attached. This cannot be undone.</p>
          ) : (
            <>
              <p className="text-body text-fg-2">
                This deletes the client and its {n} domain{n === 1 ? "" : "s"}, with every report, forensic report, scan,
                alert, digest and share link attached to them. Live share links stop working. This cannot be undone.
              </p>
              <p className="text-ui text-fg-2" data-testid="delete-client-counts">
                <span className="font-semibold text-fg">What goes:</span>{" "}
                {counts ? summarise(counts) : "counting what is attached…"}
              </p>
              <ul className="data flex max-h-[140px] flex-col gap-0.5 overflow-y-auto border-y border-rule py-2 text-meta text-fg">
                {client.domains.map((d) => (
                  <li key={d.id}>{d.name}</li>
                ))}
              </ul>
              {hosted.length > 0 ? (
                <div className="rounded-[10px] border border-warn/30 bg-warn-wash p-3">
                  <p className="font-semibold text-fg">These domains read their DMARC record from {productName}.</p>
                  <p className="mt-1 text-meta text-fg-2">
                    Publish this TXT at your DNS host and remove the CNAME first, or the domain will have no DMARC record
                    once it is deleted here.
                  </p>
                  <div className="mt-3 flex flex-col gap-3">
                    {hosted.map((record) => (
                      <div key={record.domain}>
                        <p className="data mb-1 text-meta font-semibold text-fg">{record.domain}</p>
                        <DnsRecord
                          type="TXT"
                          host={record.republish.host}
                          zone={record.republish.host.replace(/^_dmarc\./, "")}
                          value={record.republish.value}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              {managedSpf.length > 0 ? (
                <div className="rounded-[10px] border border-warn/30 bg-warn-wash p-3">
                  <p className="font-semibold text-fg">These domains&rsquo; SPF records are managed by {productName}.</p>
                  <p className="mt-1 text-meta text-fg-2">
                    Publish this TXT at your DNS host and remove the redirect to {productName} first, or the domain will
                    lose its SPF record once it is deleted here.
                  </p>
                  <div className="mt-3 flex flex-col gap-3">
                    {managedSpf.map((record) => (
                      <div key={record.domain}>
                        <p className="data mb-1 text-meta font-semibold text-fg">{record.domain}</p>
                        <DnsRecord
                          type="TXT"
                          host={record.republish.host}
                          zone={record.republish.host}
                          value={record.republish.value}
                        />
                      </div>
                    ))}
                  </div>
                </div>
              ) : null}
              <label htmlFor="delete-client-name" className="text-meta font-semibold text-fg-2">
                Type <span className="text-fg">{client.name}</span> to confirm
              </label>
              <Input id="delete-client-name" size="lg" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" />
            </>
          )}
          {error ? (
            <div role="alert" data-testid="delete-client-error" className="text-ui text-fail">
              <p className="font-semibold">{error.message}</p>
              {error.portal ? (
                <ButtonLink href="/settings/portal" size="sm" className="mt-2">
                  Open portal access
                </ButtonLink>
              ) : null}
            </div>
          ) : null}
        </form>
      ) : null}
    </Dialog>
  );
}

const SLUG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/**
 * Renaming a client. The name is what every screen, report and portal page
 * shows; the slug is the short handle integrations may look the client up by.
 * Neither touches DNS: the report address is built from the client's own
 * token, so nothing published changes.
 */
function RenameClientDialog({
  organizationId,
  client,
  onClose,
  onRenamed,
}: {
  organizationId: string;
  client: ClientView | null;
  onClose: () => void;
  onRenamed: (line: string) => void;
}) {
  const router = useRouter();
  const [shownFor, setShownFor] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (client && client.id !== shownFor) {
    setShownFor(client.id);
    setName(client.name);
    setSlug(client.slug);
    setError(null);
  }
  if (!client && shownFor !== null) {
    setShownFor(null);
  }

  const trimmedName = name.trim();
  const trimmedSlug = slug.trim();
  const nameOk = trimmedName.length >= 2 && trimmedName.length <= 100;
  const slugOk = trimmedSlug.length >= 2 && trimmedSlug.length <= 60 && SLUG_PATTERN.test(trimmedSlug);
  const slugChanged = client !== null && trimmedSlug !== client.slug;
  const nameChanged = client !== null && trimmedName !== client.name;
  const canSave = Boolean(client && nameOk && slugOk && (slugChanged || nameChanged) && !busy);

  async function run() {
    if (!client || !canSave) return;
    setBusy(true);
    setError(null);
    const res = await renameClient(organizationId, client.id, {
      ...(nameChanged ? { name: trimmedName } : {}),
      ...(slugChanged ? { slug: trimmedSlug } : {}),
    });
    setBusy(false);
    if (!res.ok) {
      setError(res.error.message ?? "The client could not be renamed. Nothing changed.");
      return;
    }
    const parts: string[] = [];
    if (nameChanged) parts.push(`${client.name} is now ${res.data.client.name}.`);
    if (slugChanged) parts.push(`Its slug is now ${res.data.client.slug}.`);
    onRenamed(parts.join(" "));
    router.refresh();
  }

  return (
    <Dialog
      open={client !== null}
      onClose={busy ? () => {} : onClose}
      title={client ? `Rename ${client.name}` : ""}
      testId="rename-client-confirm"
      footer={
        <>
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            variant="primary"
            onClick={run}
            disabled={!canSave}
            busy={busy}
            busyLabel="Saving"
            data-testid="rename-client-confirm-button"
          >
            Save
          </Button>
        </>
      }
    >
      {client ? (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run();
          }}
          className="flex flex-col gap-4"
        >
          <Field
            label="Client name"
            error={trimmedName.length > 0 && !nameOk ? "Between 2 and 100 characters." : undefined}
          >
            <Input size="lg" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          </Field>
          <Field
            label="Slug"
            hint="Lowercase letters, digits and single hyphens."
            error={trimmedSlug.length > 0 && !slugOk ? "Lowercase letters, digits and single hyphens, 2 to 60 characters." : undefined}
          >
            <Input
              size="lg"
              mono
              value={slug}
              onChange={(e) => setSlug(e.target.value)}
              autoComplete="off"
              autoCapitalize="none"
              spellCheck={false}
            />
          </Field>
          <p className="text-meta text-fg-3">
            Nothing in DNS changes: the report address, the domains and the Trust Center link stay as they are.
            {slugChanged ? " An integration that looks this client up by its slug needs the new one; the client id does not change." : ""}
          </p>
          {error ? (
            <p role="alert" className="text-ui font-medium text-fail">
              {error}
            </p>
          ) : null}
        </form>
      ) : null}
    </Dialog>
  );
}
