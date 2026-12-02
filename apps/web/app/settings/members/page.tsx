import type { Metadata } from "next";
import { getPlanCatalog, getWorkspaceEntitlements, getWorkspaceSecurity, listPendingInvitations } from "@/lib/api-ops";
import { instantLabel } from "@/lib/instant";
import { splitInvitations } from "@/lib/invitations";
import { settingsContext } from "@/lib/settings-context";
import { mayChange } from "@/lib/settings-map";
import { SettingsFrame } from "@/components/harbor/settings/frame";
import { InviteMemberAction, MembersBoard, type InvitationView, type MemberView, type Seats } from "@/components/harbor/settings/members";
import { limitReached } from "@/lib/entitlements";
import { ErrorState } from "@/components/ui/states";

export const metadata: Metadata = { title: "Members and roles" };

/**
 * /settings/members — the roster, the invitations, and the role table.
 *
 * The plan's team-member limit is counted the way the API counts it before it
 * refuses an invitation: members of this workspace plus invitations still
 * open. At the limit the invite form gives way to the limit itself, and the
 * open invitations stay listed so one can be withdrawn to free a place.
 */
export default async function MembersPage() {
  const ctx = await settingsContext();
  const now = Date.now();
  const [split, security, entitlements, catalog] = await Promise.all([
    listPendingInvitations(ctx.active.id)
      .then((list) => splitInvitations(list ?? [], now))
      .catch(() => null),
    ctx.role === "owner" ? getWorkspaceSecurity(ctx.active.id).catch(() => null) : Promise.resolve(null),
    getWorkspaceEntitlements(ctx.active.id).catch(() => null),
    // Read for the owner only: the transfer confirmation lists what a lower plan stops.
    ctx.role === "owner" ? getPlanCatalog().catch(() => null) : Promise.resolve(null),
  ]);
  const view = (i: { id: string; email: string; role: string; expiresAt?: string | null }, expired: boolean): InvitationView => ({
    id: i.id,
    email: i.email,
    role: i.role,
    expiresLabel: i.expiresAt ? instantLabel(i.expiresAt) : null,
    expired,
  });
  const invitations: InvitationView[] | null = split
    ? [...split.waiting.map((i) => view(i, false)), ...split.expired.map((i) => view(i, true))]
    : null;

  const members: MemberView[] | null = ctx.members
    ? [...ctx.members]
        .map((m) => ({
          id: m.id,
          userId: m.userId,
          role: m.role,
          name: m.user?.name || m.user?.email || "A member",
          email: m.user?.email ?? null,
          ...(m.twoFactorEnabled === undefined ? {} : { twoFactorEnabled: m.twoFactorEnabled }),
        }))
        .sort((a, b) => {
          const rank = (r: string) => ["owner", "admin", "analyst", "viewer", "portal"].indexOf(r.split(",")[0]);
          return rank(a.role) - rank(b.role) || a.name.localeCompare(b.name);
        })
    : null;

  // Only when both counts and the plan were read: a guessed count must not
  // hide the invite form, nor claim room that is not there.
  // An expired invitation is still listed (to resend or withdraw) but no longer holds a place.
  const seats: Seats | null =
    members && invitations && entitlements
      ? {
          members: members.length,
          pending: invitations.filter((i) => !i.expired).length,
          limit: entitlements.maxMembers,
          plan: entitlements.label,
        }
      : null;

  // Invite member beside the title: the same rule the board's form follows (an
  // owner or admin, and a place free on the team when the counts were read).
  const canManage = ctx.role === null ? true : mayChange(ctx.role, "admin");
  const full = seats !== null && limitReached({ used: seats.members + seats.pending, limit: seats.limit });
  const offerInvite = members !== null && canManage && !full;

  return (
    <SettingsFrame ctx={ctx} section="members" actions={offerInvite ? <InviteMemberAction /> : undefined}>
      {members ? (
        <MembersBoard
          organizationId={ctx.active.id}
          members={members}
          invitations={invitations}
          security={security}
          canManage={canManage}
          isOwner={ctx.role === "owner"}
          selfUserId={ctx.userId}
          seats={seats}
          plans={catalog?.plans ?? null}
        />
      ) : (
        <ErrorState what="the member list" detail="This is not the same as having no members: the list could not be read." />
      )}
    </SettingsFrame>
  );
}
