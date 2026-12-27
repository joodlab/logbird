// The server runs these through tsx with the classic JSX runtime, so React must be in scope.
import * as React from 'react';
import { formatDateTime, hostOf } from '../format';
import type { EmailDefinition } from '../render';
import { plainText } from '../text';
import { DetailRows, EmailLayout, Note, Paragraph, Spacer, Strong, Title } from './components';

/** Sent once, to the address of an account that was just deleted. */
export interface AccountDeletedEmailProps {
  appUrl: string;
  email: string;
  deletedAt: Date;
}

const TITLE = 'Your account was deleted';
const LEAD = 'You are signed out everywhere, and removed from every workspace you belonged to.';
const details = (p: AccountDeletedEmailProps) => [
  { label: 'Account', value: p.email },
  { label: 'Deleted', value: formatDateTime(p.deletedAt) },
];
const reason = (p: AccountDeletedEmailProps) => `the Logbird account for ${p.email} was deleted on ${hostOf(p.appUrl)}.`;
const NOTE_TITLE = 'What stays';
const NOTE =
  'Workspaces keep their audit history, including events that name you. Ask an owner of the workspace about those. If you did not delete this account, contact whoever runs this Logbird.';

export function AccountDeletedEmail(props: AccountDeletedEmailProps) {
  return (
    <EmailLayout appUrl={props.appUrl} preview={LEAD} reason={reason(props)} title={TITLE}>
      <Title>{TITLE}</Title>
      <Paragraph>
        The Logbird account for <Strong>{props.email}</Strong> is gone. {LEAD}
      </Paragraph>
      <Spacer height={4} />
      <DetailRows rows={details(props)} />
      <Note title={NOTE_TITLE}>{NOTE}</Note>
    </EmailLayout>
  );
}

export const accountDeleted: EmailDefinition<AccountDeletedEmailProps> = {
  id: 'account-deleted',
  name: 'Account deleted',
  recipient: 'email',
  subject: () => 'Your Logbird account was deleted',
  preview: () => LEAD,
  text: (p) =>
    plainText({
      title: TITLE,
      appUrl: p.appUrl,
      reason: reason(p),
      blocks: [`The Logbird account for ${p.email} is gone. ${LEAD}`, { details: details(p) }, { title: NOTE_TITLE, note: NOTE }],
    }),
  Component: AccountDeletedEmail,
};
