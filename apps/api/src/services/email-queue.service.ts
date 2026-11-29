import { Prisma } from '@prisma/client';
import { env } from '../config/env.js';
import { prisma } from '../database/prisma.js';
import { sendEmail } from '../email/email.service.js';
import { UndeliverableRecipientError } from '../email/reserved-recipient.js';
import { withJobLease } from '../scheduler/job-lease.service.js';

/**
 * Email delivery that survives a provider outage.
 *
 * Every send used to be fire and forget: a floating promise with a log line on
 * failure. That is the right instinct for a notification, which is never worth failing
 * a request over, and the wrong mechanism when the message is the only copy of
 * something the customer needs. A password reset, a domain verification link, or the
 * confirmation that an erasure has completed simply does not exist anywhere else, and
 * a thirty second Resend outage threw all of them away with a line in a log nobody is
 * watching.
 *
 * So sends are written down first and delivered second. The caller's behaviour does not
 * change: nothing here throws, and a notification still cannot fail a request.
 */

/**
 * Attempts before a message is given up on.
 *
 * With the backoff below that is roughly four hours of trying. Long enough to ride out
 * a provider incident, short enough that a genuinely undeliverable address is not
 * retried for days.
 */
export const maxEmailAttempts = 8;

/** Base for the exponential backoff, doubling each attempt up to the cap below. */
const backoffBaseMs = 30_000;
const backoffCapMs = 60 * 60 * 1000;

export function backoffFor(attempt: number): number {
  return Math.min(backoffBaseMs * 2 ** Math.max(0, attempt - 1), backoffCapMs);
}

export interface QueueInput {
  kind: string;
  to: string;
  subject: string;
  html: string;
  text: string;
  idempotencyKey?: string;
  organizationId?: string;
  /** A From header for this message only; absent sends from EMAIL_FROM. */
  from?: string;
  /** A Reply-To for this message only; absent sends none. */
  replyTo?: string;
}

/**
 * Writes the message down. Synchronous, and it has to be.
 *
 * The caller's request may end the moment this returns, so anything deferred to a
 * promise risks losing the row along with the reason it was queued.
 */
export async function enqueueEmail(input: QueueInput, now = new Date()): Promise<void> {
  try {
    await prisma.emailDelivery.create({
      data: {
        kind: input.kind,
        to: input.to,
        subject: input.subject,
        html: input.html,
        text: input.text,
        organizationId: input.organizationId ?? null,
        // Kept with the message rather than worked out again at delivery, so a
        // retry hours later still says who sent it.
        fromHeader: input.from ?? null,
        replyToHeader: input.replyTo ?? null,
        /**
         * Written from here rather than left to the column default.
         *
         * The default would come from the database clock while every "is it due"
         * comparison comes from this process's clock. When those two disagree by even a
         * little, a freshly queued message is not due yet, and the pass silently does
         * nothing. Same clock on both sides removes the whole class of problem.
         */
        nextAttemptAt: now,
        ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002') {
      // The same logical message is already queued. Not an error: a retried request
      // should not become a second password reset link.
      return;
    }

    const detail = error instanceof Error ? error.message : 'Unknown email queue error.';
    console.error(`[email] could not queue "${input.kind}" to ${input.to}: ${detail}`);
    return;
  }

  /**
   * In development, delivered now rather than on the next tick.
   *
   * The queue exists so a provider outage does not destroy a password reset, and it
   * costs a sign-up nothing in production, where the scheduler runs every thirty
   * seconds. In development it costs something real: the verification email is the
   * only thing standing between someone and the sign-in screen, it is printed to this
   * process's console, and there is no inbox to look in. Waiting up to thirty seconds
   * for it reads as "sign-up is broken" rather than as a queue.
   *
   * Scoped to `development` exactly, not to "not production". Under test the console
   * provider is also configured, and draining there silently emptied rows the suite had
   * deliberately left pending - the tests asserting a retry schedule watched their own
   * fixtures get delivered out from under them.
   *
   * Not awaited, because the caller's request must not wait on the provider, and a
   * failure here has already been written down and will be retried by the scheduler.
   */
  // Drain immediately outside tests so transactional mail (sign-up verification,
  // password resets) sends right away even when EMAIL_QUEUE_INTERVAL_SECONDS is
  // set high (e.g. 2h to let Neon scale to zero). Under test, rows stay pending
  // so retry-schedule suites can assert on fixtures before draining.
  if (env.NODE_ENV !== 'test') {
    void drainEmailQueue(5).catch(() => undefined);
  }
}

export interface EmailSweep {
  sent: number;
  retried: number;
  dead: number;
  /** Reserved recipients (reserved-recipient.ts): written down, never sent, never retried. */
  skipped: number;
}

/**
 * Claims and delivers everything due.
 *
 * Rows are claimed one at a time with a conditional update on state, so several
 * instances draining at once each deliver a different message instead of all of them
 * delivering all of them.
 */
export async function drainEmailQueue(limit = 25, now = new Date()): Promise<EmailSweep> {
  const summary: EmailSweep = { sent: 0, retried: 0, dead: 0, skipped: 0 };

  for (let index = 0; index < limit; index += 1) {
    const due = await prisma.emailDelivery.findFirst({
      where: { state: 'PENDING', nextAttemptAt: { lte: now } },
      orderBy: { nextAttemptAt: 'asc' },
      // The attempt count is read before the claim so the backoff this claim
      // schedules is derived from it. Reading it after would require a second
      // round trip and would return the incremented value, scheduling the wrong
      // interval for the failure it is meant to represent.
      select: { id: true, attempts: true },
    });

    if (!due) {
      break;
    }

    const claim = await prisma.emailDelivery.updateMany({
      // The attempt count read above is part of the claim. The state stays
      // PENDING through a send, so `state` alone let two drainers that read the
      // same row both claim it and both send it; whichever writes second now
      // finds the count already moved and takes nothing.
      where: { id: due.id, state: 'PENDING', attempts: due.attempts, nextAttemptAt: { lte: now } },
      /**
       * The claim schedules its own retry, rather than leaving the row due now.
       *
       * The previous version counted the attempt and left `nextAttemptAt` where it
       * was, which meant a process dying between here and the outcome write left
       * the row still PENDING, still due, and with one attempt already spent.
       * The next pass claimed it again with no attempt having been made at all, so
       * each rolling deploy that terminated mid drain burned an attempt for free -
       * and eight of them move a stack of password resets to DEAD with nothing
       * having ever been sent.
       *
       * The backoff is derived from the attempt number this claim creates, so a
       * crash costs one interval exactly as a real failure does.
       */
      data: {
        lastAttemptAt: now,
        attempts: { increment: 1 },
        nextAttemptAt: new Date(now.getTime() + backoffFor(due.attempts)),
      },
    });

    // Another instance took it between the read and the claim.
    if (claim.count !== 1) {
      continue;
    }

    const row = await prisma.emailDelivery.findUniqueOrThrow({ where: { id: due.id } });

    try {
      const sent = await sendEmail({
        to: row.to,
        subject: row.subject,
        html: row.html,
        text: row.text,
        ...(row.idempotencyKey ? { idempotencyKey: row.idempotencyKey } : {}),
        ...(row.fromHeader ? { from: row.fromHeader } : {}),
        ...(row.replyToHeader ? { replyTo: row.replyToHeader } : {}),
      });

      // The row says what actually left: a message the provider refused from
      // the agency's own address went from the shared one (session 14).
      await prisma.emailDelivery.update({
        where: { id: row.id },
        data: {
          state: 'SENT',
          sentAt: new Date(),
          lastError: sent?.fellBack ? `Sent from the shared address; the provider refused ${row.fromHeader ?? 'the agency address'}.` : null,
          ...(sent?.fellBack ? { fromHeader: sent.sentFrom } : {}),
        },
      });
      summary.sent += 1;
    } catch (error) {
      if (error instanceof UndeliverableRecipientError) {
        // Final on the first attempt: retrying cannot make a reserved domain real.
        await prisma.emailDelivery.update({
          where: { id: row.id },
          data: { state: 'SKIPPED', lastError: error.message },
        });
        console.info(`[email] skipped "${row.kind}": ${error.message}`);
        summary.skipped += 1;
        continue;
      }

      const detail = error instanceof Error ? error.message : 'Unknown email delivery error.';
      const exhausted = row.attempts >= maxEmailAttempts;

      if (exhausted) {
        /**
         * Kept as a dead letter rather than deleted.
         *
         * A message that silently disappeared is the failure this whole table exists
         * to remove. A row saying which message gave up, for which address and after
         * how many attempts, is at least something an operator can see and resend.
         */
        await prisma.emailDelivery.update({
          where: { id: row.id },
          data: { state: 'DEAD', lastError: detail },
        });
        console.error(
          `[email] giving up on "${row.kind}" to ${row.to} after ${row.attempts} attempt(s): ${detail}`,
        );
        summary.dead += 1;
      } else {
        await prisma.emailDelivery.update({
          where: { id: row.id },
          data: { lastError: detail, nextAttemptAt: new Date(now.getTime() + backoffFor(row.attempts)) },
        });
        summary.retried += 1;
      }
    }
  }

  return summary;
}

/** One leased pass, so the fleet does not each drain the same rows. */
export async function runEmailQueueOnce(): Promise<EmailSweep> {
  const empty: EmailSweep = { sent: 0, retried: 0, dead: 0, skipped: 0 };

  try {
    const summary = await withJobLease('email-queue', async () => {
      const swept = await drainEmailQueue();

      if (swept.sent + swept.retried + swept.dead + swept.skipped > 0) {
        console.info(
          `[email] queue drained: ${swept.sent} sent, ${swept.retried} awaiting retry, ${swept.dead} given up, ${swept.skipped} skipped (reserved address)`,
        );
      }

      return swept;
    });

    return summary ?? empty;
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Unknown email queue error.';
    console.error(`[email] queue pass failed: ${detail}`);
    return empty;
  }
}