"use client";

/**
 * alert-rule-composer.tsx — the Alerts page's new-rule form and the header
 * action that brings it to hand (form-composer.tsx does the work).
 *
 * The page reads Events first, then Rules, with the form beside the rules from
 * lg. Below lg the header's New alert rule opens the same AlertRuleForm in a
 * dialog; from lg it brings the inline form into view with the cursor in
 * Domain. A #new-rule link opens it either way.
 *
 * Who is offered this is decided by the page: the role must hold
 * report:update (owner, admin, analyst) and the plan alerts.email.
 */

import type { ComponentProps } from "react";
import { AlertRuleForm } from "./alert-rule-form";
import { Composer, ComposerAction } from "./form-composer";

export const RULE_HASH = "#new-rule";
const TRIGGER_ID = "header-new-alert-rule";

/** The header's New alert rule. */
export function NewAlertRuleAction() {
  return (
    <ComposerAction hash={RULE_HASH} testId={TRIGGER_ID}>
      New alert rule
    </ComposerAction>
  );
}

type FormProps = Omit<ComponentProps<typeof AlertRuleForm>, "titled" | "onCreated">;

export function AlertRuleComposer(props: FormProps) {
  return (
    <Composer
      hash={RULE_HASH}
      triggerId={TRIGGER_ID}
      title="New alert rule"
      testId="alert-rule-dialog"
      inlineTestId="alert-rule-inline"
      firstField="alert-rule-domain"
      toastTitle="Alert rule created"
      renderForm={({ inDialog, onCreated }) => (
        <AlertRuleForm
          {...props}
          titled={!inDialog}
          onCreated={onCreated ? (name) => onCreated(`\u201c${name}\u201d is watching.`) : undefined}
        />
      )}
    />
  );
}
