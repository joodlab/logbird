import { expect, it } from 'vitest';
import { projectCrumbName } from './top-bar';

const beforeRename = { name: 'Alpha', updatedAt: '2026-11-23T12:00:00.000Z' };
const afterRename = { name: 'Beta', updatedAt: '2026-11-23T12:00:00.001Z' };

it('keeps the renamed list entry when a pre-rename detail arrives late', () => {
  expect(projectCrumbName(afterRename, beforeRename)).toBe('Beta');
});

it('shows a newer detail when a failed list refresh leaves the old name cached', () => {
  expect(projectCrumbName(beforeRename, afterRename)).toBe('Beta');
});

it('prefers the list when both timestamps match', () => {
  expect(projectCrumbName(afterRename, { ...afterRename, name: 'Alpha' })).toBe('Beta');
});

it('accepts older servers and prefers a versioned name during a rolling upgrade', () => {
  expect(projectCrumbName({ name: 'Alpha' }, afterRename)).toBe('Beta');
  expect(projectCrumbName(afterRename, { name: 'Alpha' })).toBe('Beta');
  expect(projectCrumbName({ name: 'List' }, { name: 'Detail' })).toBe('List');
});

it('names the project from the detail while the list lacks it, and from the list alone otherwise', () => {
  expect(projectCrumbName(undefined, afterRename)).toBe('Beta');
  expect(projectCrumbName(beforeRename, undefined)).toBe('Alpha');
  expect(projectCrumbName(undefined, undefined)).toBeUndefined();
});
