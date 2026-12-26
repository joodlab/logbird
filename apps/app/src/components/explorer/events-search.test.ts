import { compileQuestion, type SupportQuestion } from '@logbird/contracts';
import { defaultParseSearch, defaultStringifySearch } from '@tanstack/react-router';
import { expect, it } from 'vitest';
import { askedQuestion } from '@/lib/query-questions';
import { Route } from '@/routes/_authed/_workspace/p.$projectId.events';

const validate = Route.options.validateSearch as unknown as { parse: (search: unknown) => { q?: string; ask?: SupportQuestion } };
const question: SupportQuestion = { id: 'value_changed', field: 'status', after: '42' };
const { q } = compileQuestion(question);

it('keeps the asked question through the URL', () => {
  const read = validate.parse(defaultParseSearch(defaultStringifySearch({ q, ask: question })));
  expect(askedQuestion(read.q ?? '', 'query', read.ask)).toEqual(question);
});

it('opens a link with a broken question as its plain query', () => {
  expect(validate.parse({ q, ask: { id: 'value_changed' } })).toEqual({ q });
  expect(validate.parse({ q, ask: 'nonsense' })).toEqual({ q });
});
