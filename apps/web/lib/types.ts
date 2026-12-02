/**
 * types.ts — response shapes mirrored from apps/api source (the OpenAPI
 * document exposes only ApiError and Page schemas, so these are hand-read from
 * the Prisma models and services). If an API change breaks one of these, the
 * typecheck fails loudly — that is the intended contract behavior.
 */

export type DomainStatus = "PENDING" | "VERIFIED" | "FAILED";

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
}

export interface DomainRow {
  id: string;
  /**
   * The URL identifier. Present on the wire — the API returns whole domain
   * rows — and absent here until the app stopped putting the cuid in the
   * address bar. It is what `route-hrefs.ts` builds links from.
   */
  slug: string;
  clientId: string;
  name: string;
  status: DomainStatus;
  verifiedAt: string | null;
  dmarcPolicy: string | null;
  dmarcRecord: string | null;
  score: number | null;
  createdAt: string;
  lastScanAt: string | null;
  /** Paused domains keep their history and store no new reports. Absent from older responses. */
  monitoringPaused?: boolean;
  monitoringPausedReason?: "plan_limit" | "owner" | null;
}

/** GET/PATCH /domains/:id/monitoring. `limit` is null on an unlimited plan. */
export interface DomainMonitoringView {
  paused: boolean;
  reason: "plan_limit" | "owner" | null;
  pausedAt: string | null;
  used: number;
  limit: number | null;
}


export interface ClientRow {
  id: string;
  organizationId: string;
  name: string;
  slug: string;
  trustSlug?: string | null;
  /** This client's rua address, shared or personal to the client. */
  reportAddress: string;
  createdAt: string;
  domains: DomainRow[];
}

/** The measurement subset of DomainInsights the portfolio needs. */
export interface DomainSignals {
  reportCount: number;
  messageCount: number;
  /** DMARC failures: messages where both aligned checks failed. */
  failedMessages: number;
  /** Messages from senders authenticating as a different domain than the one
   *  monitored — seen, but not attributed. Not a pass: an open question. */
  unattributedMessages: number;
  spfPassRate: number | null;
  dkimPassRate: number | null;
  lastReportAt: string | null;
  /**
   * The DMARC policy reporters observed in their reports (policy_published,
   * stored per report as policyP). Distinct from the domain row's
   * dmarcPolicy, which is only written by a DNS scan: a domain whose DNS has
   * never been scanned still has a real, observed policy in its evidence.
   */
  reportedPolicy: string | null;
  /** The domain's daily points over the insights window (30 days), as the
   *  domain page's volume chart draws them. Sparse: only days with a report. */
  trend?: TrendPoint[];
  /** Each change in the published policy reporters saw, oldest first. */
  policyHistory?: PolicyStep[];
}

// ─── domain detail (Phase 2) ──────────────────────────────────────────────────

export interface SenderRow {
  senderKey: string;
  senderDomain: string | null;
  sourceIps: string[];
  failingSourceIps: string[];
  totalMessages: number;
  /** Did not pass both aligned checks; kept as the secondary figure. */
  failedMessages: number;
  failureSharePercent: number;
  /** Failed both aligned checks, which is a DMARC failure. */
  dmarcFailedMessages: number;
  dmarcFailureSharePercent: number;
  hasEnoughSignal: boolean;
  status: "clean" | "degraded" | "failing" | "insufficient-data";
  firstSeenAt: string;
  lastSeenAt: string;
  isNew: boolean;
  /**
   * A string union, not an object. The API returns one of these three words and
   * this used to be typed as `{ level, reasons }`, so anything that trusted the
   * type read `.level` off a string and got undefined.
   */
  newSenderRisk: "authenticated" | "partially-authenticated" | "unauthenticated" | null;
  dkimPassMessages: number;
  spfPassMessages: number;
  service: { id: string; name: string; category: string } | null;
  confidence: "confirmed" | "likely" | "network" | "own" | "unknown";
  network: { asn: number; asnName: string | null } | null;
  evidence: string[];
  intelPending: boolean;
  review: {
    status: "APPROVED" | "NOT_OURS" | "UNREVIEWED";
    note: string | null;
    reviewedAt: string | null;
    reviewedBy: { id: string; name: string } | null;
  };
  owner: { id: string; name: string } | null;
}

export interface SenderReviewResult {
  review: SenderRow["review"];
  owner: SenderRow["owner"];
}

// ─── Hosted DMARC records ────────────────────────────────────────────────────

export type HostedDmarcStatus = "PENDING" | "ACTIVE" | "RELEASING" | "RELEASED";

export interface HostedDmarcChangeView {
  id: string;
  reason: string;
  previousValue: string | null;
  newValue: string;
  readinessOverride: boolean;
  actor: { id: string; name: string } | null;
  createdAt: string;
  restoredAt: string | null;
  restorable: boolean;
}

export interface HostedDmarcView {
  available: boolean;
  hosted: null | {
    status: HostedDmarcStatus;
    paused: boolean;
    cname: { host: string; type: "CNAME"; target: string };
    value: string;
    version: number;
    policy: { p: string; testing: boolean; np: string | null };
    delegated: boolean;
    delegationCheckedAt: string | null;
    lastSyncedAt: string | null;
    lastSyncError: string | null;
    releaseBlocked: "no_record_published" | null;
    republish: { host: string; type: "TXT"; value: string } | null;
    changes: HostedDmarcChangeView[];
  };
  capacity: { full: boolean };
}

// ─── PSA ticketing ──────────────────────────────────────────────────────────

export type PsaProviderName = "HALOPSA" | "CONNECTWISE" | "AUTOTASK";

export interface PsaOption {
  id: string;
  name: string;
}

export interface PsaOptions {
  queues: PsaOption[];
  ticketTypes: PsaOption[];
  openStatuses: PsaOption[];
  closedStatuses: PsaOption[];
  priorities: PsaOption[];
}

export interface PsaCompany {
  id: string;
  name: string;
}

export interface PsaTicketSettings {
  ticketQueueId: string | null;
  ticketTypeId: string | null;
  openStatusId: string | null;
  closedStatusId: string | null;
  priorityId: string | null;
  closeOnResolve: boolean;
  ticketOnAlert: boolean;
  ticketOnCriticalDns: boolean;
}

export interface PsaConnectionView {
  id: string;
  provider: PsaProviderName;
  status: "ACTIVE" | "PAUSED";
  pausedReason: string | null;
  /** The host and the last four characters of the public id. Never the secret. */
  credentialHint: string;
  baseUrl: string;
  settings: PsaTicketSettings;
  health: { lastSuccessAt: string | null; lastError: string | null; consecutiveFailures: number };
  version: number;
  createdAt: string;
}

export interface PsaView {
  available: boolean;
  providers: Array<{ provider: PsaProviderName; available: boolean; reason: string | null }>;
  connection: PsaConnectionView | null;
  skippedUnmapped: Array<{ clientId: string; clientName: string; count: number }>;
  ticketCounts: { open: number; closed: number };
}

export interface PsaMappingView {
  clientId: string;
  clientName: string;
  clientSlug: string;
  mapping: { externalCompanyId: string; externalCompanyName: string; updatedAt: string } | null;
}

export interface PsaJobView {
  id: string;
  kind: string;
  status: string;
  skipReason: string | null;
  attempts: number;
  lastError: string | null;
  reference: string;
  createdAt: string;
  doneAt: string | null;
  nextAttemptAt: string;
  ticket: { id: string; url: string | null; state: string } | null;
  /** The client and domain the ticket is about. Absent from an older API. */
  about?: { clientName: string | null; domainName: string | null };
}

// ─── Hosted MTA-STS ─────────────────────────────────────────────────────────

export type HostedMtaStsStatus = "PENDING" | "ACTIVE" | "RELEASING" | "RELEASED";

export type MtaStsCnameState = "found" | "missing" | "elsewhere";

export interface HostedMtaStsBlocker {
  code: string;
  message: string;
}

export interface HostedMtaStsChangeView {
  id: string;
  reason: string;
  previousMode: string | null;
  newMode: string;
  previousMx: string[];
  newMx: string[];
  previousMaxAge: number | null;
  newMaxAge: number;
  previousPolicyId: string | null;
  newPolicyId: string;
  readinessOverride: boolean;
  actor: { id: string; name: string } | null;
  createdAt: string;
}

export interface HostedMtaStsView {
  available: boolean;
  capacity: { full: boolean; used: number; limit: number };
  hosted: null | {
    status: HostedMtaStsStatus;
    paused: boolean;
    version: number;
    mode: string;
    mx: string[];
    maxAge: number;
    policyId: string;
    /** The exact body served at /.well-known/mta-sts.txt. */
    policy: string;
    policyUrl: string;
    cname: { host: string; type: "CNAME"; target: string };
    txtCname: { host: string; type: "CNAME"; target: string };
    mtaCnameState: MtaStsCnameState | null;
    txtCnameState: MtaStsCnameState | null;
    delegated: boolean;
    delegationCheckedAt: string | null;
    certificate: {
      hostnameStatus: string | null;
      sslStatus: string | null;
      error: string | null;
      ready: boolean;
    };
    uncoveredMx: string[];
    uncoveredCheckedAt: string | null;
    readiness: { ready: boolean; blockers: HostedMtaStsBlocker[] };
    lastSyncedAt: string | null;
    lastSyncError: string | null;
    enforcedAt: string | null;
    releaseServeUntil: string | null;
    releasedAt: string | null;
    previousTxt: string | null;
    changes: HostedMtaStsChangeView[];
  };
}

// ─── Hosted BIMI ─────────────────────────────────────────────────────────────

export type HostedBimiStatus = "PENDING" | "ACTIVE" | "RELEASING" | "RELEASED";

export interface HostedBimiChangeView {
  id: string;
  reason: string;
  previousLogoSha: string | null;
  newLogoSha: string | null;
  previousCertSha: string | null;
  newCertSha: string | null;
  actor: { id: string; name: string } | null;
  createdAt: string;
}

export interface HostedBimiCertificateView {
  sha256: string;
  url: string;
  expiresAt: string;
  issuer: string | null;
  subject: string | null;
  /** The leaf carries the 1.3.6.1.5.5.7.3.31 extended key usage. */
  isMarkCertificate: boolean;
  expiresSoon: boolean;
  expired: boolean;
}

export interface HostedBimiView {
  available: boolean;
  capacity: { full: boolean };
  hosted: null | {
    status: HostedBimiStatus;
    paused: boolean;
    cname: { host: string; type: "CNAME"; target: string };
    /** Null until a logo is uploaded: no TXT is published without one. */
    value: string | null;
    logo: { sha256: string; url: string; bytes: number; uploadedAt: string } | null;
    certificate: HostedBimiCertificateView | null;
    dmarc: { qualifies: boolean; reasons: string[]; dependsOnParent?: true } | null;
    delegated: boolean;
    delegationCheckedAt: string | null;
    lastSyncedAt: string | null;
    lastSyncError: string | null;
    republish: { host: string; type: "TXT"; value: string; note: string } | null;
    changes: HostedBimiChangeView[];
  };
}

// ─── Managed SPF ─────────────────────────────────────────────────────────────

export type ManagedSpfStatus = "PENDING" | "ACTIVE" | "RELEASING" | "RELEASED";

export type ManagedSpfSource =
  | { kind: "include"; value: string }
  | { kind: "ip4" | "ip6"; value: string }
  | { kind: "a" | "mx"; value: string };

export interface ManagedSpfOutcomeView {
  source: ManagedSpfSource;
  mode: "flattened" | "passthrough" | "refused" | "error";
  networks: string[];
  lookups: number;
  reason: string | null;
  failingSince: string | null;
}

export interface ManagedSpfChangeView {
  id: string;
  reason: string;
  actor: { id: string; name: string } | null;
  createdAt: string;
  added: string[];
  removed: string[];
}

export interface ManagedSpfView {
  available: boolean;
  managed: null | {
    status: ManagedSpfStatus;
    paused: boolean;
    apex: { host: string; type: "TXT"; value: string };
    sources: ManagedSpfSource[];
    allQualifier: string;
    version: number;
    outcomes: ManagedSpfOutcomeView[];
    parts: Array<{ name: string; content: string }>;
    lookupCount: number;
    lastFlattenedAt: string | null;
    lastFlattenError: string | null;
    capacityBlocked: boolean;
    delegated: boolean;
    delegationCheckedAt: string | null;
    republish: {
      host: string;
      type: "TXT";
      value: string;
      lookupCount: number;
      overLimit: boolean;
    } | null;
    changes: ManagedSpfChangeView[];
  };
  capacity: { full: boolean };
}

export interface ManagedSpfPreview {
  outcomes: ManagedSpfOutcomeView[];
  parts: Array<{ name: string; content: string }>;
  lookupCount: number;
  ip4Count: number;
  ip6Count: number;
  errors: string[];
}

export interface SpfServiceOption {
  id: string;
  name: string;
  include: string;
}

// ─── DNS publishing through Cloudflare ───────────────────────────────────────

export interface DnsConnectionRow {
  id: string;
  provider: "CLOUDFLARE";
  label: string | null;
  /** Last four characters only; never the token. */
  tokenHint: string;
  accountName: string | null;
  lastVerifiedAt: string | null;
  lastError: string | null;
  /** True when the plan no longer grants dns.automation. */
  paused: boolean;
  createdAt: string;
}

export type DnsPublishKind =
  | "verification"
  | "dmarc_suggested"
  | "dmarc_policy"
  | "switch_dual"
  | "switch_cutover";

export interface DnsPublishRecord {
  kind: DnsPublishKind;
  policy?: "none" | "quarantine" | "reject";
  testing?: boolean;
  np?: "none" | "quarantine" | "reject" | null;
}

export interface DnsPublishPreview {
  connection: { id: string; label: string | null };
  zone: { id: string; name: string };
  recordName: string;
  currentValues: string[];
  proposedValue: string;
  action: "create" | "update" | "unchanged" | "refused";
  reason: string | null;
  currentFingerprint: string;
  kind: DnsPublishKind;
}

export interface DnsPublicationRow {
  id: string;
  provider: "CLOUDFLARE";
  zoneId: string;
  recordName: string;
  kind: DnsPublishKind;
  previousValue: string | null;
  newValue: string;
  publishedAt: string;
  restoredAt: string | null;
}

export interface DnsPublishResult {
  action: "create" | "update" | "unchanged";
  message: string;
  preview: DnsPublishPreview;
  publication: DnsPublicationRow | null;
}

export interface DnsRestoreResult {
  message: string;
  publication: DnsPublicationRow;
}

export interface TrendPoint {
  date: string;
  reportsReceived: number;
  messagesObserved: number;
  /** DMARC failures: both aligned checks failed. */
  failedMessages: number;
  /** Messages whose aligned SPF passed, and whose aligned DKIM passed. Absent from an older API. */
  spfPassMessages?: number;
  dkimPassMessages?: number;
}

/** A receiver that sends this domain reports. */
export interface ReporterShare {
  organization: string;
  reports: number;
  messages: number;
}

/** A change in the published policy, as reporters saw it. */
export interface PolicyStep {
  date: string;
  policy: string;
}

export interface TrendSpike {
  date: string;
  messagesObserved: number;
  averageMessages: number;
  multiple: number;
}

export interface SourceAttribution {
  sourceIp: string;
  totalMessages: number;
  /** DMARC failures: both aligned checks failed. */
  failedMessages: number;
  /** Passed DMARC but failed one aligned check. */
  partiallyAlignedMessages: number;
  forensicMessages: number;
  reportCount: number;
  lastSeenAt: string | null;
  topSendingDomain: string | null;
  risk: "high" | "medium" | "low";
  service: { id: string; name: string; category: string } | null;
  confidence: "confirmed" | "likely" | "network" | "own" | "unknown";
}

export interface DomainInsights {
  domain: { id: string; name: string; status: string; score: number | null };
  reporting: {
    publishedPolicy: string | null;
    aggregateConfigured: boolean;
    forensicConfigured: boolean;
    collectionEnabled: boolean;
    identityRetentionEnabled: boolean;
  };
  senders: SenderRow[];
  aggregate: {
    reportCount: number;
    recordCount: number;
    messageCount: number;
    /** DMARC failures: both aligned checks failed. */
    failedMessages: number;
    dmarcPassRate: number | null;
    /** Passed DMARC but failed one aligned check. */
    partiallyAlignedMessages: number;
    spfPassRate: number | null;
    dkimPassRate: number | null;
    lastReportAt: string | null;
    messageWindow: { begin: string | null; end: string | null };
  };
  forensic: {
    count: number;
    rejectedMessages: number;
    affectedRecipients: number;
    retainedIdentities: number;
    lastReportAt: string | null;
  };
  sources: SourceAttribution[];
  trends: { days: number; points: TrendPoint[]; spikes: TrendSpike[] };
  /** Absent from an older API. */
  reporters?: ReporterShare[];
  /** How many receivers reported in all; `reporters` is only the top 8. */
  reporterCount?: number;
  dispositions?: { none: number; quarantine: number; reject: number };
  policyHistory?: PolicyStep[];
}

export interface PolicyReadiness {
  level: "none" | "quarantine" | "reject";
  ready: boolean;
  currentPolicy: "none" | "quarantine" | "reject" | "unknown";
  /** t=y is published, so the current policy is applied one level softer. */
  testing?: boolean;
  daysObserved: number;
  messagesObserved: number;
  /** DMARC pass rate: either aligned check passed. */
  passRatePercent: number | null;
  openAlerts: number;
  staleAlerts: number;
  failingSenders: number;
  observedSenders: number;
  blockers: string[];
  /** What blocks each enforcing level separately; a request is checked against its own. */
  blockersByLevel?: { quarantine: string[]; reject: string[] };
}

export interface ExistingDmarcRecordUpdate {
  host: string;
  /** What DNS carries now, as the last scan stored it. */
  current: string;
  /** The same record with our address in rua=; equal to current when already there. */
  value: string;
  policy: string | null;
  alreadyReporting: boolean;
  notes: string[];
}

export interface OnboardingState {
  state:
    | "ADDED"
    | "AWAITING_VERIFICATION"
    | "AWAITING_DMARC_RECORD"
    | "AWAITING_REPORTS"
    | "MONITORING"
    | "NEEDS_ATTENTION";
  completedSteps: number;
  totalSteps: number;
  steps: Array<{
    id: string;
    title: string;
    status: "done" | "pending" | "blocked" | "optional";
    detail: string;
  }>;
  readiness: PolicyReadiness;
  domain: {
    id: string;
    name: string;
    status: string;
    score: number | null;
    dmarcPolicy: string | null;
    /** When a check proved ownership (stored on the move to VERIFIED); null otherwise.
     *  Optional for older API builds. */
    verifiedAt?: string | null;
  };
  reporting: {
    publishedPolicy: string | null;
    /** t=y is published (RFC 9989 testing mode). */
    publishedTesting: boolean;
    /** Retired tags still in the record (pct, rf, ri). */
    historicTags: string[];
    /**
     * Configured is NOT collectable. A rua=https record configures reporting
     * we cannot read; the aggregate_reporting step's status/detail carries that
     * distinction, and the UI must render it — never claim delivery for a
     * record whose reports go to a web endpoint (issue code
     * dmarc_aggregate_reports_not_collected).
     */
    aggregateConfigured: boolean;
    forensicConfigured: boolean;
    collectionEnabled: boolean;
    identityRetentionEnabled: boolean;
  };
  /** The next policy stage (RFC 9989 section 7.4). Replaces the retired pct ladder. */
  rollout: PolicyStageRecommendation;
  /** The API's own generated record — rendered verbatim, never assembled
   *  client-side, so tags, ruf and notes stay consistent with what the backend
   *  verifies. */
  suggestedRecord: DmarcRecordDraft;
  /** The DMARC record the domain already publishes, with our address added to
   *  rua= and every other tag kept. Null when none is known (then
   *  suggestedRecord is a starter for a domain with no record). Optional for
   *  older API builds. */
  existingRecord?: ExistingDmarcRecordUpdate | null;
  /** The TLS-RPT record to publish, shown beside the DMARC suggestion. */
  tlsRpt: TlsRecordView;
  /** The ownership TXT record while the domain is not verified; null once it is. */
  ownershipRecord?: { host: string; type: "TXT"; value: string } | null;
  recommendedPolicy: "none" | "quarantine" | "reject";
}

export type TlsRecordStatus = "missing" | "ours" | "other" | "invalid" | "unknown";

export interface TlsRecordView {
  status: TlsRecordStatus;
  host: string;
  current: string | null;
  suggested: string;
}

export interface TlsReportPolicySummary {
  id: string;
  policyType: string;
  policyString: string | null;
  mxHost: string | null;
  successfulSessions: number;
  failedSessions: number;
}

export interface TlsReportListItem {
  id: string;
  reportId: string;
  organizationName: string;
  contactInfo: string | null;
  policyDomain: string;
  dateRangeBegin: string;
  dateRangeEnd: string;
  successfulSessions: number;
  failedSessions: number;
  truncated: boolean;
  receivedAt: string;
  policies: TlsReportPolicySummary[];
}

export interface TlsReportFailure {
  id: string;
  resultType: string;
  sendingMtaIp: string | null;
  receivingMxHostname: string | null;
  receivingMxHelo: string | null;
  receivingIp: string | null;
  failedSessions: number;
  additionalInformation: string | null;
  failureReasonCode: string | null;
}

export interface TlsReportDetail extends TlsReportListItem {
  policies: Array<TlsReportPolicySummary & { failures: TlsReportFailure[] }>;
}

export type PolicyProposalState = "pending" | "expired" | "approved" | "declined" | "withdrawn" | "superseded";

export interface PolicyProposalEvidence {
  daysObserved: number;
  daysAtCurrentPolicy: number;
  messagesObserved: number;
  passRatePercent: number | null;
  dkimPassRatePercent: number | null;
  failingSenders: number;
  observedSenders: number;
}

/** A stricter DMARC policy put to the client, as the agency sees it. */
export interface PolicyProposalRow {
  id: string;
  state: PolicyProposalState;
  domain: { id: string; slug: string; name: string };
  from: { policy: string; testing: boolean; label: string };
  to: { policy: string; testing: boolean; np: string | null; label: string };
  recordValue: string;
  applyVia: "hosted" | "manual";
  note: string | null;
  evidence: PolicyProposalEvidence;
  blockers: string[];
  createdBy: { id: string; name: string } | null;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedByEmail: string | null;
  decidedByName?: string | null;
  declineReason: string | null;
  appliedAt: string | null;
  applyError: string | null;
  /** For an approved proposal: is it what the domain publishes now. */
  published: boolean | null;
}

/** GET /workspaces/:id/domains/:domainId/policy-proposals */
export interface DomainPolicyProposals {
  proposals: PolicyProposalRow[];
  /** Active portal contacts for the client: who can answer. */
  contacts: number;
  applyVia: "hosted" | "manual";
}

/** The same request as the client contact reads it. */
export interface PortalPolicyProposal {
  id: string;
  state: PolicyProposalState;
  domain: { id: string; slug?: string; name: string };
  clientName: string;
  agencyName: string;
  words: { headline: string; effect: string; trial: string | null; risk: string; evidence: string | null };
  note: string | null;
  blockers: string[];
  recordValue: string;
  createdAt: string;
  expiresAt: string;
  decidedAt: string | null;
  decidedByEmail: string | null;
  decidedByName?: string | null;
  declineReason: string | null;
}

/** One prospect risk report, as the workspace lists it. */
export interface ProspectReportRow {
  id: string;
  domain: string;
  prospectName: string | null;
  score: number;
  level: "high" | "medium" | "low";
  url: string;
  scannedAt: string;
  createdAt: string;
  expiresAt: string;
  revokedAt: string | null;
  viewCount: number;
  lastViewedAt: string | null;
  createdBy: { id: string; name: string } | null;
  state: "active" | "expired" | "revoked";
}

export interface ProspectUsage {
  used: number;
  limit: number;
  resetsAt: string;
}

export interface ProspectFinding {
  key: string;
  area: string;
  status: "risk" | "warn" | "unknown" | "info" | "good";
  headline: string;
  detail: string;
  fix: string | null;
}

/** GET /api/prospect-reports/:token — what the prospect's page renders. */
export interface PublicProspectReport {
  preparedBy: {
    workspaceName: string;
    logoUrl: string | null;
    primaryColor: string | null;
    accentColor: string | null;
    branded: boolean;
  };
  domain: string;
  prospectName: string | null;
  note: string | null;
  contactEmail: string | null;
  scannedAt: string;
  expiresAt: string;
  score: number;
  assessment: {
    level: "high" | "medium" | "low";
    headline: string;
    summary: string;
    findings: ProspectFinding[];
  };
  evidence: {
    dmarcRecord: string | null;
    spfRecord: string | null;
    mailServers: string[];
    dkimSelectors: string[];
  };
}

/** GET /domains/:id/registration — the registry's expiry, read over RDAP. */
export interface DomainRegistrationView {
  registrableDomain: string;
  /** ok | no_expiry | unsupported | not_found | error */
  status: string;
  expiresAt: string | null;
  daysLeft: number | null;
  registrar: string | null;
  checkedAt: string;
  lastError: string | null;
}

export interface TlsReportSummary {
  days: number;
  reportCount: number;
  successfulSessions: number;
  failedSessions: number;
  failureSharePercent: number | null;
  lastReportAt: string | null;
  byResultType: Array<{ resultType: string; failedSessions: number; reporters: string[] }>;
  byMxHost: Array<{ receivingMxHostname: string; failedSessions: number; resultTypes: string[] }>;
  byPolicyType: Array<{ policyType: string; successfulSessions: number; failedSessions: number }>;
  record: TlsRecordView;
}

export interface TlsReportPage {
  items: TlsReportListItem[];
  nextCursor: string | null;
  hasMore: boolean;
}

export interface PolicyStageRecommendation {
  publishedPolicy: "none" | "quarantine" | "reject" | "unknown";
  testing: boolean;
  historicTags: string[];
  next: { policy: "none" | "quarantine" | "reject"; testing: boolean } | null;
  advancing: boolean;
  reason: string;
  cautions: string[];
}

export interface DmarcRecordDraft {
  host: string;
  type: "TXT";
  value: string;
  policy: "none" | "quarantine" | "reject";
  /** t=y (with pct=0 for RFC 7489 receivers) is in the value. */
  testing: boolean;
  nonExistentSubdomains: "none" | "quarantine" | "reject" | null;
  aggregateAddress: string;
  forensicAddress: string | null;
  notes: string[];
}

/** POST /api/workspaces/{id}/domains/{domainId}/verify — runs the live DNS
 *  lookup and returns both the record to publish and the lookup outcome.
 *  `status: PENDING` is a normal propagation state, never an error. */
export interface VerifyDomainResult {
  domain: DomainRow;
  verification: {
    verified: boolean;
    lookupStatus: string;
    error?: string;
    host: string;
    type: "TXT";
    value: string;
    status: "VERIFIED" | "FAILED" | "PENDING";
    method?: "txt" | "report_address" | null;
  };
}

// ─── switch kit ──────────────────────────────────────────────────────────────

export type DomainSwitchStatus = "PLANNED" | "DUAL_REPORTING" | "CUT_OVER";
export type SwitchLookupOutcome = "found" | "no_record" | "multiple_records" | "invalid" | "lookup_failed";

export interface SwitchWarning {
  code: string;
  message: string;
}

export interface SwitchIssue {
  code: string;
  message: string;
}

export interface SwitchPlanIncumbent {
  vendor: string;
  label: string;
  host: string;
  uri: string;
}

export interface SwitchPlan {
  domain: string;
  host: string;
  lookup: SwitchLookupOutcome;
  record: { host: string; type: "TXT"; value: string } | null;
  currentRecord: string | null;
  cname: string | null;
  alreadyReportingToUs: boolean;
  incumbents: SwitchPlanIncumbent[];
  incumbentAggregateTargets: string[];
  incumbentForensicTargets: string[];
  primaryIncumbent: { vendor: string; label: string } | null;
  externalAuthorization: "authorized" | "missing" | "error";
  warnings: SwitchWarning[];
  message: string | null;
}

export interface SwitchKitResultRow {
  index: number;
  name: string;
  domainId: string;
  slug: string;
  created: boolean;
  verification: { host: string; value: string } | null;
  plan: SwitchPlan;
  switchStatus: DomainSwitchStatus | null;
}

export interface SwitchKitImportResult {
  results: SwitchKitResultRow[];
  failed: Array<{ index: number; name: string; reason: string }>;
  planBlocked: Array<{ index: number; name: string; reason: string }>;
  limits: { maxDomains: number; dnsConcurrency: number; deadlineMs: number };
  ownershipNote: string | null;
}

export interface SwitchOverlapReceiver {
  key: string;
  label: string;
  firstReportDay: string;
  lastReportDay: string;
  reportDays: number;
  expectedDays: number;
  coveragePercent: number;
  messages: number;
  sharePercent: number;
  silentDays: number;
}

export interface SwitchOverlap {
  receivers: SwitchOverlapReceiver[];
  totals: { messages: number; receivers: number; dualDays: number; recentReportDays: number };
  note: string;
}

export interface CutoverReadiness {
  ready: boolean;
  blockers: string[];
}

export interface DomainSwitchRecord {
  host: string;
  type: "TXT";
  value: string;
}

export interface DomainSwitchDetail {
  status: DomainSwitchStatus;
  incumbent: {
    vendor: string;
    label: string;
    aggregateTargets: string[];
    forensicTargets: string[];
  };
  startedAt: string | null;
  cutOverAt: string | null;
  lastCheckedAt: string | null;
  externalAuthorization: "authorized" | "missing" | "error" | null;
  issues: SwitchIssue[];
}

export interface DomainSwitchView {
  switch: DomainSwitchDetail | null;
  eligible?: boolean;
  records?: {
    dual: DomainSwitchRecord;
    cutover: DomainSwitchRecord & { warnings: SwitchWarning[] };
  };
  overlap?: SwitchOverlap;
  readiness?: CutoverReadiness;
  note?: string;
  verification?: VerifyDomainResult["verification"] | null;
  throttled?: boolean;
}

export interface SwitchCheckRow {
  domainId: string;
  name: string;
  status: DomainSwitchStatus;
  transitioned: "started" | "cut_over" | null;
  issues: SwitchIssue[];
  throttled: boolean;
}

// ─── report shares (Phase 5) ─────────────────────────────────────────────────

export interface CreatedShare {
  id: string;
  token: string;
  /** The existing public surface, e.g. /api/reports/share/<token> — linked,
   *  never rebuilt. */
  url: string;
  /** The absolute page a client opens: https://<agency verified domain>/share/<token>,
   *  or our address when the workspace has none. Absent from an older API. */
  pageUrl?: string;
  expiresAt: string;
  includeForensics: boolean;
  includeSources: boolean;
}

export interface ReportShareRow {
  id: string;
  token: string;
  /** As CreatedShare.pageUrl. Absent from an older API. */
  pageUrl?: string;
  expiresAt: string;
  revokedAt: string | null;
  lastViewedAt: string | null;
  viewCount: number;
  includeForensics: boolean;
  includeSources: boolean;
  createdAt: string;
  domain: { id: string; name: string };
  client: { id: string; name: string };
}

/** GET /api/auth/providers — the contract for federated sign-in. A provider is
 *  true only when BOTH its client id and secret exist, so half-finished OAuth
 *  config correctly renders no button. */
export interface AuthProviders {
  password: boolean;
  google: boolean;
  microsoft: boolean;
}

// ─── settings sections (Phase 6) ─────────────────────────────────────────────

/** GET /slack-destination — null before one is configured. The webhook URL
 *  NEVER comes back: maskedUrl is the host plus its last four characters, and
 *  there is nothing to fetch to populate an edit form. Editing means the owner
 *  pastes a new URL. */
export interface SlackDestination {
  /** Absent from an older API. */
  id?: string;
  /** Clients it receives messages about; empty means every client. */
  clientIds?: string[];
  /** Kinds of message it receives (lib/chat-kinds.ts); empty means all. */
  kinds?: string[];
  createdAt?: string;
  channelLabel: string | null;
  enabled: boolean;
  maskedUrl: string;
  lastDeliveredAt: string | null;
  /** Surfaced so a broken webhook is visible before anyone wonders why alerts
   *  went quiet. */
  consecutiveFailures: number;
  lastError: string | null;
}

/** GET /teams-destination — null before one is configured. Same rule as Slack:
 *  the Workflows address never comes back, so maskedUrl is the host plus the
 *  last four characters of the path, with no signature. */
export interface TeamsDestination {
  id?: string;
  clientIds?: string[];
  kinds?: string[];
  createdAt?: string;
  channelLabel: string | null;
  enabled: boolean;
  maskedUrl: string;
  lastDeliveredAt: string | null;
  consecutiveFailures: number;
  lastError: string | null;
}

/** POST /teams-destination/test — the answer is the result, not a status code. */
export interface TeamsTestResult {
  delivered: boolean;
  error?: string;
}

export interface ApiKeyRow {
  id: string;
  name: string;
  /** Display prefix only — enough to tell keys apart, never a secret. */
  prefix: string;
  scopes: Array<"read" | "write">;
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  revokedAt: string | null;
  expiresAt?: string | null;
  /** Returned by the list (api-key.service select); absent on older rows only
   *  if the API ever stops sending it. */
  createdAt?: string;
}

/** POST /api-keys — `key` is returned EXACTLY ONCE and cannot be retrieved
 *  again; only its prefix survives for display. */
export interface IssuedApiKey {
  id: string;
  name: string;
  prefix: string;
  key: string;
  scopes: Array<"read" | "write">;
  expiresAt: string;
  notice?: string;
}

/**
 * The four events an endpoint can subscribe to. Kept as a literal union so the
 * UI offers exactly what the API's `webhookEvents` enum accepts, and the list
 * endpoint is still the source of truth for rendering order.
 */
export type WebhookEventName =
  | "domain.verified"
  | "alert.triggered"
  | "report.received"
  | "entitlement.exceeded"
  | "dns.changed"
  | "policy.changed"
  | "forensic.received"
  | "tlsrpt.received";

/** GET /webhooks — one row per registered endpoint. `active` is already the
 *  effective state (paused OR auto-suspended), so the UI never re-derives it.
 *  The signing secret is NOT here and never will be. */
export interface WebhookEndpointRow {
  id: string;
  name: string;
  url: string;
  events: WebhookEventName[];
  /** Clients whose events it receives; empty means every client. Absent from an older API. */
  clientIds?: string[];
  /** Until when deliveries also carry a signature with the secret before the last rotation. */
  previousSecretExpiresAt?: string | null;
  active: boolean;
  /** Set when the endpoint is paused or suspended. */
  suspendedAt: string | null;
  /** True when it stopped itself after repeated failures. Absent from an older API. */
  suspended?: boolean;
  /** When a suspended endpoint gets one trial delivery, unless resumed first. */
  probeAt?: string | null;
  failureCount: number;
  lastDeliveryAt: string | null;
  createdAt: string;
}

/** POST /webhooks — the ONLY response carrying `secret`. It is shown once and
 *  is not retrievable afterwards, so the UI must present it before anything
 *  else. */
export interface RegisteredWebhook extends WebhookEndpointRow {
  secret: string;
  notice?: string;
}

export type WebhookDeliveryStatus =
  | "PENDING"
  | "IN_FLIGHT"
  | "DELIVERED"
  | "FAILED"
  | "SUSPENDED";

/** GET /webhook-deliveries — one row per event per endpoint, newest first. */
export interface WebhookDeliveryRow {
  id: string;
  endpointId: string;
  event: string;
  status: WebhookDeliveryStatus;
  attempts: number;
  /** The endpoint's own HTTP status, or null when the request never landed. */
  responseCode: number | null;
  lastError: string | null;
  deliveredAt: string | null;
  createdAt: string;
}

/** An export is a REQUEST that is prepared, then available — not an instant
 *  download. */
export interface ExportJob {
  id: string;
  scope: "ORGANIZATION" | "CLIENT" | "DOMAIN";
  scopeLabel: string;
  format: "JSON" | "CSV";
  /**
   * READY, REVOKED or EXPIRED, straight from the API. An export is built before
   * the row exists, so there is no "preparing" state to model here.
   */
  state: "READY" | "REVOKED" | "EXPIRED";
  downloadExpiresAt: string | null;
  downloadedAt: string | null;
  createdAt: string;
  /**
   * Only ever present on the response that created the export, and only there by
   * design: the API stores the token as a hash and no endpoint returns it again.
   * The UI keeps it in state so a link the operator just created still works;
   * it cannot be recovered for an export created in an earlier session, which is
   * why the copy below says so rather than showing a dead control.
   */
  downloadUrl?: string;
}

export interface PlannedAction {
  key: string;
  label: string;
  count: number;
  action: "delete" | "anonymize" | "retain";
  reason: string;
  basis: string;
  containsPersonalData: boolean;
}

/** GET /erasures/preview — what an erasure would do, before it does anything. */
export interface ErasurePreview {
  scope: "ORGANIZATION" | "CLIENT" | "DOMAIN";
  scopeLabel: string;
  plan: string;
  actions: PlannedAction[];
  totals: {
    personalDataRecords: number;
    recordsDeleted: number;
    recordsAnonymised: number;
    evidenceRetained: number;
  };
  executeAfter?: string;
  /** The grace period the API holds a request for before it runs. */
  graceDays?: number;
  /** The API's own plain statement of what an erasure does. */
  statement?: string;
}

export interface ErasureRequestRow {
  id: string;
  scope: "ORGANIZATION" | "CLIENT" | "DOMAIN";
  targetId: string | null;
  reason: string | null;
  /**
   * The four states the ErasureState enum actually has. `EXECUTED` was the name
   * the UI used to test for, and the enum never had it: a completed erasure fell
   * through to the cancelled colour and label, which for a GDPR artefact is the
   * worst branch to be wrong in. `EXECUTING` is a real middle state, so it gets
   * its own branch rather than being lumped with pending.
   */
  state: "PENDING" | "EXECUTING" | "COMPLETED" | "CANCELLED";
  purgeAfter: string;
  createdAt?: string;
  requestedById?: string | null;
  certificate?: unknown;
}

/** POST /erasures → 202: a destructive request enters a grace period before
 *  anything is deleted. */
export interface ErasureCreated {
  id: string;
  state: "PENDING";
  purgeAfter: string;
  preview: ErasurePreview;
}

// ─── billing state (Phase 7) ─────────────────────────────────────────────────

/** One named overage line in a refused downgrade, straight from error.overage —
 *  rendered as rows, never regexed out of the message. The wire format is
 *  final and FLAT: { error: { code, message, overage, from, to } } — there is
 *  no nested detail object. */
export interface PlanOverageRow {
  quota: string;
  label: string;
  used: number;
  limit: number;
  by: number;
}

/** The plan that applies when the current period ends. Distinct from the
 *  current plan — a customer with both sees them side by side. Robust to the
 *  source's `StoredBillingInterval` spelling: the UI displays whatever the
 *  API reports, lowercased, and never invents an effectiveAt it cannot source. */
export interface PendingPlan {
  plan: string;
  interval: string;
  /** Genuinely nullable — read it, never format it when null. */
  effectiveAt: string | null;
}

/** NONE | WARNED | WITHDRAWN. Final, per the API — not a spelling to be
 *  tolerant of. Any non-NONE value means payment recovery is in progress. */
export type DunningStage = "NONE" | "WARNED" | "WITHDRAWN";

// ─── sessions (Phase 7) ──────────────────────────────────────────────────────

/** GET /api/me/sessions — account level, not workspace. */
export interface SessionRow {
  id: string;
  current: boolean;
  createdAt: string;
  expiresAt: string;
  ipAddress: string;
  userAgent: string;
}

// ─── compliance packs & trust center (Phase 7) ───────────────────────────────

/** Issued packs for a client, newest first. */
export interface CompliancePackRow {
  id: string;
  /**
   * The human-quotable document reference, e.g. `DMARC-20261004-ACME-8P1709`.
   *
   * What the public verifier looks a pack up by. Carried here because the API
   * returns it in the list row specifically so a working verify link can be
   * built; passing the row id instead is what made that link 404.
   */
  reference: string;
  hash: string;
  issuedAt: string;
  asOf: string;
  superseded: boolean;
  documentVersion: string;
}

/** POST compliance-packs streams the PDF; these travel in its headers. */
export interface IssuedPackHeaders {
  reference: string;
  sha256: string;
}

// ─── public share report (Phase 7) ───────────────────────────────────────────

/** GET /api/reports/share/:token — the payload a share page renders. Scoped to
 *  the share by the server; nothing in the UI may reach beyond it. */
export interface PublicShareReport {
  sharedFor: { organization: string; client: string; domain: string };
  /** The workspace that shared it; logo and colours only with white label.
   *  Optional so the page still renders against an older API. */
  publishedBy?: {
    workspaceName: string;
    logoUrl: string | null;
    primaryColor: string | null;
    accentColor: string | null;
    branded: boolean;
  };
  generatedAt: string;
  expiresAt: string;
  policy: { published: string | null; reportingConfigured: boolean; recommended: string };
  health: {
    score: number | null;
    /** DMARC pass rate: either aligned check passed. */
    passRatePercent: number | null;
    messagesObserved: number;
    daysObserved: number;
  };
  reporting: { reportsReceived: number; lastReportAt: string | null; daysSinceLastReport: number | null };
  activity: {
    dailyReports: { date: string; reports: number; messages: number }[];
    spikes: unknown[];
  };
  sources: Array<{
    sourceIp: string;
    /** DMARC failures: both aligned checks failed. */
    failedMessages: number;
    totalMessages: number;
    risk: string;
    topSendingDomain: string | null;
    service: { id: string; name: string; category: string } | null;
    confidence: string;
  }>;
  /** Every sender's totals over all the mail (sources stops at ten addresses).
   *  Optional so the page still renders against an older API. */
  senders?: Array<{
    senderKey: string;
    senderDomain: string | null;
    totalMessages: number;
    /** DMARC failures: both aligned checks failed. */
    dmarcFailedMessages: number;
    service: { id: string; name: string; category: string } | null;
    confidence: string;
  }>;
  forensic: { included: boolean; reportCount: number; rejectedMessages: number; affectedRecipients: number } | null;
}

export interface ReportRow {
  id: string;
  receivedAt: string;
  dateRangeBegin: string | null;
  dateRangeEnd: string | null;
  reportId: string | null;
  reportingOrganization: string | null;
  policyP: string | null;
  records: Array<{
    id: string;
    sourceIp: string;
    messageCount: number;
    disposition: string | null;
    dkimResult: string | null;
    spfResult: string | null;
    headerFrom: string | null;
  }>;
}

export interface PageEnvelope<T> {
  items: T[];
  hasMore: boolean;
  nextCursor: string | null;
}

// ─── operations (Phase 3) ─────────────────────────────────────────────────────

export type EntitlementKey =
  | "reports.aggregate"
  | "reports.forensic"
  | "reports.forensicNamed"
  | "alerts.email"
  | "alerts.spoofing"
  | "rollout.canary"
  | "sharing.links"
  | "digests"
  | "audit.trail"
  | "portal.client"
  | "branding.whitelabel"
  | "api.access"
  | "auth.sso"
  | "data.export"
  | "data.erase"
  | "trust.center"
  | "reports.compliancePack"
  | "reports.inbox"
  | "reports.tlsrpt"
  | "branding.logoUpload"
  | "branding.customDomain"
  | "integrations.webhooks"
  | "senders.owners"
  | "dns.automation"
  | "dns.hosted"
  | "dns.managedSpf"
  | "dns.hostedBimi"
  | "dns.hostedMtaSts"
  | "integrations.psa"
  | "prospects.reports"
  | "reports.usageExport"
  | "dns.spfUsage"
  | "assistant.docs";

export type QuotaKey = "client" | "activeDomain" | "member";

export interface PlanPriceMinor {
  monthlyMinor: number;
  annualMinor: number;
}

/** One volume band of a per-domain plan. */
export interface PerDomainBand {
  /** The highest active-domain count this band covers. */
  upTo: number;
  /** The least count billed in this band. */
  minimumQuantity: number;
  unitMinor: { USD: number; INR: number };
}

/** GET /workspaces/:id/ownership/transfer/preview */
export interface OwnershipTransferPreview {
  newOwner: { memberId: string; name: string; email: string };
  /** The plan the workspace is on now: the current owner's. */
  currentPlan: string;
  currentPlanLabel: string;
  /** The plan it follows after the transfer: the new owner's. */
  plan: string;
  planLabel: string;
  /** The refusal the transfer would meet, or null when it can go ahead once confirmed. */
  refusal: { status: number; code: string; message: string; details: { billingUrl?: string; supportUrl?: string } & Record<string, unknown> } | null;
}

export interface PlanDefinition {
  tier: string;
  label: string;
  descriptor: string;
  prices: { USD: PlanPriceMinor; INR: PlanPriceMinor };
  /** `flat` is one price for the interval; `per_domain` prices one unit. */
  pricing: "flat" | "per_domain";
  /** The intervals this plan is sold on. Fleet is monthly only. */
  intervals: Array<"monthly" | "annual">;
  /** The least quantity a per-domain plan bills. Null on a flat plan. */
  minimumQuantity: number | null;
  /** Volume bands of a per-domain plan, ascending. Null (or absent) on a flat plan. */
  bands?: PerDomainBand[] | null;
  maxClients: number;
  maxActiveDomains: number;
  /** Null when the plan has no team-size limit. */
  maxMembers: number | null;
  /**
   * How many workspaces the plan lets an account hold.
   *
   * The allowance is a property of the account, counted across everything it
   * owns, and it comes from the strongest plan it holds. Shown next to the other
   * limits so the number a customer is buying is the number they can see.
   */
  maxWorkspaces: number;
  /** Prospect risk reports a workspace may create per calendar month. 0 where the feature is off. */
  maxProspectReportsPerMonth?: number;
  /** How long a domain keeps counting toward the active-domain limit after
   *  its last report. A quota rule, not a retention period: never show it as one. */
  activeDomainWindowDays: number;
  features: Record<EntitlementKey, boolean>;
}

export interface ResolvedEntitlements {
  plan: string;
  label: string;
  status: "ACTIVE" | "TRIALING" | "PAST_DUE" | "CANCELLED" | "EXPIRED" | "NONE";
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  maxClients: number;
  maxActiveDomains: number;
  /** Null when the plan has no team-size limit. */
  maxMembers: number | null;
  activeDomainWindowDays: number;
  features: Partial<Record<EntitlementKey, boolean>>;
  overrides: Array<{ entitlement: string; enabled: boolean; expiresAt: string | null }>;
  /** What the quota check counts: clients and active domains across the
   *  owner's workspaces, members in this one. */
  usage?: Record<"client" | "activeDomain" | "member", { used: number; limit: number | null }>;
}

export interface BillingStatus {
  plan: string;
  pricing?: "flat" | "per_domain";
  status: string;
  provider: string;
  currentPeriodEnd: string | null;
  cancelAtPeriodEnd: boolean;
  priceLabel: string;
  currency: "USD" | "INR";
  /** Stored billing quantity: 1 on a flat plan, the last synced count on Fleet. */
  quantity?: number;
  minimumQuantity?: number | null;
  unitPriceLabel?: string;
  /** Measured for the next period; differs from quantity when the count moved. */
  nextPeriodQuantity?: number;
  /** What Fleet would cost this workspace today. */
  perDomainQuote?: {
    plan: "FLEET";
    activeDomains: number;
    quantity: number;
    unitMinor: number;
    totalMinor: number;
    /** The price band the quote is in, by index into the plan's bands. */
    band?: number;
    currency: "USD" | "INR";
  } | null;
  /**
   * The plan that applies when the current period ends — distinct from the
   * current plan, shown side by side. Null means nothing is scheduled. While
   * the field is landing, `undefined` renders the spot without asserting
   * anything, and never a client-side guess.
   */
  pendingPlan?: PendingPlan | null;
  /** NONE | WARNED | WITHDRAWN — how far payment recovery has gone. */
  dunningStage?: DunningStage;
  /** The interval actually billed, so the price matches it. */
  interval?: "MONTHLY" | "ANNUAL";
  /** Non-null means the workspace is still working during payment recovery:
   *  say how long is left, because this is the state people email support
   *  about instead of fixing their card. */
  graceEnds?: string | null;
  /** How long the failed-payment grace runs after the paid period ends. */
  graceDays?: number;
  /** Razorpay Recurring: the saved card, UPI or bank mandate. Null otherwise. */
  mandate?: {
    method: string | null;
    methodLabel: string;
    status: string | null;
    maxLabel: string | null;
    carryOverLabel: string | null;
  } | null;
  /** Razorpay Recurring: the renewal scheduled on the mandate, once announced. */
  nextCharge?: { amountLabel: string; chargeOn: string; plan: string; needsApproval?: boolean } | null;
  /** Razorpay Recurring: a renewal waiting on the customer, with its payment link. */
  paymentDue?: { amountLabel: string; payUrl: string; payBy: string | null; plan: string } | null;
}

export type AlertMetric =
  | "FAILURE_COUNT"
  | "FAILURE_RATE"
  | "SOURCE_IP_VOLUME"
  | "FORENSIC_FAILURES"
  | "REPORT_SILENCE"
  | "NEW_UNAUTHENTICATED_SOURCE";

export type AlertOperator = "GREATER_THAN" | "GREATER_THAN_OR_EQUAL" | "LESS_THAN";
// NOTE: the live API rejects LESS_THAN_OR_EQUAL and EQUAL with 400 (probed
// 2026-10-02; the source z.enum agrees). Only the three above are real.

export interface AlertRuleRow {
  id: string;
  domainId: string;
  domain: { id: string; name: string };
  name: string;
  metric: AlertMetric;
  operator: AlertOperator;
  threshold: number;
  windowMinutes: number;
  cooldownMinutes: number;
  maxReminderLevel: number;
  enabled: boolean;
  lastTriggeredAt: string | null;
  recipients: Array<{ userId: string }>;
}

export interface AlertEventRow {
  id: string;
  ruleId: string;
  rule: { id: string; name: string };
  domainId: string;
  domain: { id: string; name: string; slug: string };
  metric: AlertMetric;
  operator: string;
  observedValue: number;
  threshold: number;
  summary: string;
  reminderLevel: number;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
  staleAt: string | null;
  triggeredAt: string;
}

export interface ReportDigestRow {
  id: string;
  domainId: string;
  domain: { id: string; name: string; client: { id: string; name: string } };
  frequency: "WEEKLY" | "MONTHLY";
  sendHourUtc: number;
  weekday: number;
  dayOfMonth: number;
  recipientEmails: string[];
  includeForensics: boolean;
  enabled: boolean;
  lastSentAt: string | null;
}

// ─── audit trail ──────────────────────────────────────────────────────────────

/**
 * Every value of the API's AuditAction enum, mirrored from
 * apps/api/prisma/schema.prisma. Closed on purpose: listAuditEvents casts the
 * `action` query parameter straight into the Prisma enum with no validation, so
 * a string the database does not recognise is a database error and a 500 rather
 * than a 400. A filter typed against this union cannot carry one.
 */
export type AuditAction =
  | "FORENSIC_IDENTITY_ENABLED"
  | "FORENSIC_IDENTITY_DISABLED"
  | "FORENSIC_PURGE_SINGLE"
  | "FORENSIC_PURGE_DOMAIN"
  | "REPORT_SHARE_CREATED"
  | "REPORT_SHARE_REVOKED"
  | "REPORT_DIGEST_CREATED"
  | "REPORT_DIGEST_UPDATED"
  | "REPORT_DIGEST_DELETED"
  | "ALERT_RULE_CREATED"
  | "ALERT_RULE_UPDATED"
  | "ALERT_RULE_DELETED"
  | "ALERT_ACKNOWLEDGED"
  | "SESSION_REVOKED"
  | "SESSIONS_REVOKED_OTHERS"
  | "SESSIONS_REVOKED_ALL"
  | "PASSWORD_CHANGED"
  | "PLAN_CHANGED"
  | "ENTITLEMENT_OVERRIDE_SET"
  | "ENTITLEMENT_OVERRIDE_REMOVED"
  | "EXPORT_REQUESTED"
  | "EXPORT_DOWNLOADED"
  | "EXPORT_REVOKED"
  | "ERASURE_REQUESTED"
  | "ERASURE_CANCELLED"
  | "ERASURE_COMPLETED"
  | "API_KEY_CREATED"
  | "API_KEY_REVOKED"
  | "CLIENTS_BULK_IMPORTED"
  | "DOMAINS_BULK_IMPORTED"
  | "REFUND_ISSUED"
  | "REFUND_REFUSED"
  | "WEBHOOK_ENDPOINT_CREATED"
  | "WEBHOOK_ENDPOINT_UPDATED"
  | "WEBHOOK_ENDPOINT_DELETED"
  | "WEBHOOK_ENDPOINT_SUSPENDED"
  | "WEBHOOK_ENDPOINT_PROBED"
  | "PORTAL_ACCESS_GRANTED"
  | "PORTAL_ACCESS_REVOKED"
  | "SUBSCRIPTION_UPDATED"
  | "BILLING_CHECKOUT_STARTED"
  | "BILLING_PLAN_CHANGE_REQUESTED"
  | "BILLING_PLAN_CHANGE_REFUSED"
  | "BILLING_QUANTITY_UPDATED"
  | "BILLING_CANCELLED"
  | "BILLING_RESUMED"
  | "DPA_ACCEPTED"
  | "TRUST_CENTER_CREATED"
  | "TRUST_CENTER_REVOKED"
  | "COMPLIANCE_PACK_ISSUED"
  | "PAYMENT_FAILED"
  | "BRANDING_UPDATED"
  | "CUSTOM_DOMAIN_VERIFIED"
  | "CUSTOM_DOMAIN_LIVE"
  | "CUSTOM_DOMAIN_UNVERIFIED"
  | "SENDING_DOMAIN_VERIFIED"
  | "REPORT_INBOX_CONFIGURED"
  | "REPORT_INBOX_REMOVED"
  | "SSO_CONNECTION_CREATED"
  | "SSO_CONNECTION_REMOVED"
  | "SSO_CONNECTION_UPDATED"
  | "SSO_SIGN_IN"
  | "REPORT_SHARE_DELETED"
  | "API_KEY_DELETED"
  | "PORTAL_ACCESS_DELETED"
  | "TERMS_ACCEPTED"
  | "DOMAIN_DELETED"
  | "CLIENT_DELETED"
  | "WORKSPACE_DELETED"
  | "SWITCH_KIT_IMPORTED"
  | "DOMAIN_SWITCH_STARTED"
  | "DOMAIN_SWITCH_CUT_OVER"
  | "DOMAIN_SWITCH_CANCELLED"
  | "DNS_CHANGE_ACKNOWLEDGED"
  | "MONTHLY_REPORT_ISSUED"
  | "MONTHLY_REPORT_SCHEDULE_UPDATED"
  | "MONTHLY_REPORT_SCHEDULE_DELETED"
  | "MONTHLY_REPORT_DOWNLOADED"
  | "SENDER_REVIEWED"
  | "SENDER_OWNER_SET"
  | "DNS_CONNECTION_CREATED"
  | "DNS_CONNECTION_REMOVED"
  | "DNS_RECORD_PUBLISHED"
  | "DNS_RECORD_RESTORED"
  | "MFA_ENABLED"
  | "MFA_DISABLED"
  | "MFA_BACKUP_CODE_USED"
  | "MFA_BACKUP_CODES_REGENERATED"
  | "MFA_RESET"
  | "WORKSPACE_MFA_REQUIREMENT_CHANGED"
  | "MFA_SIGN_IN_REFUSED"
  | "AGENCY_DOMAIN_SIGN_IN_REFUSED"
  | "HOSTED_DMARC_CREATED"
  | "HOSTED_DMARC_UPDATED"
  | "HOSTED_DMARC_RESTORED"
  | "HOSTED_DMARC_RELEASE_REQUESTED"
  | "HOSTED_DMARC_RELEASED"
  | "MANAGED_SPF_CREATED"
  | "MANAGED_SPF_UPDATED"
  | "MANAGED_SPF_RELEASE_REQUESTED"
  | "MANAGED_SPF_RELEASED"
  | "HOSTED_BIMI_CREATED"
  | "HOSTED_BIMI_LOGO_UPDATED"
  | "HOSTED_BIMI_CERTIFICATE_UPDATED"
  | "HOSTED_BIMI_CERTIFICATE_REMOVED"
  | "HOSTED_BIMI_RELEASED"
  | "HOSTED_MTA_STS_CREATED"
  | "HOSTED_MTA_STS_UPDATED"
  | "HOSTED_MTA_STS_RELEASE_REQUESTED"
  | "HOSTED_MTA_STS_RELEASED"
  | "PSA_CONNECTION_CREATED"
  | "PSA_CONNECTION_UPDATED"
  | "PSA_CONNECTION_REMOVED"
  | "PSA_CONNECTION_PAUSED"
  | "PSA_CONNECTION_RESUMED"
  | "PSA_MAPPING_CHANGED"
  | "SLACK_DESTINATION_CONFIGURED"
  | "SLACK_DESTINATION_REMOVED"
  | "TEAMS_DESTINATION_CONFIGURED"
  | "TEAMS_DESTINATION_REMOVED"
  | "PROSPECT_REPORT_CREATED"
  | "PROSPECT_REPORT_REVOKED"
  | "PROSPECT_REPORT_DELETED"
  | "POLICY_PROPOSAL_CREATED"
  | "POLICY_PROPOSAL_WITHDRAWN"
  | "POLICY_PROPOSAL_APPROVED"
  | "POLICY_PROPOSAL_DECLINED"
  | "SUBDOMAIN_DISMISSED"
  | "SUBDOMAIN_RESTORED"
  | "CLIENT_UPDATED"
  | "DOMAIN_MOVED"
  | "WORKSPACE_UPDATED"
  /** A new password was set with a reset link. */
  | "PASSWORD_RESET"
  /** A wrong password for an existing account (user level, refused). */
  | "SIGN_IN_FAILED"
  /** Password sign-in paused after too many wrong passwords (user level, refused). */
  | "SIGN_IN_PAUSED"
  | "MEMBER_INVITED"
  | "INVITATION_RESENT"
  | "INVITATION_CANCELED"
  | "INVITATION_ACCEPTED"
  | "INVITATION_REJECTED"
  | "MEMBER_ROLE_CHANGED"
  | "MEMBER_REMOVED"
  | "MEMBER_LEFT"
  | "OWNERSHIP_TRANSFERRED"
  | "SLACK_DESTINATION_PAUSED"
  | "SLACK_DESTINATION_RESUMED"
  | "TEAMS_DESTINATION_PAUSED"
  | "TEAMS_DESTINATION_RESUMED"
  | "FORENSIC_COLLECTION_ENABLED"
  | "FORENSIC_COLLECTION_DISABLED"
  | "CLIENT_CREATED"
  | "DOMAIN_CREATED"
  | "DOMAIN_VERIFIED"
  | "BILLING_CURRENCY_SET";

/**
 * AuditOutcome is SUCCESS or DENIED. There is no FAILED value: the trail records
 * whether an action was permitted, so the two real states are "it happened" and
 * "it was refused". An attempt that threw before the row was written leaves no
 * trace here at all, which is a different gap from a recorded refusal and is
 * why the UI never implies the log is complete.
 */
export type AuditOutcome = "SUCCESS" | "DENIED";

/** Prisma's Json column, as it arrives over the wire. */
export type AuditDetail =
  | string
  | number
  | boolean
  | null
  | AuditDetail[]
  | { [key: string]: AuditDetail };

/**
 * GET /api/workspaces/{organizationId}/audit-events — the response is
 * `{ items }` and nothing else: no hasMore and no nextCursor, because the
 * service takes a limit and ignores the cursor the route parses.
 *
 * `ipAddress` is recorded on the table and deliberately NOT selected by
 * listAuditEvents, so there is nothing here to render. A row that does not show
 * an address is a gap in the read, not a gap in the record.
 *
 * `actorUser` is null when actorUserId is null, and the relation is SetNull on
 * delete, so null means either a platform task or a member who has since been
 * removed. The API cannot tell those apart and neither can this type.
 */
export interface AuditEventRow {
  id: string;
  action: AuditAction;
  outcome: AuditOutcome;
  targetType: string;
  targetId: string | null;
  detail: AuditDetail;
  requestId: string | null;
  createdAt: string;
  domain: { id: string; name: string } | null;
  actorUser: { id: string; name: string; email: string } | null;
}

export interface WorkspaceMemberRow {
  id: string;
  userId: string;
  role: string;
  user?: { id: string; name: string; email: string };
  /** Present only for an owner or admin reading the roster. */
  twoFactorEnabled?: boolean;
}

/** GET /api/me/security — account-level two-step verification state. */
export interface MySecurity {
  twoFactorEnabled: boolean;
  hasPassword: boolean;
  /** The other ways the account signs in. Optional: an older API leaves it out. */
  signInProviders?: Array<"google" | "microsoft" | "sso">;
  sessionAuthMethod: "sso" | null;
  backupCodesRemaining: number | null;
  requiredBy: Array<{ id: string; name: string }>;
}

/** GET /api/workspaces/{id}/security */
export interface WorkspaceSecurity {
  requireMfa: boolean;
  changedAt: string | null;
  membersWithout: number;
}

/** GET /api/auth/organization/list-invitations — a pending invitation row from
 *  better-auth's organization plugin. */
export interface WorkspaceInvitation {
  id: string;
  email: string;
  role: string;
  status?: string;
  expiresAt?: string | null;
  organizationId?: string;
}

/**
 * Serving an agency's custom domain, after its TXT record is verified.
 *
 * `automatic`: the deployment registers the hostname with Cloudflare, which
 * issues the certificate once the agency's CNAME resolves. `manual`: the
 * operator is told and adds it by hand. `unavailable`: this deployment has no
 * CNAME target, so the domain cannot be pointed at us yet. Either way the
 * domain is live only once it has answered as this agency through us.
 */
export interface AgencyDomainHosting {
  mode: "automatic" | "manual" | "unavailable";
  /** The name the agency's hostname must be a CNAME to. */
  cnameTarget: string | null;
  /** What the hostname resolved to at the last check. */
  cnameState: "found" | "missing" | "elsewhere" | null;
  /** Cloudflare's hostname and certificate states, automatic only. */
  hostnameStatus: string | null;
  sslStatus: string | null;
  sslError: string | null;
  /** Why the certificate could not be requested, in words. */
  setupError: string | null;
  live: boolean;
  liveAt: string | null;
  checkedAt: string | null;
  /** Manual: when the operator was asked to switch it on. */
  requestedAt: string | null;
}

export interface BrandingSettings {
  brandLogoUrl: string | null;
  brandPrimaryColor: string | null;
  brandAccentColor: string | null;
  customDomain: string | null;
  customDomainVerifiedAt: string | null;
  /** The contact the agency publishes to its clients (Harbor and up). Absent from an older API. */
  brandSupportEmail?: string | null;
  /** The agency's https help page for its clients. Absent from an older API. */
  brandSupportUrl?: string | null;
  /** The stored own sending address, `local@domain`, verified or not. */
  sendingAddress?: string | null;
  /** The email provider's last word on the sending domain: `not_started`,
   *  `pending`, `verified`, `failed`, `partially_verified`, `partially_failed`. */
  sendingDomainStatus?: string | null;
  /** The DKIM and SPF records to publish; empty when no address is set. */
  sendingDomainRecords?: SendingDomainRecord[];
  /** Set while the provider reports the domain verified: client email comes from it. */
  sendingDomainVerifiedAt?: string | null;
  sendingDomainCheckedAt?: string | null;
  /** The absolute origin for client links: the custom domain once the plan
   *  serves it and it is live, else our own address. Absent from an older API. */
  clientOrigin?: string;
  /** How far the custom domain is from serving client pages. Absent from an older API. */
  customDomainHosting?: AgencyDomainHosting;
  /** False when this deployment has no logo storage, so upload cannot work.
   *  Absent from an older API: then upload is offered as before. */
  logoStorageConfigured?: boolean;
}

/** One DNS record an agency publishes for its own sending domain. */
export interface SendingDomainRecord {
  /** What the record is for: `SPF` or `DKIM`. */
  record: string;
  type: "TXT" | "MX" | "CNAME";
  /** The full host name to publish it at. */
  name: string;
  value: string;
  /** For an MX record; null otherwise. */
  priority: number | null;
  /** The provider's view of this one record, for example `pending` or `verified`. */
  status: string;
}

/** PUT /branding/sending-domain and POST /branding/sending-domain/verify. */
export interface SendingDomainState {
  sendingAddress: string | null;
  status: string | null;
  records: SendingDomainRecord[];
  /** True while the provider reports the domain verified. */
  verified: boolean;
  /** Display text from the API, sent with a claim or a removal. */
  notice?: string;
}

export interface ReportInboxSettings {
  configured: boolean;
  enabled: boolean;
  host: string | null;
  username: string | null;
  lastPolledAt: string | null;
  lastError: string | null;
  consecutiveFailures: number;
  /** Kept from a previous plan that included it: not read, and can only be removed. */
  paused?: boolean;
}

export interface SsoConnectionRow {
  /** The plan no longer includes SSO: nobody new joins, existing members until `signInUntil`. */
  paused?: boolean;
  signInUntil?: string | null;
  id: string;
  label: string;
  protocol: "SAML" | "OIDC";
  issuer: string;
  entryPoint: string;
  clientId: string;
  provisioning: "JIT" | "DISABLED";
  defaultRole: "analyst" | "viewer" | "admin";
  enabled: boolean;
  /** The allowlist of verified email domains a connection is gated on —
   *  surfaced because a connection that silently refuses everyone looks like a
   *  broken feature. */
  allowedEmailDomains: string[];
  /** Listed domains the workspace has not verified as a client domain; sign-in
   *  from them is refused until it does. Absent on older API responses. */
  unverifiedEmailDomains?: string[];
  createdAt: string;
  /**
   * Where this provider must send the user back to, for both protocols.
   *
   * An administrator configuring an IdP cannot copy a value they were never
   * given. The API computes these and used to throw them away, which is why the
   * settings copy promised a callback URL "shown on the connection after it is
   * created" and then never showed one.
   */
  callbackUrls: { saml: string; oidc: string };
  /**
   * The remaining values an IdP console asks for. `entityId` is ours as the
   * service provider, `idpEntityId` is what the IdP expects to be handed, and
   * `loginUrl` is the entry point a user is sent to. None is a secret, and
   * none is derivable from the callback URL.
   */
  entityId: string;
  idpEntityId: string;
  loginUrl: string;
}

export interface CheckoutRequest {
  plan: string;
  interval: "monthly" | "annual";
  /** Optional by contract: the API falls back to the stored preference when the
   *  request omits it, so a form that forgets the field cannot quote one
   *  currency and charge another. */
  currency?: "USD" | "INR";
  contact: { name: string; email: string; taxId?: string | null };
}

/** GET /billing/currency — the currency a workspace is quoted in, and whether
 *  it can still change. `reason` is the explanation field; never parse the
 *  message for it. */
export interface BillingCurrencyPreference {
  preferredCurrency: "USD" | "INR";
  locked: boolean;
  reason: string | null;
}

export interface CheckoutSummary {
  checkoutUrl?: string;
  quantity?: number;
  unitPriceMinor?: number;
  priceMinor?: number;
  [key: string]: unknown;
}

// ─── public artefacts (Phase 4) ──────────────────────────────────────────────

/** GET /api/trust/{slug} — served unauthenticated to auditors. */
export interface TrustCenterPayload {
  generatedAt: string;
  client: { name: string; domains: string[] };
  provider: { workspaceName: string };
  statement: {
    isolation: string;
    coveredByTests: string;
    lawEnforcementRequests: string;
  };
  dataHeld: { category: string; description: string; containsPersonalData: boolean }[];
  access: { role: string; canRead: string }[];
  retention: { data: string; audit: string; deletionWindow: string };
  residency: { region: string; hosting: string };
  subProcessors: { name: string; purpose: string; data: string }[];
  rights: { export: string; erasure: string };
  erasures: { scope: string; completedAt: string; recordCount: number }[];
}

/** GET /api/compliance-packs/verify?reference= — the published fingerprint
 *  only: never the document, never a client name. */
export interface CompliancePackRecord {
  reference: string;
  /** Which document the reference belongs to. Both share one verifier. */
  kind: "compliance_pack" | "monthly_report";
  /** YYYY-MM for a monthly report, null for a compliance pack. */
  period: string | null;
  sha256: string;
  byteSize: number;
  pageCount: number;
  documentVersion: string;
  /** When the facts in the pack were true, not when the PDF was rendered. */
  dataAsOf: string;
  issuedAt: string;
  /**
   * A boolean, not a timestamp: a superseded pack is still fully verifiable, and
   * what changed is that a newer one exists. Reading this as `supersededAt` made
   * every older pack render as current.
   */
  superseded: boolean;
}

/** GET /api/workspaces/{id}/clients/{clientId}/trust-center */
export interface TrustSlugStatus {
  url: string | null;
  slug: string | null;
}

/** POST /api/workspaces/{id}/clients/{clientId}/compliance-packs → PDF bytes
 *  streamed with the digest in X-DMARC-Pack-Sha256. */
export interface IssuedPackMeta {
  reference: string;
  sha256: string;
  byteSize: number;
  pageCount: number;
  asOf: string;
  documentVersion: string;
}

// ─── client portal (Phase 4) ─────────────────────────────────────────────────

/** POST/GET/DELETE /api/workspaces/{id}/portal-access — the agency-side
 *  management surface. The grant is held against an email and activates the
 *  first time that person signs in, covering one client only. */
export interface PortalGrant {
  id: string;
  clientId: string;
  clientName: string;
  email: string;
  displayName: string | null;
  active: boolean;
  bound: boolean;
  firstSeenAt: string | null;
  createdAt: string;
}

/** GET /api/portal — the contact's view. Verified domains only. NEVER
 *  forensic data: portal contacts are outside that boundary by contract. */
export interface PortalGrantSummary {
  id: string;
  clientId: string;
  clientName: string;
  email: string;
  displayName: string | null;
  active: boolean;
  bound: boolean;
}

export interface PortalOverview {
  workspace: { name: string };
  branding: PortalBranding;
  grants: PortalGrantSummary[];
  clients: Array<{
    id: string;
    name: string;
    createdAt: string;
    domains: Array<{
      id: string;
      name: string;
      status: string;
      score: number | null;
      dmarcPolicy: string | null;
      verifiedAt: string | null;
      lastScanAt: string | null;
      slug: string;
    }>;
  }>;
  totals: { clients: number; domains: number; reports: number };
  lastReportAt: string | null;
}

/** GET /api/portal/domains/{domainId} */
/** GET /api/portal/clients/{clientId}/monthly-reports */
export interface PortalMonthlyReports {
  reports: MonthlyReportRow[];
}

export interface PortalDomainDetail {
  domain: {
    id: string;
    name: string;
    status: string;
    score: number | null;
    dmarcPolicy: string | null;
    dmarcRecord: string | null;
    verifiedAt: string | null;
    lastScanAt: string | null;
    client: { id: string; name: string };
  };
  aggregate: {
    reportCount: number;
    recordCount: number;
    messageCount: number;
    failedMessages: number;
    spfPassRate: number | null;
    dkimPassRate: number | null;
    lastReportAt: string | null;
    messageWindow: { begin: string | null; end: string | null };
  } | null;
  senders: Array<{
    senderKey: string;
    senderDomain: string | null;
    sourceIps: string[];
    failingSourceIps: string[];
    totalMessages: number;
    failedMessages: number;
    failureSharePercent: number;
    dmarcFailedMessages: number;
    dmarcFailureSharePercent: number;
    hasEnoughSignal: boolean;
    status: "clean" | "degraded" | "failing" | "insufficient-data";
    firstSeenAt: string;
    lastSeenAt: string;
    isNew: boolean;
    dkimPassMessages: number;
    spfPassMessages: number;
    service: { id: string; name: string; category: string } | null;
    confidence: "confirmed" | "likely" | "network" | "own" | "unknown";
  }>;
  /** Daily counts for the client's own chart. Absent from an older API. */
  trends?: { days: number; points: TrendPoint[] } | null;
  /** Each change in the published policy, as receivers saw it. */
  policyHistory?: PolicyStep[];
  possibleSpoofingSources: Array<{
    senderKey: string;
    senderDomain: string | null;
    serviceName: string | null;
    totalMessages: number;
    failedMessages: number;
    sourceIps: string[];
  }>;
}

/** GET /api/portal/branding — resolved server-side (ResolvedBranding); the
 *  response is what a contact may see. A user-typed logo URL never appears
 *  here (filtered server-side); rendering one would be a security bug. */
export interface PortalBranding {
  /** The agency name shown to their clients. */
  workspaceName: string;
  logoUrl: string | null;
  primaryColor: string | null;
  accentColor: string | null;
  customDomain: string | null;
  customDomainVerified: boolean;
  /** True only when the portal should present the agency brand. */
  branded: boolean;
  /** True when the plan serves client pages on the agency's own domain. Absent from an older API. */
  customDomainLicensed?: boolean;
  /** The agency's support address for its clients; null below white label. Absent from an older API. */
  supportEmail?: string | null;
  /** The agency's https help page for its clients; null below white label. */
  supportUrl?: string | null;
  /** The agency's own address client email comes from, only once verified and licensed. */
  sendingAddress?: string | null;
}

// ─── DNS scans ────────────────────────────────────────────────────────────────

/** Prisma's ScanRunStatus. RUNNING is the row created before the DNS lookups
 *  start, so a row can legitimately be seen mid-flight. */
export type ScanRunStatus = "RUNNING" | "COMPLETED" | "FAILED";

export type ScanLookupStatus = "found" | "missing" | "error";

/** The scanner's own health verdict, which is NOT the same as the row status: a
 *  COMPLETED scan can carry status "missing" when nothing was found, and an
 *  "error" verdict means the DNS lookups ran and found nothing usable. */
export type ScanHealthStatus = "healthy" | "needs_attention" | "missing" | "error";

/** `unknown` is real and load bearing: it is what a domain with no readable
 *  DMARC record scans as, and it must never be rendered as `p=none`. */
export type ScanDmarcPolicy = "none" | "quarantine" | "reject" | "unknown";

export interface ScanDmarcDetail {
  status: ScanLookupStatus;
  record?: string;
  policy: ScanDmarcPolicy;
  tags: Record<string, string>;
  hasAggregateReports: boolean;
  /** A published ruf= address. Without one the API refuses to ingest forensic
   *  reports for the domain, so this is the answer to "why is nothing arriving". */
  hasForensicReports: boolean;
  aggregateMailtoTargets: string[];
  /** Report addresses we cannot receive, because they are web endpoints. */
  aggregateWebTargets: string[];
  /** t=y is published (RFC 9989 testing mode). Absent on scans stored before it was read. */
  testing?: boolean;
  /** The policy failing mail actually gets, one level softer while t=y is published. */
  effectivePolicy?: "none" | "quarantine" | "reject" | "unknown";
  /** CNAME at _dmarc, when the scan could read it; absent on older scans. */
  delegatedTo?: string | null;
  error?: string;
}

export interface ScanSpfLookupNode {
  term: string;
  lookups: number;
  children?: ScanSpfLookupNode[];
  note?: string;
}

export interface ScanSpfDetail {
  status: ScanLookupStatus;
  record?: string;
  valid: boolean;
  /**
   * DNS lookups receivers count, through every include. Scans stored before
   * this was recursive counted only the top-level record: `lookupTree` is
   * absent on those, and the count is a minimum.
   */
  lookupCount: number;
  voidLookupCount?: number;
  lookupLimitExceeded?: boolean;
  /** More than two lookups found nothing (RFC 7208 section 4.6.4). */
  voidLookupLimitExceeded?: boolean;
  lookupTree?: ScanSpfLookupNode[];
  lookupsComplete?: boolean;
  error?: string;
}

export interface ScanDkimDetail {
  status: ScanLookupStatus;
  selectors: string[];
  checkedSelectors: string[];
  records: Record<string, string>;
  discoveredVia?: Record<string, string>;
  /** Candidates the lookup budget excluded. Reported so "we checked 25 and gave
   *  up" is never read as "we checked everything". */
  skippedSelectors?: string[];
  /** Selectors publishing an empty p=: a revoked key, not a working one. */
  revokedSelectors?: string[];
  error?: string;
}

export interface ScanMxEntry {
  exchange: string;
  priority: number;
}

export interface ScanMxDetail {
  status: ScanLookupStatus;
  records: ScanMxEntry[];
  error?: string;
}

export interface ScanIssue {
  severity: "info" | "warning" | "error";
  code: string;
  title: string;
  message: string;
  recommendation?: string;
}

export interface ScanScoreFactor {
  code: string;
  label: string;
  points: number;
  description: string;
}

export interface ScanScoreBreakdown {
  base: number;
  final: number;
  factors: ScanScoreFactor[];
}

/** The scanner's result, as stored in Scan.result. Null on a row that never got
 *  that far: a FAILED scan records the reason in `error` and nothing else. */
export type HttpsFailure =
  | "invalid_url"
  | "refused_address"
  | "dns"
  | "tls"
  | "timeout"
  | "redirect"
  | "http_status"
  | "too_large"
  | "network";

export type MtaStsMode = "enforce" | "testing" | "none";

export interface MtaStsResult {
  status: "found" | "missing" | "error";
  record?: string;
  id?: string;
  recordProblem?: string;
  policy: null | {
    url: string;
    status: "fetched" | "unavailable" | "invalid";
    failure?: HttpsFailure | "content_type";
    httpStatus?: number;
    detail?: string;
    mode?: MtaStsMode;
    maxAge?: number;
    mx?: string[];
    problems: string[];
    text?: string;
  };
  mxCoverage?: Array<{ host: string; covered: boolean }>;
  error?: string;
}

export interface TlsRptResult {
  status: "found" | "missing" | "error";
  record?: string;
  valid: boolean;
  mailtoTargets: string[];
  httpsTargets: string[];
  problems: string[];
  error?: string;
}

export interface BimiResult {
  status: "found" | "missing" | "error";
  record?: string;
  inheritedFrom?: string;
  logoUrl: string | null;
  authorityUrl: string | null;
  declined: boolean;
  problems: string[];
  dmarc: { qualifies: boolean; reasons: string[]; dependsOnParent?: true };
  logo: null | {
    status: "fetched" | "unavailable" | "invalid";
    failure?: HttpsFailure;
    detail?: string;
    bytes?: number;
    checks?: {
      svgRoot: boolean;
      tinyPsProfile: boolean;
      version12: boolean;
      title: boolean;
      noForbiddenElements: boolean;
      noExternalReferences: boolean;
      withinSizeLimit: boolean;
    };
  };
  error?: string;
}

export interface ScanResultPayload {
  domain: string;
  scannedAt: string;
  status: ScanHealthStatus;
  score: number;
  scoreBreakdown: ScanScoreBreakdown;
  dmarc: ScanDmarcDetail;
  spf: ScanSpfDetail;
  dkim: ScanDkimDetail;
  mx: ScanMxDetail;
  /** Optional: scans stored before these checks have no fields. */
  mtaSts?: MtaStsResult;
  tlsRpt?: TlsRptResult;
  bimi?: BimiResult;
  issues: ScanIssue[];
  recommendations: string[];
}

/**
 * One row of GET /workspaces/:id/domains/:domainId/scans.
 *
 * The row, not the live DNS answer. A scan is a point-in-time record and this is
 * what was seen then; re-reading it must never be presented as current state.
 * The include carries the domain and the member who asked for it, because a scan
 * is an action somebody took and "who" is part of the evidence.
 */
export interface ScanRow {
  id: string;
  domainId: string;
  requestedById: string | null;
  status: ScanRunStatus;
  /** MANUAL when a person asked, SCHEDULED when the DNS monitor did. */
  trigger: "MANUAL" | "SCHEDULED";
  /** Changes recorded by this scan against the previous completed scan. */
  changeCount?: number;
  score: number | null;
  result: ScanResultPayload | null;
  error: string | null;
  startedAt: string;
  completedAt: string | null;
  updatedAt: string;
  domain: {
    id: string;
    name: string;
    status: string;
    client: { id: string; name: string; slug: string };
  };
  requestedBy: { id: string; name: string; email: string } | null;
}

export interface ScanPage {
  rows: ScanRow[];
  nextCursor: string | null;
}

// ─── Gmail, Yahoo and Outlook sender requirements ────────────────────────────

export type MailboxProviderId = "google" | "yahoo" | "microsoft";
export type RequirementLevel = "every_sender" | "bulk" | "recommended";
export type MailboxCheckStatus = "meets" | "fails" | "unconfirmed" | "not_measured" | "not_checkable";

export interface MailboxFailingSender {
  senderKey: string;
  label: string;
  messages: number;
  failingMessages: number;
  failingSharePercent: number;
  sourceIps: string[];
}

export interface MailboxPerProvider {
  provider: MailboxProviderId;
  status: MailboxCheckStatus;
  messages: number;
  failingMessages: number;
  failingSharePercent: number | null;
  failingSenders: MailboxFailingSender[];
  note: string | null;
}

export interface MailboxCheck {
  code: string;
  group: RequirementLevel;
  title: string;
  requiredBy: Array<{ provider: MailboxProviderId; level: RequirementLevel; source: string }>;
  status: MailboxCheckStatus;
  summary: string;
  evidence: string[];
  fix: string | null;
  whereToCheck: Array<{ label: string; url: string }>;
  perProvider: MailboxPerProvider[] | null;
}

/** One source of an SPF record and the reported mail its networks carried. */
export interface SpfSourceUsage {
  term: string;
  kind: "include" | "ip4" | "ip6" | "a" | "mx";
  value: string;
  status: "used" | "unused" | "insufficient_data" | "unresolved";
  networkCount: number;
  messages: number;
  spfPassMessages: number;
  matchedIps: number;
  /** DNS lookups the source costs; removing it frees these. */
  lookups: number | null;
  reason: string | null;
}

/** GET /api/workspaces/:id/domains/:domainId/spf-usage */
export interface SpfUsage {
  domain: { id: string; name: string };
  origin: "managed" | "published" | null;
  record: string | null;
  windowDays: number;
  evidence: { reportDays: number; messages: number; ips: number; enough: boolean };
  /** Null for a managed record, which is flattened. */
  lookupCount: number | null;
  sources: SpfSourceUsage[];
  uncovered: { messages: number; ips: number };
  problem: string | null;
  checkedAt: string;
}

/** One name below a domain seen as header_from in its reports, not monitored. */
export interface DiscoveredSubdomain {
  name: string;
  messages: number;
  dmarcPassMessages: number;
  /** One decimal place; null without messages. */
  dmarcPassPercent: number | null;
  /** Distinct sending IP addresses. */
  sourceCount: number;
  firstSeenAt: string | null;
  lastSeenAt: string | null;
  dismissed: { at: string; by: { id: string; name: string } | null } | null;
}

/** GET /api/workspaces/:id/domains/:domainId/subdomains */
export interface SubdomainDiscovery {
  domain: { id: string; name: string };
  windowDays: number;
  subdomains: DiscoveredSubdomain[];
}

/** GET /api/workspaces/:id/domains/:domainId/mailbox-compliance */
export interface MailboxComplianceView {
  domain: { id: string; name: string };
  generatedAt: string;
  windowDays: 30;
  thresholds: { minimumMessagesForSignal: number; maximumFailureSharePercent: number };
  scan: { id: string; completedAt: string } | null;
  rowsTruncated: boolean;
  providers: Array<{
    id: MailboxProviderId;
    name: "Google" | "Yahoo" | "Microsoft";
    covers: string;
    bulkThreshold: number | null;
    bulkThresholdRule: string;
    reportCount: number;
    messages: number;
    peakDailyMessages: number | null;
    peakDay: string | null;
    aboveBulkThreshold: boolean | null;
    lastReportAt: string | null;
    source: string;
  }>;
  checks: MailboxCheck[];
  counts: { meets: number; fails: number; unconfirmed: number; notMeasured: number; notCheckable: number };
}

// ─── DNS monitoring ──────────────────────────────────────────────────────────

export type DnsChangeSeverityName = "INFO" | "WARNING" | "CRITICAL";

export interface DnsChangeRow {
  id: string;
  kind: string;
  severity: DnsChangeSeverityName;
  code: string;
  summary: string;
  before: unknown;
  after: unknown;
  detectedAt: string;
  scanId: string;
  acknowledgedAt: string | null;
  acknowledgedBy: { id: string; name: string } | null;
}

export interface DnsChangePage {
  rows: DnsChangeRow[];
  nextCursor: string | null;
}

// ─── monthly evidence reports ────────────────────────────────────────────────

export interface MonthlyReportRow {
  id: string;
  reference: string;
  /** YYYY-MM. */
  period: string | null;
  sha256: string;
  byteSize: number;
  pageCount: number;
  issuedAt: string;
  superseded: boolean;
  downloadable: boolean;
}

export interface MonthlyReportSchedule {
  id: string;
  enabled: boolean;
  dayOfMonth: number;
  sendHourUtc: number;
  recipientEmails: string[];
  lastIssuedPeriod: string | null;
  nextIssueAt: string | null;
}

export interface MonthlyReportIssueMeta {
  reference: string;
  sha256: string;
  filename: string;
}

// ─── forensics ────────────────────────────────────────────────────────────────

/**
 * The retention windows the API applies, echoed on the list and both writes.
 * `piiRetentionDays` is the shorter and the more sensitive one: it is the clock
 * on named recipient data, and it is what a legal basis conversation is about.
 */
export interface ForensicRetentionSummary {
  retentionDays: number;
  piiRetentionDays: number;
  redactionVersion: number;
}

export interface ForensicAuthResult {
  type: "DKIM" | "SPF";
  domain?: string;
  selector?: string;
  scope?: string;
  result: string;
}

/**
 * One forensic report, as presentForensic renders it.
 *
 * The identity fields are the whole point of the shape and they have four real
 * states, which must never be collapsed:
 *
 *   recipientAddresses/subjectLine/envelopeFrom present  identities retained and
 *                                                        this caller holds
 *                                                        forensic:identify
 *   piiWithheld === true                                  identities retained,
 *                                                        withheld from this
 *                                                        caller's role
 *   piiRetained === false                                 never stored: the
 *                                                        report arrived with
 *                                                        pseudonyms only
 *
 * The pseudonyms are always present in all three. They are the pseudonymized
 * evidence that survives an identity purge, so a report whose identities are
 * gone is still a report.
 */
export interface ForensicReportRow {
  id: string;
  domainId: string;
  /** Unique per message. Two deliveries of the same report share it, which is
   *  how the API decides a duplicate. */
  fingerprint: string;
  feedbackType: string;
  reportedDomain: string;
  sourceIp: string;
  sourcePort: number | null;
  disposition: string | null;
  deliveryAction: string | null;
  deliveryStatus: string | null;
  dkimResult: string | null;
  spfResult: string | null;
  authResults: ForensicAuthResult[] | null;
  reportingMta: string | null;
  dsnGateway: string | null;
  remoteMta: string | null;
  userAgent: string | null;
  diagnosticCodes: string[] | null;
  recipientCount: number;
  recipientPseudonyms: string[] | null;
  envelopeFromPseudonym: string | null;
  messageIdPseudonym: string | null;
  subjectPseudonym: string | null;
  originalMessageDate: string | null;
  arrivedAt: string | null;
  hasOriginalHeaders: boolean;
  hasOriginalMessageIncluded: boolean;
  piiRetained: boolean;
  recipientAddresses: string[] | null;
  subjectLine: string | null;
  envelopeFrom: string | null;
  redactionVersion: number;
  retentionExpiresAt: string;
  receivedAt: string;
  domain: {
    id: string;
    name: string;
    status: string;
    collectForensicReports: boolean;
    client: { id: string; name: string; slug: string };
  };
  /** At least one identity survived redaction for this report. */
  piiAvailable: boolean;
  /** Identities exist but this caller's role may not read them. */
  piiWithheld?: boolean;
}

/**
 * GET /domains/:domainId/forensics. A page, not an array: the API applies the
 * limit and hands back a cursor, so a list that is treated as complete is a
 * claim the API never made.
 */
export interface ForensicListResponse extends ForensicRetentionSummary {
  items: ForensicReportRow[];
  nextCursor: string | null;
  hasMore: boolean;
}

/** PATCH /domains/:domainId/forensics — the collection opt in. */
export interface ForensicCollectionSettings {
  domain: {
    id: string;
    name: string;
    collectForensicReports: boolean;
    rufConfigured: boolean;
  };
  retentionDays: number;
  piiRetentionDays: number;
  redactionVersion: number;
}

/**
 * PATCH /domains/:domainId/forensics/identities.
 *
 * `purgedIdentities` is the count of reports whose stored recipient addresses,
 * subject lines and envelope senders were destroyed by this call. It is the
 * number the confirmation promised, so it is rendered rather than summarised.
 */
export interface ForensicIdentitySettings extends ForensicRetentionSummary {
  domain: {
    id: string;
    name: string;
    collectForensicReports: boolean;
    retainForensicPii: boolean;
    rufConfigured: boolean;
    forensicPiiEnabledAt: string | null;
  };
  purgedIdentities: number;
}

/** POST /domains/:domainId/forensics — 201 when stored, 200 when a duplicate. */
export interface ForensicIngestResult {
  duplicate: boolean;
  forensic: ForensicReportRow;
}

/** DELETE /domains/:domainId/forensics — the whole domain's forensic rows. */
export interface ForensicPurgeResult {
  deleted: number;
}

export interface ApiErrorBody {
  error: {
    code?: string;
    message?: string;
    /** Entitlement key on 402 FEATURE_NOT_IN_PLAN. Routes the upgrade prompt. */
    feature?: string;
    /** Quota key on 402 PLAN_LIMIT_REACHED. */
    quota?: string;
    /** The API's own plan wording on a 402 — quoted, never rebuilt in the UI. */
    plan?: string;
    planLabel?: string;
    requiredIn?: string;
    upgradeTo?: string;
    /** PLAN_CHANGE_OVER_QUOTA carries named overages directly on the error —
     *  the wire format is flat ({ error: { code, message, overage, from, to } }),
     *  rendered as rows. The message stays the headline, and nothing is ever
     *  regexed out of a sentence. */
    overage?: PlanOverageRow[];
    from?: string;
    to?: string;
    /** A 409 DNS_CHANGED carries the new preview so the dialog can ask again. */
    preview?: DnsPublishPreview;
    /**
     * Set by the browser call layer (lib/ops-client.ts), never by the API body:
     * the seconds a 429 or 503 asked the caller to wait, read from its
     * Retry-After header, so the refusal can say how long.
     */
    retryAfterSeconds?: number;
    /** A 409 from hosted DMARC: the blockers, or the current view on a version conflict. */
    blockers?: string[];
    view?: HostedDmarcView | ManagedSpfView;
    /** A 409 from managed SPF: per-source outcomes and why the record is not usable. */
    outcomes?: ManagedSpfOutcomeView[];
    errors?: string[];
    lookupCount?: number;
    partCount?: number;
    /**
     * A 400 from hosted BIMI: the labels of every check the upload failed, in
     * plain words. A list rather than a sentence because the person's next
     * action is to fix one of them in the file.
     */
    failed?: string[];
    /**
     * set on the 400 the identity route answers when a named-recipient purge
     * was asked for without `confirmNamePurge`. The flag is what tells the UI
     * the refusal is about the confirmation rather than about the request being
     * malformed, so it can offer the confirmation instead of quoting an error.
     */
    requiresNamePurgeConfirmation?: boolean;
  };
}
