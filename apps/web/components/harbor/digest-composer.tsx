"use client";

/**
 * digest-composer.tsx — the Digests page's new-digest form and the header
 * action that brings it to hand (form-composer.tsx does the work).
 *
 * The page reads the schedule first, with the form beside it from lg. Below
 * lg the header's Schedule digest opens the same DigestForm in a dialog; from
 * lg it brings the inline form into view with the cursor in Domain. A
 * #new-digest link opens it either way.
 *
 * Who is offered this is decided by the page: the role must hold
 * report:update (owner, admin, analyst) and the plan `digests`.
 */

import type { ComponentProps } from "react";
import { DigestForm } from "./digest-form";
import { Composer, ComposerAction } from "./form-composer";

export const DIGEST_HASH = "#new-digest";
const TRIGGER_ID = "header-schedule-digest";

/** The header's Schedule digest. */
export function ScheduleDigestAction() {
  return (
    <ComposerAction hash={DIGEST_HASH} testId={TRIGGER_ID}>
      Schedule digest
    </ComposerAction>
  );
}

type FormProps = Omit<ComponentProps<typeof DigestForm>, "titled" | "onCreated">;

export function DigestComposer(props: FormProps) {
  return (
    <Composer
      hash={DIGEST_HASH}
      triggerId={TRIGGER_ID}
      title="New digest"
      testId="digest-dialog"
      inlineTestId="digest-inline"
      firstField="digest-domain"
      toastTitle="Digest scheduled"
      renderForm={({ inDialog, onCreated }) => <DigestForm {...props} titled={!inDialog} onCreated={onCreated} />}
    />
  );
}
