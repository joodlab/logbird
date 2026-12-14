import { Input } from '@logbird/ui/components/ui/input';
import { Label } from '@logbird/ui/components/ui/label';
import { Textarea } from '@logbird/ui/components/ui/textarea';
import { useHydrated } from '@tanstack/react-router';
import { CircleAlertIcon, CircleCheckIcon, LoaderCircleIcon } from 'lucide-react';
import { type FormEvent, type ReactNode, useEffect, useRef, useState } from 'react';
import { type AroundMail, waitlistForm as words } from '../content/waitlist-form';
import { INTERESTS, NEEDS, VOLUMES } from '../lib/waitlist-options';

// Words: content/waitlist-form.ts (the page around the form renders content/contact.ts). Brief: marketing/copy/contact.md.
const mail = words.mail ? (
  <a className="text-link" href={words.mail.href}>
    {words.mail.label}
  </a>
) : null;
/** A status message, with the contact mailbox linked where the words leave room for it. */
const withMail = (text: string | AroundMail): ReactNode =>
  typeof text === 'string' ? (
    text
  ) : (
    <>
      {text.before}
      {mail}
      {text.after}
    </>
  );
const STATUS_MESSAGES: Record<string, { tone: 'ok' | 'error'; text: ReactNode }> = Object.fromEntries(
  Object.entries(words.status).map(([code, text]) => [code, { tone: code === 'ok' ? 'ok' : 'error', text: withMail(text) }]),
);
const messageFor = (code: string | undefined) => {
  if (!code) return;
  return Object.hasOwn(STATUS_MESSAGES, code) ? STATUS_MESSAGES[code] : STATUS_MESSAGES.error;
};

// The topics and the optional qualifying questions. Values: lib/waitlist-options.ts (no Zod in the browser), in order.
const VOLUME_OPTIONS = VOLUMES.map((value) => ({ value, label: words.volumes[value] }));
const NEED_OPTIONS = NEEDS.map((value) => ({ value, label: words.needs[value] }));
const INTEREST_OPTIONS = INTERESTS.map((value) => ({ value, label: words.interests[value] }));

interface Feedback {
  interest: string;
  status?: string;
  code: string;
  errors?: Record<string, string>;
}

/** Without JavaScript, the server redirects to `?status=<code>#waitlist-<code>` to reveal a :target message. */
export function WaitlistForm({ status, interest = 'cloud' }: { status?: string; interest?: string }) {
  // The page is prerendered once, without its query string, and hydrated at `?status=…` or `?interest=…`. The first
  // render must match that static HTML (no message, "cloud" checked), so both are applied after mount.
  const hydrated = useHydrated();
  const defaultInterest = hydrated ? interest : 'cloud';
  const [result, setResult] = useState<Feedback>();
  const [sending, setSending] = useState(false);
  const feedback = result?.interest === interest && result.status === status ? result : undefined;
  const current = messageFor(feedback?.code ?? (hydrated && !sending ? status : undefined));
  const formRef = useRef<HTMLFormElement>(null);
  const feedbackRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!current) return;
    const invalid = formRef.current?.querySelector<HTMLElement>('[aria-invalid="true"]');
    (invalid ?? feedbackRef.current)?.focus();
  }, [current]);
  const pending = useRef(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending.current) return;
    pending.current = true;
    const form = event.currentTarget;
    const report = (code: string, errors?: Feedback['errors']) => setResult({ interest, status, code, errors });
    setSending(true);
    setResult(undefined);
    try {
      const data = new FormData(form);
      const response = await fetch(form.action, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...Object.fromEntries(data), needs: data.getAll('needs') }),
      });
      if (!response.ok) {
        const { error } = await response.json();
        const code = typeof error?.code === 'string' && messageFor(error.code)?.tone === 'error' ? error.code : 'error';
        const errors: Record<string, string> = {};
        for (const [name, messages] of Object.entries(error?.details ?? {})) {
          if (Array.isArray(messages) && messages.every((item) => typeof item === 'string')) {
            errors[name] = messages.join(' ');
          }
        }
        report(code, errors);
        return;
      }
      const body = await response.json();
      if (body?.ok !== true) {
        report('error');
        return;
      }
      form.reset();
      report('ok');
    } catch {
      report('error');
    } finally {
      pending.current = false;
      setSending(false);
    }
  }
  const errors = feedback?.errors ?? {};
  const field = (name: string, hint?: string) => ({
    disabled: sending,
    'aria-invalid': Boolean(errors[name]),
    'aria-describedby': [hint, errors[name] && `${name}-error`].filter(Boolean).join(' ') || undefined,
  });
  const fieldError = (name: string) =>
    errors[name] ? (
      <p className="field-error" id={`${name}-error`}>
        {name === 'email' ? words.emailInvalid : errors[name]}
      </p>
    ) : null;
  return (
    <form action="/site-api/waitlist" aria-busy={sending} className="waitlist-form" method="post" onSubmit={submit} ref={formRef}>
      <noscript>
        {Object.entries(STATUS_MESSAGES).map(([key, value]) => (
          <p className="native-status rounded-lg border px-4 py-3 text-sm" id={`waitlist-${key}`} key={key} tabIndex={-1}>
            {value.text}
          </p>
        ))}
      </noscript>
      <div className="form-field">
        <Label htmlFor="email">{words.labels.email}</Label>
        <Input
          autoComplete="email"
          id="email"
          maxLength={254}
          name="email"
          placeholder={words.emailPlaceholder}
          required
          type="email"
          {...field('email')}
        />
        {fieldError('email')}
      </div>
      <div className="grid gap-5 sm:grid-cols-2">
        <div className="form-field">
          <Label htmlFor="name">{words.labels.name}</Label>
          <Input autoComplete="name" id="name" maxLength={200} name="name" {...field('name')} />
          {fieldError('name')}
        </div>
        <div className="form-field">
          <Label htmlFor="company">{words.labels.company}</Label>
          <Input autoComplete="organization" id="company" maxLength={200} name="company" {...field('company')} />
          {fieldError('company')}
        </div>
      </div>
      <fieldset className="form-field" key={defaultInterest}>
        <legend className="mb-2 font-medium text-sm">{words.labels.interest}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {INTEREST_OPTIONS.map((option) => (
            <label
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border bg-background px-3 py-2 text-sm has-[:checked]:border-brand has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50"
              key={option.value}
            >
              <input
                className="accent-[var(--brand)]"
                defaultChecked={option.value === defaultInterest}
                name="interest"
                type="radio"
                value={option.value}
                {...field('interest')}
              />
              {option.label}
            </label>
          ))}
        </div>
        {fieldError('interest')}
      </fieldset>
      <div className="form-field">
        <Label htmlFor="volume">{words.labels.volume}</Label>
        <select
          className="h-10 rounded-md border bg-background px-3 text-sm sm:max-w-xs"
          defaultValue=""
          id="volume"
          name="volume"
          {...field('volume')}
        >
          <option value="">{words.labels.volumeNone}</option>
          {VOLUME_OPTIONS.map((option) => (
            <option key={option.value} value={option.value}>
              {option.label}
            </option>
          ))}
        </select>
        {fieldError('volume')}
      </div>
      <fieldset className="form-field">
        <legend className="mb-2 font-medium text-sm">{words.labels.needs}</legend>
        <div className="grid gap-2 sm:grid-cols-2">
          {NEED_OPTIONS.map((option) => (
            <label
              className="flex min-h-11 cursor-pointer items-center gap-3 rounded-lg border bg-background px-3 py-2 text-sm has-[:checked]:border-brand has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring/50"
              key={option.value}
            >
              <input className="accent-[var(--brand)]" name="needs" type="checkbox" value={option.value} {...field('needs')} />
              {option.label}
            </label>
          ))}
        </div>
        {fieldError('needs')}
      </fieldset>
      <div className="form-field">
        <Label htmlFor="message">{words.labels.message}</Label>
        <Textarea id="message" maxLength={2000} name="message" rows={4} {...field('message', 'message-hint')} />
        <p className="text-muted-foreground text-xs" id="message-hint">
          {words.messageHint}
        </p>
        {fieldError('message')}
      </div>
      <div aria-hidden="true" className="honeypot">
        <label htmlFor="website">{words.labels.website}</label>
        <input autoComplete="off" id="website" name="website" tabIndex={-1} />
      </div>
      <div className="flex flex-col gap-3">
        <button
          aria-live="polite"
          aria-describedby="form-privacy"
          className="inline-flex h-12 min-w-36 items-center justify-center gap-2 rounded-md bg-primary px-5 font-medium text-primary-foreground text-sm transition-colors hover:bg-primary/80 disabled:cursor-wait disabled:opacity-60 sm:self-start"
          disabled={sending}
          type="submit"
        >
          {sending ? <LoaderCircleIcon aria-hidden="true" className="size-4 motion-safe:animate-spin" /> : null}
          {sending ? words.submit.sending : words.submit.idle}
        </button>
        <p className="text-muted-foreground text-xs" id="form-privacy">
          {words.consent.before}{' '}
          <a className="text-link" href="/legal/privacy">
            {words.consent.link}
          </a>
          {words.consent.after}
        </p>
      </div>
      <div aria-atomic="true" aria-live="polite">
        {current ? (
          <p
            ref={feedbackRef}
            tabIndex={-1}
            className={
              current.tone === 'ok'
                ? 'flex items-start gap-2 rounded-lg border border-outcome-success/40 px-4 py-3 text-sm'
                : 'flex items-start gap-2 rounded-lg border border-destructive/40 px-4 py-3 text-sm'
            }
          >
            {current.tone === 'ok' ? (
              <CircleCheckIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-outcome-success" />
            ) : (
              <CircleAlertIcon aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-destructive" />
            )}
            <span>{current.text}</span>
          </p>
        ) : null}
      </div>
    </form>
  );
}
