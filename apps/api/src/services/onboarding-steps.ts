/**
 * onboarding-steps.ts — what the two DMARC setup steps say, from what DNS
 * actually answered.
 *
 * The domain row keeps only the record text (`dmarcRecord`), and it is null in
 * three different situations: no scan has read the domain yet, the last scan
 * found no record at _dmarc, and the last scan's lookup failed. The old wording
 * read all three as "The record has no rua= tag", which describes a record that
 * does not exist and calls a failed lookup an answer. The last completed scan
 * says which of the three it is (its result.dmarc.status), so the words follow
 * that, and only a record that exists is ever said to lack rua=.
 *
 * Statuses are not decided here: they stay where they were, in
 * onboarding.service.ts. Only the detail lines are.
 */

import { addReportAddress } from './dns-automation/records.js';

/**
 * The change to make when the domain already publishes a DMARC record.
 *
 * The starter suggestion is always a fresh p=none record. Offered over an
 * existing p=quarantine or p=reject record, "publish this" relaxed enforcement
 * and dropped sp=, adkim=, ruf= and the other provider's rua= in one edit. Over
 * a record that exists, the only change setup needs is our address in rua=,
 * which is what the Cloudflare publish already does (addReportAddress). This
 * is that same value, for a person editing DNS by hand.
 */
export interface ExistingRecordUpdate {
  host: string;
  /** The record DNS carries now, as the last completed scan stored it. */
  current: string;
  /** The same record with our address in rua=; equal to current when it is already there. */
  value: string;
  /** p= as published, kept unchanged. */
  policy: string | null;
  alreadyReporting: boolean;
  notes: string[];
}

export function existingRecordUpdate(input: {
  domainName: string;
  record: string;
  policy: string | null;
  clientAddress: string;
  /** The record already names this client's address (or ours) in rua=. */
  alreadyReporting: boolean;
}): ExistingRecordUpdate {
  const host = `_dmarc.${input.domainName}`;
  const current = input.record.trim();
  const policy = input.policy ? `p=${input.policy}` : 'the published policy';
  if (input.alreadyReporting) {
    return {
      host,
      current,
      value: current,
      policy: input.policy,
      alreadyReporting: true,
      notes: [`The record at ${host} already sends aggregate reports here. Nothing in it needs to change.`],
    };
  }
  return {
    host,
    current,
    value: addReportAddress(current, input.clientAddress),
    policy: input.policy,
    alreadyReporting: false,
    notes: [
      `This is the record ${input.domainName} already publishes, with ${input.clientAddress} added to rua=. ${policy} and every other tag are kept exactly as written, so enforcement does not change.`,
      `Edit the existing TXT record at ${host} to this value. Do not add a second DMARC record, and do not replace it with a p=none starter record: that would relax the policy and drop the other tags.`,
    ],
  };
}

/** What the last completed DNS scan found at _dmarc, or that none has run. */
export type DmarcLookup = 'found' | 'missing' | 'error' | 'unchecked';

/** The DMARC lookup outcome stored in a scan's result JSON. */
export function dmarcLookupFromScan(scan: { result: unknown } | null): DmarcLookup {
  if (!scan || !scan.result || typeof scan.result !== 'object') return 'unchecked';
  const dmarc = (scan.result as { dmarc?: { status?: unknown } }).dmarc;
  const status = dmarc && typeof dmarc === 'object' ? dmarc.status : undefined;
  return status === 'found' || status === 'missing' || status === 'error' ? status : 'unchecked';
}

/**
 * What the step should go on, from two scans.
 *
 * A scan whose DMARC lookup failed is stored as FAILED, with its result, and
 * leaves the domain row as the last completed scan wrote it (domain-scan
 * service). So the domain's stored record and the last COMPLETED scan agree,
 * and the newest attempt says whether DNS could be read at all. A lookup error
 * on the newest attempt wins; otherwise the completed scan's answer stands. A
 * scan that failed for another reason (SPF) says nothing new about _dmarc.
 */
export function dmarcLookupFromScans(lastCompleted: { result: unknown } | null, lastAttempt: { result: unknown } | null): DmarcLookup {
  if (dmarcLookupFromScan(lastAttempt) === 'error') return 'error';
  return dmarcLookupFromScan(lastCompleted);
}

export function dmarcPublishedDetail(input: {
  domainName: string;
  /** A v=DMARC1 record is stored for the domain. */
  dmarcPublished: boolean;
  policy: string | null;
  lookup: DmarcLookup;
}): string {
  if (input.dmarcPublished) return `A DMARC record is published with p=${input.policy ?? 'unknown'}.`;
  const host = `_dmarc.${input.domainName}`;
  if (input.lookup === 'error') {
    return `The last DNS check could not read ${host}: the lookup failed, which is not the same as no record. The next check tries again.`;
  }
  if (input.lookup === 'missing' || input.lookup === 'found') {
    // 'found' without a stored v=DMARC1 record: something is at the name, but
    // not a DMARC record receivers would apply.
    return `No DMARC record was found at ${host} on the last DNS check. Publish the generated TXT record with p=none to begin monitoring.`;
  }
  return 'Publish the generated TXT record at _dmarc with p=none to begin monitoring.';
}

export function aggregateReportingDetail(input: {
  dmarcPublished: boolean;
  lookup: DmarcLookup;
  /** Reports can reach this workspace: our address, an enabled inbox, or reports already in. */
  collectable: boolean;
  reportsReceived: boolean;
  collectableByAddress: boolean;
  mailtoHosts: string[];
  webOnly: boolean;
  /** rua=mailto: targets in the stored record. */
  mailtoCount: number;
  clientAddress: string;
}): string {
  if (input.collectable) {
    if (input.reportsReceived) return 'Aggregate reports have already been received for this domain.';
    if (input.collectableByAddress) {
      return 'The record includes our rua=mailto: address, so reports will be delivered to DMARC Harbor.';
    }
    return `The record sends reports to ${input.mailtoHosts.join(', ')}, and this workspace collects reports from its own mailbox.`;
  }
  if (!input.dmarcPublished) {
    if (input.lookup === 'error') {
      return 'Not known yet: the DMARC record could not be read on the last DNS check, so whether it asks for reports is still open.';
    }
    if (input.lookup === 'missing' || input.lookup === 'found') {
      return 'No DMARC record was found, so receivers are not asked for reports yet. The record to publish asks for them with rua=.';
    }
    return 'Waits for the DMARC record: its rua= address is where receivers send reports.';
  }
  if (input.webOnly) {
    return 'This domain publishes reports to a web endpoint rather than a mailbox. DMARC Harbor does not read reports from there yet, so nothing will arrive for this domain until that is arranged.';
  }
  if (input.mailtoCount > 0) {
    return `The record sends reports to ${input.mailtoHosts.join(', ')} but not to DMARC Harbor. Add ${input.clientAddress} to rua, or start a switch from the domain page.`;
  }
  return `The published DMARC record has no rua= tag, so no reports will arrive. Add rua=mailto:${input.clientAddress} to it.`;
}
