// @vitest-environment happy-dom
import type { SetupStep } from '@logbird/contracts';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { StepSection } from './step-section';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const copy = { title: 'Send your first event', detail: 'Test the integration', action: 'Send event' };
const host = document.createElement('div');
let root: ReturnType<typeof createRoot>;

const show = (status: SetupStep['status'], linked = false) => {
  const step: SetupStep = { id: 'first_event', status, required: true, completedAt: null };
  act(() =>
    root.render(
      <StepSection copy={copy} key={String(linked)} linked={linked} step={step}>
        <input />
      </StepSection>,
    ),
  );
  return host.querySelector('button') as HTMLButtonElement;
};

afterEach(() => {
  act(() => root.unmount());
  vi.restoreAllMocks();
});

it('polling changes the status without resetting the panel or changing an uncontrolled default (#319)', () => {
  root = createRoot(host);
  const error = vi.spyOn(console, 'error');
  const warn = vi.spyOn(console, 'warn');
  const trigger = show('todo');
  const input = host.querySelector('input');
  expect(input).not.toBeNull();
  expect(show('done').getAttribute('aria-expanded')).toBe('true');
  expect(host.querySelector('input')).toBe(input);
  act(() => trigger.click());
  expect(show('attention').getAttribute('aria-expanded')).toBe('false');
  expect([...error.mock.calls, ...warn.mock.calls].flat().join(' ')).not.toContain('default open state');
});

it('starts completed steps folded unless opened by a deep link', () => {
  root = createRoot(host);
  expect(show('done').getAttribute('aria-expanded')).toBe('false');
  expect(show('done', true).getAttribute('aria-expanded')).toBe('true');
});
