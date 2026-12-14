// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WaitlistForm } from './waitlist-form';

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const post = vi.fn<typeof fetch>();

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('fetch', post.mockReset());
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

function render(props: { interest?: string; status?: string } = {}) {
  act(() => root.render(createElement(WaitlistForm, props)));
  const form = host.querySelector('form')!;
  const email = form.querySelector<HTMLInputElement>('#email')!;
  const message = form.querySelector('textarea')!;
  const submit = () => {
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
  };
  return { form, email, message, submit };
}

it('updates the topic and redirect feedback on navigation without discarding a draft', () => {
  const { form, message } = render({ interest: 'privacy', status: 'rate_limited' });
  expect(new FormData(form).get('interest')).toBe('privacy');
  expect(form.textContent).toContain('Too many attempts');
  message.value = 'Please contact me';
  render({ interest: 'self-host' });
  expect(new FormData(form).get('interest')).toBe('self-host');
  expect(form.textContent).not.toContain('Too many attempts');
  expect(message.value).toBe('Please contact me');
});

it('posts once while busy and resets to the URL topic on confirmed success', async () => {
  let complete!: (response: Response) => void;
  post.mockReturnValueOnce(
    new Promise((resolve) => {
      complete = resolve;
    }),
  );
  const { form, email, submit } = render({ interest: 'privacy' });
  act(() => {
    email.value = 'sender@example.test';
    form.querySelector<HTMLInputElement>('[value="updates"]')!.click();
    form.querySelector<HTMLInputElement>('[value="compliance"]')!.click();
    form.querySelector<HTMLInputElement>('[name="needs"][value="other"]')!.click();
    submit();
    submit();
  });
  expect(post).toHaveBeenCalledOnce();
  const [, request] = post.mock.calls[0]!;
  expect(request?.method).toBe('POST');
  expect(JSON.parse(String(request?.body))).toEqual({
    email: 'sender@example.test',
    name: '',
    company: '',
    interest: 'updates',
    volume: '',
    needs: ['compliance', 'other'],
    message: '',
    website: '',
  });
  expect(form.getAttribute('aria-busy')).toBe('true');
  expect(form.querySelector('button')?.disabled).toBe(true);
  expect(email.disabled).toBe(true);
  expect(form.textContent).toContain('Sending…');
  await act(async () => complete(Response.json({ ok: true })));
  expect(form.textContent).toContain("Thanks, we've got it");
  expect(document.activeElement?.textContent).toBe("Thanks, we've got it. We'll reply by email.");
  expect(email.disabled).toBe(false);
  expect(email.value).toBe('');
  expect(new FormData(form).get('interest')).toBe('privacy');
  expect(new FormData(form).getAll('needs')).toEqual([]);
});

it('focuses the first invalid field and links each error to the corresponding controls', async () => {
  const details = { message: ['Shorten the message.'], interest: ['Pick a topic.'], email: ['Invalid email'] };
  post.mockResolvedValueOnce(Response.json({ error: { code: 'validation_error', details } }, { status: 400 }));
  const { form, email, message, submit } = render();
  await act(async () => {
    email.value = 'invalid@example';
    submit();
  });
  expect(document.activeElement).toBe(email);
  expect(email.getAttribute('aria-invalid')).toBe('true');
  expect(email.getAttribute('aria-describedby')).toBe('email-error');
  expect(form.querySelector('#email-error')?.textContent).toBe('Enter a valid email address.');
  expect(form.querySelector('[name="interest"]')?.getAttribute('aria-describedby')).toBe('interest-error');
  expect(message.getAttribute('aria-describedby')).toBe('message-hint message-error');
  expect(form.querySelector('#message-error')?.textContent).toBe('Shorten the message.');
});

it.each([
  ['HTML', new Response('<html>Unavailable</html>')],
  ['unconfirmed JSON', Response.json({ ok: false })],
  ['malformed error details', Response.json({ error: { code: 'ok', details: { name: 'unexpected' } } }, { status: 503 })],
] as const)('preserves the draft on %s and allows a retry with no needs selected', async (_, response) => {
  post.mockResolvedValueOnce(response).mockResolvedValueOnce(Response.json({ ok: true }));
  const { form, email, submit } = render();
  await act(async () => {
    email.value = 'retry@example.test';
    submit();
  });
  expect(form.textContent).toContain("We couldn't send that.");
  expect(email.value).toBe('retry@example.test');
  expect(form.querySelector('button')?.disabled).toBe(false);
  await act(async () => submit());
  expect(JSON.parse(String(post.mock.calls[1]?.[1]?.body)).needs).toEqual([]);
  expect(form.textContent).toContain("Thanks, we've got it");
});
