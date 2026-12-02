import type { Metadata } from "next";
import { redirect } from "next/navigation";
import { getSessionUser, listClients } from "@/lib/api";
import { getPlanCatalog, getWorkspaceEntitlements, listAlertEvents, listAlertRules, listWorkspaceMembers } from "@/lib/api-ops";
import { eventState, isMetric, minutesLabel, nextReminderAt, valueWithUnit } from "@/lib/alert-rules";
import { featureOf, includedFrom } from "@/lib/entitlements";
import { instantLabel } from "@/lib/instant";
import { resolveActiveWorkspace } from "@/lib/session";
import { strongestRole } from "@/lib/settings-map";
import { canUpdateReports } from "@/lib/report-roles";
import type { AlertEventRow, AlertRuleRow, WorkspaceMemberRow } from "@/lib/types";
import { AlertActivity } from "@/components/harbor/alert-activity";
import { AlertEvents, type EventView } from "@/components/harbor/alert-events";
import { AlertRuleComposer, NewAlertRuleAction } from "@/components/harbor/alert-rule-composer";
import { AlertRuleForm, type MemberChoice } from "@/components/harbor/alert-rule-form";
import { AlertRules, type RuleView } from "@/components/harbor/alert-rules";
import { AppShell } from "@/components/harbor/app-shell";
import { OpsSection, StateMark } from "@/components/harbor/ops-parts";
import { PageHeader } from "@/components/harbor/page-header";
import { PlanUnknown } from "@/components/harbor/plan-refusal";
import { RefreshButton } from "@/components/harbor/refresh-button";
import { ErrorState, UpgradeNotice } from "@/components/ui/states";

export const metadata: Metadata = { title: "Alerts" };

function memberChoice(m: WorkspaceMemberRow): MemberChoice {
  return {
    userId: m.userId ?? m.user?.id ?? m.id,
    label: m.user?.name || m.user?.email || "A workspace member",
    email: m.user?.email ?? null,
    role: m.role,
  };
}

/**
 * /alerts — what fired, what is watching, and a new watch.
 *
 * Read top to bottom the way an operator works it at 9am: the open events
 * first (what needs a person now, with how far each has escalated and when it
 * will remind again), then the rules that produced them, then the form to add
 * one. Everything said about a metric comes from lib/alert-rules.ts, which is
 * the API's own definition written down once.
 *
 * Each event carries who its rule tells and, once acknowledged, who took it
 * (the list's own acknowledgedById, named from the member list). The header
 * and the rules list also say which domains no enabled rule watches, worked
 * out from the client list and the rules: the gap to close first.
 *
 * Plan gating follows the API, not a guess: reading rules and events needs no
 * feature, so a workspace whose plan lost alerting still sees its history and
 * can acknowledge; changing or creating rules needs alerts.email (and
 * alerts.spoofing for the new-source metric). An unreadable plan is said as
 * unknown, never as "not included".
 */
export default async function AlertsPage() {
  const { workspaces, active } = await resolveActiveWorkspace();
  if (!active) redirect("/welcome");

  const [entitlements, clients, rules, events, members, me, catalog] = await Promise.all([
    getWorkspaceEntitlements(active.id).catch(() => null),
    listClients(active.id).catch(() => null),
    listAlertRules(active.id).catch(() => null),
    listAlertEvents(active.id).catch(() => null),
    listWorkspaceMembers(active.id)
      .then((r) => r.members ?? [])
      .catch(() => null),
    getSessionUser().catch(() => null),
    getPlanCatalog().catch(() => null),
  ]);

  const alerting = featureOf(entitlements, "alerts.email");
  const spoofing = featureOf(entitlements, "alerts.spoofing");
  // Creating, changing and deleting rules is report:update in the API
  // (alert.routes.ts): owner, admin and analyst. A viewer reads and
  // acknowledges only. An unread roster offers the controls, as the rest of
  // the console does; the API still decides.
  const myRole = me && members ? strongestRole(members.find((m) => (m.userId ?? m.user?.id) === me.id)?.role) : null;
  const canWriteRules = canUpdateReports(myRole);
  const memberChoices = (members ?? []).map(memberChoice);
  const memberName = new Map(memberChoices.map((m) => [m.userId, m.label]));
  const ruleById = new Map<string, AlertRuleRow>((rules?.items ?? []).map((r) => [r.id, r]));
  const slugById = new Map((clients ?? []).flatMap((c) => c.domains.map((d) => [d.id, d.slug] as const)));
  const clientByDomain = new Map((clients ?? []).flatMap((c) => c.domains.map((d) => [d.id, c.name] as const)));

  const eventViews: EventView[] = (events?.items ?? []).map((e: AlertEventRow & { acknowledgedById?: string | null }) => {
    const rule = ruleById.get(e.ruleId);
    const next = nextReminderAt(e, rule);
    return {
      clientName: clientByDomain.get(e.domainId) ?? null,
      recipientNames: rule ? rule.recipients.map((x) => memberName.get(x.userId) ?? "A former member") : [],
      // The list carries the acknowledging person's id; a key or a former
      // member has no name to show, so none is claimed.
      handledBy: e.acknowledgedById ? (memberName.get(e.acknowledgedById) ?? null) : null,
      id: e.id,
      ruleName: e.rule?.name ?? rule?.name ?? "A deleted rule",
      domainName: e.domain.name,
      domainSlug: e.domain.slug,
      summary: e.summary,
      observed: isMetric(e.metric) ? valueWithUnit(e.metric, e.observedValue) : String(e.observedValue),
      threshold: isMetric(e.metric) ? valueWithUnit(e.metric, e.threshold) : String(e.threshold),
      state: eventState(e),
      firedLabel: instantLabel(e.triggeredAt),
      handledLabel: e.resolvedAt ? instantLabel(e.resolvedAt) : e.acknowledgedAt ? instantLabel(e.acknowledgedAt) : null,
      stale: Boolean(e.staleAt),
      reminderLevel: e.reminderLevel,
      maxReminders: rule?.maxReminderLevel ?? null,
      nextReminderLabel: next ? instantLabel(next.toISOString()) : null,
    };
  });

  const ruleViews: RuleView[] = (rules?.items ?? []).map((r) => ({
    ...r,
    clientName: clientByDomain.get(r.domainId) ?? null,
    domainSlug: slugById.get(r.domainId) ?? null,
    lastFiredLabel: r.lastTriggeredAt ? instantLabel(r.lastTriggeredAt) : null,
    recipientNames: r.recipients.map((x) => memberName.get(x.userId) ?? "A former member"),
    cooldownLabel: minutesLabel(r.cooldownMinutes),
  }));

  const today = new Date().toISOString().slice(0, 10);
  const open = eventViews.filter((e) => e.state === "open").length;
  const enabled = ruleViews.filter((r) => r.enabled).length;
  const domainGroups = (clients ?? [])
    .filter((c) => c.domains.length > 0)
    // In name order within each client: the API lists them as they were
    // created, so with a few hundred domains the one wanted was somewhere in
    // an unsorted list (session 7).
    .map((c) => ({
      clientName: c.name,
      domains: c.domains
        .map((d) => ({ id: d.id, name: d.name }))
        .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true })),
    }));
  // Which domains no enabled rule is watching: the gap an MSP closes first.
  const allDomains = (clients ?? []).flatMap((c) => c.domains);
  const watchedIds = new Set(ruleViews.filter((r) => r.enabled).map((r) => r.domainId));
  const unwatched = allDomains.filter((d) => !watchedIds.has(d.id)).map((d) => d.name);
  // The header's New alert rule, offered only where the form can be used: a
  // role that may write rules, a plan that is not known to lack alerting, the
  // domains and members the form offers, and at least one domain to watch.
  const canCreate =
    canWriteRules && alerting !== false && clients !== null && members !== null && domainGroups.length > 0;
  const formProps = {
    organizationId: active.id,
    domainGroups,
    members: memberChoices,
    defaultRecipient: me?.id ?? memberChoices[0]?.userId ?? null,
    spoofing,
    spoofingFrom: includedFrom(catalog, "alerts.spoofing"),
  };

  return (
    <AppShell workspaces={workspaces} activeWorkspace={active} trail={[{ label: "Alerts" }]}>
      <div className="flex flex-col gap-10">
        <PageHeader
          title="Alerts"
          lede="What fired, who it tells, and how far each open event has escalated. An unacknowledged event reminds again after each cooldown, up to its rule's limit, then rolls up to the workspace owner."
          meta={
            events && rules ? (
              <>
                <span className="inline-flex items-center gap-1.5">
                  {/* An open event waits for a person: a warning, not a failure. */}
                  <StateMark shape="ring" tone={open > 0 ? "warn" : "void"} />
                  <span className={open > 0 ? "tnum font-semibold text-warn" : "tnum font-semibold text-fg-2"}>{open}</span> open event
                  {open === 1 ? "" : "s"}
                </span>
                <span>
                  <span className="tnum font-semibold text-fg-2">{enabled}</span> of <span className="tnum">{ruleViews.length}</span> rule
                  {ruleViews.length === 1 ? "" : "s"} watching
                </span>
                {clients && allDomains.length > 0 ? (
                  <span>
                    <span className="tnum font-semibold text-fg-2">{allDomains.length - unwatched.length}</span> of{" "}
                    <span className="tnum">{allDomains.length}</span> domain{allDomains.length === 1 ? "" : "s"} watched
                  </span>
                ) : null}
              </>
            ) : null
          }
          actions={
            <>
              {/* First, so on a phone it sits straight under the title, ahead of every event. */}
              {canCreate ? <NewAlertRuleAction /> : null}
              <RefreshButton />
            </>
          }
        />

        {entitlements === null ? <PlanUnknown what="alerting" /> : null}

        <OpsSection
          id="events-head"
          title="Events"
          meta={events && open > 0 ? `${open} waiting for someone to acknowledge` : null}
        >
          {events === null ? (
            <ErrorState what="the alert events" detail="This is a connection or API problem, not a quiet workspace." />
          ) : (
            <>
              {events.items.length > 0 ? (
                <AlertActivity
                  today={today}
                  truncated={events.hasMore}
                  events={events.items.map((e) => ({ triggeredAt: e.triggeredAt, handled: Boolean(e.acknowledgedAt || e.resolvedAt) }))}
                />
              ) : null}
              <AlertEvents
              organizationId={active.id}
              events={eventViews}
              truncated={events.hasMore}
              watching={enabled > 0}
              canAcknowledge={canWriteRules}
              />
            </>
          )}
        </OpsSection>

        <div className="grid gap-x-12 gap-y-10 lg:grid-cols-[minmax(0,1fr)_380px]">
          <OpsSection
            id="rules-head"
            title="Rules"
            meta={rules && ruleViews.length > 0 ? "What is watched, and who it wakes" : null}
          >
            {rules === null ? (
              <ErrorState what="the alert rules" detail="This is a connection or API problem; no rule was changed." />
            ) : (
              <AlertRules
                organizationId={active.id}
                rules={ruleViews}
                members={memberChoices}
                editable={alerting === true && canWriteRules}
                readOnlyReason={
                  canWriteRules ? undefined : "Rules are read-only for your role: owners, admins and analysts change them."
                }
                unwatched={clients ? unwatched : undefined}
              />
            )}
          </OpsSection>

          <aside className="flex flex-col gap-3 self-start lg:sticky lg:top-[104px]">
            {alerting === false ? (
              <UpgradeNotice
                message={`Alert rules are not included in this workspace's plan. They are ${includedFrom(catalog, "alerts.email")}.`}
                feature="alerts.email"
                context="Existing events stay readable and can still be acknowledged. Rules kept from an earlier plan stay listed."
              />
            ) : clients === null || members === null ? (
              <ErrorState
                what={clients === null ? "the domain list" : "the member list"}
                detail="The new-rule form needs both to offer domains and recipients."
              />
            ) : !canWriteRules ? (
              <section className="flex flex-col gap-2" data-testid="alert-rule-read-only">
                <h2 className="display text-h3 text-fg">New alert rule</h2>
                <p className="text-ui text-fg-2">
                  Owners, admins and analysts create and change alert rules. You are a {myRole}: you can read every event
                  and rule here.
                </p>
              </section>
            ) : domainGroups.length === 0 ? (
              // Says so at every width: there is no form to open yet.
              <AlertRuleForm {...formProps} />
            ) : (
              <AlertRuleComposer {...formProps} />
            )}
          </aside>
        </div>
      </div>
    </AppShell>
  );
}
