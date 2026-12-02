import { describe, expect, it } from 'vitest';
import {
  aggregateReportingDetail,
  dmarcLookupFromScan,
  dmarcLookupFromScans,
  dmarcPublishedDetail,
  existingRecordUpdate,
} from '../src/services/onboarding-steps.js';
import { recordNotes } from '../src/services/dmarc-rollout.service.js';

/**
 * The setup steps used to read a missing DMARC record as "The record has no
 * rua= tag": a record that does not exist was described as one that does, and
 * a failed lookup looked like an answer. These are the cases that must stay
 * apart.
 */
const ADDRESS = 'dmarc-reports@reports.dmarcharbor.example';
const base = {
  collectable: false,
  reportsReceived: false,
  collectableByAddress: false,
  mailtoHosts: [] as string[],
  webOnly: false,
  mailtoCount: 0,
  clientAddress: ADDRESS,
};

describe('the DMARC lookup a setup step reads', () => {
  it('is the last completed scan’s dmarc status', () => {
    expect(dmarcLookupFromScan({ result: { dmarc: { status: 'found' } } })).toBe('found');
    expect(dmarcLookupFromScan({ result: { dmarc: { status: 'missing' } } })).toBe('missing');
    expect(dmarcLookupFromScan({ result: { dmarc: { status: 'error' } } })).toBe('error');
  });

  it('takes a failed lookup on the newest attempt over the last completed answer', () => {
    const missing = { result: { dmarc: { status: 'missing' } } };
    const found = { result: { dmarc: { status: 'found' } } };
    const lookupFailed = { result: { dmarc: { status: 'error' } } };
    const spfFailed = { result: { dmarc: { status: 'found' }, spf: { status: 'error' } } };
    expect(dmarcLookupFromScans(missing, lookupFailed)).toBe('error');
    expect(dmarcLookupFromScans(found, lookupFailed)).toBe('error');
    expect(dmarcLookupFromScans(missing, missing)).toBe('missing');
    // A scan that failed on SPF says nothing new about _dmarc.
    expect(dmarcLookupFromScans(missing, spfFailed)).toBe('missing');
    expect(dmarcLookupFromScans(null, lookupFailed)).toBe('error');
    expect(dmarcLookupFromScans(null, null)).toBe('unchecked');
  });

  it('is unchecked when no scan has run or the result carries no status', () => {
    expect(dmarcLookupFromScan(null)).toBe('unchecked');
    expect(dmarcLookupFromScan({ result: null })).toBe('unchecked');
    expect(dmarcLookupFromScan({ result: { dmarc: {} } })).toBe('unchecked');
    expect(dmarcLookupFromScan({ result: { dmarc: { status: 'surprising' } } })).toBe('unchecked');
  });
});

describe('Receive aggregate reports', () => {
  it('says no DMARC record was found, never that a record lacks rua=, when DNS has none', () => {
    const detail = aggregateReportingDetail({ ...base, dmarcPublished: false, lookup: 'missing' });
    expect(detail).toMatch(/^No DMARC record was found/);
    expect(detail).not.toMatch(/has no rua/);
  });

  it('says a published record has no rua= only when the record exists', () => {
    const detail = aggregateReportingDetail({ ...base, dmarcPublished: true, lookup: 'found' });
    expect(detail).toBe(`The published DMARC record has no rua= tag, so no reports will arrive. Add rua=mailto:${ADDRESS} to it.`);
  });

  it('keeps a record with our reporting address as delivered', () => {
    const detail = aggregateReportingDetail({
      ...base,
      dmarcPublished: true,
      lookup: 'found',
      collectable: true,
      collectableByAddress: true,
      mailtoCount: 1,
    });
    expect(detail).toBe('The record includes our rua=mailto: address, so reports will be delivered to DMARC Harbor.');
  });

  it('keeps a record that reports elsewhere distinct from one without rua=', () => {
    const detail = aggregateReportingDetail({
      ...base,
      dmarcPublished: true,
      lookup: 'found',
      mailtoCount: 1,
      mailtoHosts: ['other-vendor.example'],
    });
    expect(detail).toMatch(/^The record sends reports to other-vendor\.example but not to DMARC Harbor\./);
  });

  it('calls a failed lookup unknown, not missing', () => {
    const detail = aggregateReportingDetail({ ...base, dmarcPublished: false, lookup: 'error' });
    expect(detail).toMatch(/^Not known yet/);
    expect(detail).not.toMatch(/No DMARC record was found|has no rua/);
  });

  it('claims nothing about DNS before any scan has read it', () => {
    const detail = aggregateReportingDetail({ ...base, dmarcPublished: false, lookup: 'unchecked' });
    expect(detail).not.toMatch(/found|has no rua|could not be read/);
  });

  it('keeps reports already received as the strongest evidence', () => {
    const detail = aggregateReportingDetail({ ...base, dmarcPublished: false, lookup: 'error', collectable: true, reportsReceived: true });
    expect(detail).toBe('Aggregate reports have already been received for this domain.');
  });
});

describe('a domain that already publishes a DMARC record', () => {
  // The regression: the setup screens offered a fresh p=none record with
  // "replace it", which over these records relaxes enforcement and drops tags.
  const domainName = 'thrandle-build.example';

  it('keeps p=reject and every other tag, and adds our address beside the other provider', () => {
    const record = 'v=DMARC1; p=reject; sp=quarantine; adkim=s; aspf=r; fo=1; rua=mailto:dmarc@other-vendor.example; ruf=mailto:forensic@other-vendor.example';
    const update = existingRecordUpdate({ domainName, record, policy: 'reject', clientAddress: ADDRESS, alreadyReporting: false });
    expect(update.value).toBe(
      `v=DMARC1; p=reject; sp=quarantine; adkim=s; aspf=r; fo=1; rua=mailto:${ADDRESS},mailto:dmarc@other-vendor.example; ruf=mailto:forensic@other-vendor.example`,
    );
    expect(update.value).not.toMatch(/p=none/);
    expect(update.notes.join(' ')).toMatch(/p=reject and every other tag are kept/);
    expect(update.notes.join(' ')).toMatch(/do not replace it with a p=none starter record/);
  });

  it('adds rua= to a p=quarantine record that has none, keeping its policy', () => {
    const update = existingRecordUpdate({
      domainName,
      record: 'v=DMARC1; p=quarantine; sp=reject',
      policy: 'quarantine',
      clientAddress: ADDRESS,
      alreadyReporting: false,
    });
    expect(update.value).toBe(`v=DMARC1; p=quarantine; sp=reject; rua=mailto:${ADDRESS}`);
    expect(update.current).toBe('v=DMARC1; p=quarantine; sp=reject');
  });

  it('changes nothing when the record already reports here', () => {
    const record = `v=DMARC1; p=reject; rua=mailto:${ADDRESS}`;
    const update = existingRecordUpdate({ domainName, record, policy: 'reject', clientAddress: ADDRESS, alreadyReporting: true });
    expect(update.value).toBe(record);
    expect(update.alreadyReporting).toBe(true);
  });

  it('never tells the starter record to replace an existing one', () => {
    const notes = recordNotes(domainName, 'none', { testing: false, nonExistentSubdomains: null });
    expect(notes[0]).toMatch(/if there is no DMARC record there yet/);
    expect(notes[0]).toMatch(/keep it and add this record's rua= address/);
    expect(notes[0]).not.toMatch(/replace any DMARC record/);
  });
});

describe('Publish a DMARC record', () => {
  const domainName = 'pellowyn-smiles.example';

  it('names the host that has no record when DNS answered without one', () => {
    expect(dmarcPublishedDetail({ domainName, dmarcPublished: false, policy: null, lookup: 'missing' })).toBe(
      'No DMARC record was found at _dmarc.pellowyn-smiles.example on the last DNS check. Publish the generated TXT record with p=none to begin monitoring.',
    );
  });

  it('says a failed lookup failed, and is not "no record"', () => {
    const detail = dmarcPublishedDetail({ domainName, dmarcPublished: false, policy: null, lookup: 'error' });
    expect(detail).toMatch(/could not read _dmarc\.pellowyn-smiles\.example/);
    expect(detail).toMatch(/not the same as no record/);
  });

  it('keeps the published policy once a record is stored', () => {
    expect(dmarcPublishedDetail({ domainName, dmarcPublished: true, policy: 'quarantine', lookup: 'found' })).toBe(
      'A DMARC record is published with p=quarantine.',
    );
  });

  it('gives the plain instruction before any scan has read the domain', () => {
    expect(dmarcPublishedDetail({ domainName, dmarcPublished: false, policy: null, lookup: 'unchecked' })).toBe(
      'Publish the generated TXT record at _dmarc with p=none to begin monitoring.',
    );
  });
});
