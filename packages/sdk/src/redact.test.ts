import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type EventInput, IDENTIFIER_FIELDS, Logbird, redact, type ValueRedactionOptions } from './index';
import { createAudit, jobAudit } from './integration';

const rawJSON = (JSON as { rawJSON?: (value: string) => object }).rawJSON;

it('redacts nested metadata, actor fields, arrays and change values without mutation', () => {
  const event = {
    id: 'token-id',
    action: 'password.changed',
    actor: { id: 'user', token: 'secret' },
    metadata: { nested: [{ api_key: 'secret', safe: 1 }] },
    changes: [
      { field: 'password', before: { value: 'secret' }, after: 'secret' },
      { field: 'name', after: 'safe' },
    ],
  };
  const original = structuredClone(event);
  expect(redact()(event)).toEqual({
    ...event,
    actor: { id: 'user', token: '[redacted]' },
    metadata: { nested: [{ api_key: '[redacted]', safe: 1 }] },
    changes: [
      { field: 'password', before: '[redacted]', after: '[redacted]' },
      { field: 'name', after: 'safe' },
    ],
  });
  expect(event).toEqual(original);
});

it('supports custom patterns including global regexes and never redacts identity', () => {
  const result = redact({ keys: /id|email/g, changeFields: /phone/g, replacement: 'hidden' })({
    id: 'id',
    action: 'action',
    actor: { id: 'u', email: 'fiction@example.test' },
    changes: [{ field: 'phone', after: '123' }],
  });
  expect(result).toMatchObject({
    id: 'id',
    action: 'action',
    // Identifier fields are structural and never redacted, as in the .NET SDK; the email is.
    actor: { id: 'u', email: 'hidden' },
    changes: [{ field: 'phone', after: 'hidden' }],
  });
  expect(result.changes?.[0]).not.toHaveProperty('before');
});

it('redacts an object reached twice as two copies, so an identity is never redacted through an alias', () => {
  const party = { type: 'user', id: 'user_1', name: 'Fictional User' };
  const event = { id: 'e', action: 'a', actor: party, metadata: { who: party } } as EventInput;
  const result = redact({ keys: /^(who|id|type)$/ })(event) as unknown as Record<string, Record<string, unknown>>;
  expect(result.actor).toEqual({ type: 'user', id: 'user_1', name: 'Fictional User' });
  expect(result.metadata).toEqual({ who: '[redacted]' });
  const nested = redact({ keys: /^name$/ })(event) as unknown as { actor: unknown; metadata: { who: unknown } };
  expect(nested.actor).toEqual({ type: 'user', id: 'user_1', name: '[redacted]' });
  expect(nested.metadata.who).toEqual({ type: 'user', id: 'user_1', name: '[redacted]' });
  expect(nested.actor).not.toBe(nested.metadata.who);
  expect(party.name).toBe('Fictional User');
});

it('throws for an event with a cycle, as sending it would, instead of redacting forever', () => {
  const metadata: Record<string, unknown> = { plan: 'pro' };
  metadata.self = metadata;
  expect(() => redact()({ id: 'e', action: 'a', metadata } as EventInput)).toThrow('Logbird redaction failed');
});

it('returns the event as JSON sends it', () => {
  const at = new Date('2026-11-24T00:00:00.000Z');
  const result = redact()({ id: 'e', action: 'a', occurredAt: at, metadata: { skip: undefined } } as unknown as EventInput);
  expect(result).toStrictEqual({ id: 'e', action: 'a', occurredAt: '2026-11-24T00:00:00.000Z', metadata: {} });
});

it('replaces a matched value without reading it, so a value JSON cannot hold never stops the event', () => {
  const event = { id: 'e', action: 'probe', metadata: { token: 1n, nested: { apiKey: Symbol('x') } } } as unknown as EventInput;
  const result = redact()(event);
  // A value JSON leaves out (a symbol) is left out, matched or not, as the JSON the .NET SDK redacts would not hold it.
  expect(JSON.stringify(result)).toBe('{"id":"e","action":"probe","metadata":{"token":"[redacted]","nested":{}}}');
});

it('keeps key order and writes exactly what JSON.stringify would for what it keeps', () => {
  const event = {
    action: 'a',
    id: 'e',
    metadata: { b: 1, a: undefined, c: () => 1, d: [undefined, () => 1, 2], when: new Date('2026-11-24T00:00:00.000Z'), z: 'last' },
  } as unknown as EventInput;
  const result = redact({ keys: /^never$/ })(event);
  expect(JSON.stringify(result)).toBe(JSON.stringify(event));
  expect(Object.keys((result as unknown as { metadata: object }).metadata)).toEqual(['b', 'd', 'when', 'z']);
});

it('decides changes and parties on what toJSON returns, as sending does', () => {
  const event = {
    id: 'e',
    action: 'a',
    actor: { toJSON: () => ({ type: 'user', id: 'user_1', name: 'Fictional User' }) },
    changes: [{ toJSON: () => ({ field: 'token', before: 'visible', after: 'also visible' }) }],
  } as unknown as EventInput;
  expect(JSON.stringify(redact({ keys: /actor|token/ })(event))).toBe(
    '{"id":"e","action":"a","actor":{"type":"user","id":"user_1","name":"[redacted]"},"changes":[{"field":"token","before":"[redacted]","after":"[redacted]"}]}',
  );
});

it('reads every value exactly as sending it reads it', () => {
  const make = () => {
    let x = 0;
    return {
      id: 'e',
      action: 'a',
      metadata: {
        a: {
          get v() {
            x += 1;
            return x;
          },
        },
        get b() {
          return x;
        },
      },
    } as unknown as EventInput;
  };
  expect(JSON.stringify(redact({ keys: /^never$/ })(make()))).toBe(JSON.stringify(make()));

  // A change whose field is a getter: it runs once, and the change is still redacted.
  let reads = 0;
  const change = {
    get field() {
      reads += 1;
      return 'password';
    },
    after: 'secret',
  };
  const result = redact()({ id: 'e', action: 'a', changes: [change] } as unknown as EventInput);
  expect(reads).toBe(1);
  expect(JSON.stringify(result)).toBe('{"id":"e","action":"a","changes":[{"field":"password","after":"[redacted]"}]}');
});

it('keeps a literal __proto__ key and unwraps boxed primitives, as JSON does', () => {
  const metadata = JSON.parse('{"__proto__":5,"n":0}') as Record<string, unknown>;
  metadata.n = new Object(7);
  const result = redact({ keys: /^never$/ })({ id: 'e', action: 'a', metadata } as unknown as EventInput);
  expect(JSON.stringify(result)).toBe('{"id":"e","action":"a","metadata":{"__proto__":5,"n":7}}');
  expect(Object.hasOwn((result as unknown as { metadata: object }).metadata, '__proto__')).toBe(true);
  const hidden = redact()({ id: 'e', action: 'a', metadata: { token: new Object(7) } } as unknown as EventInput);
  expect(JSON.stringify(hidden)).toBe('{"id":"e","action":"a","metadata":{"token":"[redacted]"}}');
});

it('tells a boxed primitive as JSON does, by its internal slot, so nothing escapes redaction', async () => {
  const { runInNewContext } = await import('node:vm');
  // An object with Number.prototype is an ordinary object to JSON: its own keys are redacted.
  const numberLike = Object.assign(Object.create(Number.prototype), { secret: 'visible' });
  expect(JSON.stringify(redact()({ id: 'e', action: 'a', metadata: numberLike } as unknown as EventInput))).toBe(
    '{"id":"e","action":"a","metadata":{"secret":"[redacted]"}}',
  );
  // A boxed number from another realm is a scalar to JSON: a matched party holding one is replaced.
  const foreign = runInNewContext('new Number(7)') as object;
  expect(JSON.stringify(redact({ keys: /actor/ })({ id: 'e', action: 'a', actor: foreign } as unknown as EventInput))).toBe(
    '{"id":"e","action":"a","actor":"[redacted]"}',
  );
});

// TypeScript only, kept out of the shared fixture: these shapes cannot be written as JSON, so the .NET SDK never sees
// them. A change whose field is not a plain own string fails closed (the master's ruling on #345).
describe('a change whose field JSON cannot tell fails closed', () => {
  const values = (change: object) => {
    const result = redact({ keys: /^never$/, changeFields: /^password$/ })({ id: 'e', action: 'a', changes: [change] } as unknown as EventInput);
    const entry = (result as unknown as { changes: Array<Record<string, unknown>> }).changes[0]!;
    return [entry.before, entry.after];
  };
  const redacted = ['[redacted]', '[redacted]'];

  it('redacts a getter field, without reading it', () => {
    let reads = 0;
    const change = {
      get field() {
        reads += 1;
        return 'public';
      },
      before: 'b',
      after: 'a',
    };
    expect(values(change)).toEqual(redacted);
    expect(reads).toBe(1);
  });

  it('redacts an inherited field', () => {
    expect(values(Object.assign(Object.create({ field: 'public' }), { before: 'b', after: 'a' }))).toEqual(redacted);
  });

  it('redacts a non-enumerable field', () => {
    const change = { before: 'b', after: 'a' };
    Object.defineProperty(change, 'field', { value: 'public', enumerable: false });
    expect(values(change)).toEqual(redacted);
  });

  it('redacts a field whose value has a toJSON, an object or a function', () => {
    expect(values({ field: { toJSON: () => 'public' }, before: 'b', after: 'a' })).toEqual(redacted);
    const callable = Object.assign(() => 'unused', { toJSON: () => 'password' });
    expect(values({ field: callable, before: 1, after: 2 })).toEqual(redacted);
  });

  it('redacts a boxed string even when it derives its JSON field name at serialization', () => {
    const field = Object.assign(new Object('public'), { [Symbol.toPrimitive]: () => 'password' });
    expect(values({ field, before: 'b', after: 'a' })).toEqual(redacted);
    expect(values({ field: new Object(7), before: 'b', after: 'a' })).toEqual(['b', 'a']);
  });

  it.skipIf(!rawJSON)('matches native raw JSON strings using the serialized field name', () => {
    expect(values({ field: rawJSON?.('"pass\\u0077ord"'), before: 'b', after: 'a' })).toEqual(redacted);
    expect(values({ field: rawJSON?.('"public"'), before: 'b', after: 'a' })).toEqual(['b', 'a']);
    expect(values({ field: rawJSON?.('7'), before: 'b', after: 'a' })).toEqual(['b', 'a']);
  });

  it('redacts change values when primitive bigints serialize through a host toJSON', () => {
    const previous = Object.getOwnPropertyDescriptor(BigInt.prototype, 'toJSON');
    Object.defineProperty(BigInt.prototype, 'toJSON', {
      configurable: true,
      value(this: bigint) {
        return String(this);
      },
    });
    try {
      const changes = [42n, 0n].map((field) => ({ field, before: 'b', after: 'a' }));
      const event = { action: 'a', changes } as unknown as EventInput;
      expect(redact({ changeFields: /^(42|0)$/ })(event).changes).toEqual([
        { field: '42', before: '[redacted]', after: '[redacted]' },
        { field: '0', before: '[redacted]', after: '[redacted]' },
      ]);
    } finally {
      if (previous) Object.defineProperty(BigInt.prototype, 'toJSON', previous);
      else Reflect.deleteProperty(BigInt.prototype, 'toJSON');
    }
  });

  it('keeps the shared rule for a plain own field', () => {
    expect(values({ field: 'public', before: 'b', after: 'a' })).toEqual(['b', 'a']);
    expect(values({ field: 'password', before: 'b', after: 'a' })).toEqual(redacted);
    expect(values({ field: 7, before: 'b', after: 'a' })).toEqual(['b', 'a']);
    expect(values({ before: 'b', after: 'a' })).toEqual(['b', 'a']);
  });
});

it.skipIf(!rawJSON)('redacts native raw JSON primitives like other scalar party and target values', () => {
  const event = { action: 'a', actor: rawJSON?.('"fictional"'), targets: [rawJSON?.('"fictional"')] } as unknown as EventInput;
  expect(redact({ keys: /^actor$|^0$/ })(event)).toEqual({ action: 'a', actor: '[redacted]', targets: ['[redacted]'] });
});

it('lists the same identifier fields as the .NET SDK', () => {
  expect(IDENTIFIER_FIELDS).toEqual([
    'actor.type',
    'actor.id',
    'impersonator.id',
    'executor.type',
    'executor.id',
    'executor.jobId',
    'executor.attempt',
    'tenant.id',
    'targets[].type',
    'targets[].id',
    'changes[].record.type',
    'changes[].record.id',
    'changes[].record.version',
    'changes[].commit.state',
    'changes[].commit.id',
  ]);
  expect(Object.isFrozen(IDENTIFIER_FIELDS)).toBe(true);
});

type ParityCase = {
  name: string;
  keys: string | null;
  changeFields: string | null;
  replacement: string | null;
  addKeys?: string[];
  paths?: string[];
  keepPaths?: string[];
  ignoreCase?: boolean;
  valueParity?: boolean;
  syntheticKeyParts?: [prefix: string, repeats: number, fill: string][];
  values?:
    | false
    | {
        builtins?: ValueRedactionOptions['builtins'];
        patterns?: { pattern: string; replacement?: string }[];
      };
  input: EventInput;
  expected: unknown;
};

// The same cases run in the .NET SDK (RedactionParityTests): both must produce exactly the expected event.
const fixture = JSON.parse(
  readFileSync(new URL('../../../sdks/dotnet/tests/Logbird.Tests/Fixtures/redaction-parity.json', import.meta.url), 'utf8'),
) as {
  cases: ParityCase[];
  ordinaryAuditValues: NonNullable<EventInput['metadata']>;
  invalidIdentifiers: { name: string; path: string; input: EventInput }[];
};

it('preserves the 402 ordinary audit strings with default scanning or exact PII exemptions', () => {
  const input = { id: 'fixture', action: 'booking.updated', metadata: fixture.ordinaryAuditValues };
  const baseline = JSON.stringify(redact({ values: false })(input));
  expect(JSON.stringify(redact()(input))).toBe(baseline);
  const pii = { email: true, phone: true, iban: true, ipv4: true };
  const keepPaths = ['metadata.phoneId.*', 'metadata.version.*'];
  expect(JSON.stringify(redact({ keepPaths, values: { builtins: pii } })(input))).toBe(baseline);
});

it.each(fixture.invalidIdentifiers)('shared invalid identifier: $name', ({ path, input }) => {
  const original = structuredClone(input);
  expect(() => redact({ paths: [path] })(input)).toThrow('An identifier must serialize to a scalar');
  expect(input).toStrictEqual(original);
});

const connection = { endpoint: 'https://capture.example.invalid', apiKey: 'fictional' };

function capture() {
  const events: EventInput[] = [];
  const send = vi.fn((_url: string, request: RequestInit) => {
    const batch = (JSON.parse(request.body as string) as { events: EventInput[] }).events;
    events.push(...batch);
    return Promise.resolve(Response.json({ accepted: batch.length, ids: batch.map((event) => event.id), rejected: [] }, { status: 202 }));
  });
  vi.stubGlobal('fetch', send);
  return { events, send };
}

afterEach(() => vi.unstubAllGlobals());

it.each(fixture.cases)('parity: $name', async (parityCase) => {
  const { keys, changeFields, replacement, expected, addKeys, paths, keepPaths, ignoreCase, values, valueParity, syntheticKeyParts } = parityCase;
  const input = structuredClone(parityCase.input);
  if (syntheticKeyParts) {
    input.metadata = { note: syntheticKeyParts.map(([prefix, repeats, fill]) => `(${prefix}${fill.repeat(repeats)})`).join(' ') };
  }
  const flags = ignoreCase ? 'i' : '';
  const options = {
    addKeys,
    paths,
    keepPaths,
    ...(keys === null ? {} : { keys: new RegExp(keys, flags) }),
    ...(changeFields === null ? {} : { changeFields: new RegExp(changeFields, flags) }),
    ...(replacement === null ? {} : { replacement }),
    values: values && { ...values, patterns: values.patterns?.map((item) => ({ ...item, pattern: new RegExp(item.pattern) })) },
  };
  const original = structuredClone(input);
  const redacted = redact(options)(input);
  expect(redacted).toStrictEqual(expected);
  if (valueParity) expect(JSON.stringify(redacted)).toBe(JSON.stringify(expected));
  const { events } = capture();
  // Use the exact fixture as the hook result so defaults, empty metadata/context and a generated timestamp
  // cannot affect the comparison.
  const client = new Logbird({ ...connection, redaction: options, beforeSend: () => input });
  client.track(input);
  await client.shutdown();
  expect(events).toStrictEqual([expected]);
  if (valueParity) expect(JSON.stringify(events[0])).toBe(JSON.stringify(expected));
  expect(input).toStrictEqual(original);
});

it('scans string values emitted by toJSON, boxed strings and raw JSON', () => {
  const text = 'Authorization: Bearer fictional-token';
  const metadata = {
    fromHook: { toJSON: () => text },
    boxed: new Object(text),
    ...(rawJSON && { raw: rawJSON(JSON.stringify(text)) }),
  };
  expect(redact()({ action: 'a', metadata } as unknown as EventInput).metadata).toEqual(
    Object.fromEntries(Object.keys(metadata).map((key) => [key, 'Authorization: Bearer [redacted]'])),
  );
});

it('bounds the scan and handles long near matches without retrying each suffix', () => {
  const value = 'Authorization: Bearer fictional-token';
  const atLimit = value.padEnd(65_536, 'x');
  const overLimit = `${value} `.padEnd(65_537, 'x');
  const adversarial = {
    scheme: 'a'.repeat(65_536),
    digits: '1 '.repeat(32_768),
    cardWindows: '4 '.repeat(32_768),
    authWhitespace: 'Authorization:'.padEnd(65_536, ' '),
    jwt: `eyJ${'a'.repeat(32_000)}.${'b'.repeat(32_000)}.`,
    pem: '-----BEGIN RSA PRIVATE KEY-----\n'.repeat(2000),
  };
  const scan = redact({ values: { builtins: { email: true, phone: true, iban: true, ipv4: true } } });
  const result = scan({
    action: 'a',
    metadata: { atLimit, overLimit, password: overLimit },
  });
  expect(result.metadata).toEqual({ atLimit: 'Authorization: Bearer [redacted]', overLimit, password: '[redacted]' });
  for (const value of Object.values(adversarial)) {
    expect(scan({ action: 'a', metadata: { value } }).metadata?.value).toBe(value);
  }
});

it('runs the hook before default redaction and checks the final serialized size', async () => {
  const { events } = capture();
  const onError = vi.fn();
  const onDrop = vi.fn();
  const token = 'x'.repeat(225 * 1024);
  const beforeSend = vi.fn((event: EventInput) =>
    event.action === 'keep' ? { ...event, actor: { id: 'staff', token }, metadata: { ...event.metadata, authorization: token } } : event,
  );
  const client = new Logbird({ ...connection, beforeSend, onError, onDrop, defaults: { metadata: { password: token } } });
  client.track({ action: 'keep', metadata: { token } });
  client.track({ action: 'oversize', metadata: { safe: 'x'.repeat(300 * 1024) } });
  await client.shutdown();
  expect(beforeSend.mock.calls[0]?.[0].metadata?.token).toBe(token);
  expect(events).toMatchObject([
    {
      action: 'keep',
      actor: { id: 'staff', token: '[redacted]' },
      metadata: { password: '[redacted]', token: '[redacted]', authorization: '[redacted]' },
    },
  ]);
  expect(onError).toHaveBeenCalledOnce();
  expect(onError.mock.calls[0]?.[0].message).toMatch(/256/);
  expect(client.dropped).toBe(1);
  expect(onDrop).toHaveBeenCalledWith({ action: 'oversize', id: expect.any(String) }, { reason: 'too_large', mayBeStored: false });
});

it('counts events made oversized by redaction, even without an onError callback', async () => {
  const { send } = capture();
  const client = new Logbird({ ...connection, redaction: { replacement: 'x'.repeat(256 * 1024) } });
  client.track({ id: 'expanded', action: 'a', metadata: { token: 'one' } });
  await client.shutdown();
  expect(send).not.toHaveBeenCalled();
  expect(client.dropped).toBe(1);
});

it('allows opting out and composing the helper with client options', async () => {
  const { events } = capture();
  const disabled = new Logbird({ ...connection, redaction: false });
  const composed = new Logbird({
    ...connection,
    beforeSend: redact({ keys: /^notes$/, replacement: 'hidden by hook', paths: ['metadata.phone'] }),
    redaction: { addKeys: ['email'] },
  });
  const event = { action: 'a', metadata: { password: 'fictional secret', notes: 'fictional notes', phone: '123', email: 'guest@example.invalid' } };
  disabled.track(event);
  composed.track(event);
  await disabled.shutdown();
  await composed.shutdown();
  expect(events[0]?.metadata).toEqual(event.metadata);
  expect(events[1]?.metadata).toEqual({ password: '[redacted]', notes: 'hidden by hook', phone: 'hidden by hook', email: '[redacted]' });
});

it('requires an exemption on the party itself to prevent a whole-party key match', () => {
  const event = { action: 'a', actor: { id: 'staff', email: 'staff@example.invalid', token: 'fictional' } };
  const keys = /actor|token/;
  expect(redact({ keys, keepPaths: ['actor.email'] })(event).actor).toEqual({
    id: 'staff',
    email: '[redacted]',
    token: '[redacted]',
  });
  expect(redact({ keys, keepPaths: ['actor'] })(event).actor).toEqual({
    id: 'staff',
    email: 'staff@example.invalid',
    token: '[redacted]',
  });
});

it.each(['', '.private', 'private.', 'private..value', 'private.**', 'private.pre*', 'private.\\q', 'private.\\'])(
  'rejects invalid path entry %j at construction',
  (path) => {
    for (const option of ['paths', 'keepPaths'] as const) {
      const redaction = { [option]: ['metadata.valid', path] };
      const message = 'Invalid Logbird redaction options';
      expect(() => new Logbird({ ...connection, redaction })).toThrow(message);
      expect(() => redact(redaction)).toThrow(message);
    }
  },
);

it('reports identifier matches once at startup, then ignores them', async () => {
  const { events } = capture();
  const onError = vi.fn(() => {
    throw new Error('diagnostic failed');
  });
  const client = new Logbird({
    ...connection,
    onError,
    redaction: {
      keys: /^(id|type)$/,
      addKeys: ['jobid'],
      paths: ['id', 'action', '*.id', 'targets.0.type', 'targets.*.id'],
    },
  });
  await Promise.resolve();
  expect(onError).toHaveBeenCalledOnce();
  expect(onError.mock.calls[0]).toEqual([expect.objectContaining({ code: 'redaction_identifier_rule', count: expect.any(Number) })]);
  const event = {
    action: 'a',
    id: 'keep',
    actor: { id: 'staff', type: 'user' },
    executor: { jobId: 42 },
    targets: [{ id: 'record', type: 'record' }],
    metadata: { id: 'private', jobId: 'private', type: 'private' },
  };
  client.track(event);
  await client.shutdown();
  expect(events).toMatchObject([{ ...event, metadata: { id: '[redacted]', jobId: '[redacted]', type: '[redacted]' } }]);
  expect(onError).toHaveBeenCalledOnce();
});

it('refuses unredactable events, counts them, and keeps recording without leaking through diagnostics', async () => {
  const { events } = capture();
  const onDrop = vi.fn();
  const onError = vi.fn();
  const client = new Logbird({ ...connection, onDrop, onError, redaction: { paths: ['metadata.guest.email'] } });
  const cycle: { self?: object } = {};
  cycle.self = cycle;
  client.track({ id: 'cycle', action: 'a', metadata: { cycle, token: 'fictional secret' } });
  client.track({
    id: 'throwing',
    action: 'a',
    metadata: {
      guest: {
        toJSON: () => {
          throw new Error('fictional secret');
        },
      },
    },
  });
  client.track({ id: 'bad-json', action: 'a', toJSON: () => 'fictional secret' });
  client.track({ id: 'safe', action: 'a', metadata: { guest: { toJSON: () => ({ email: 'guest@example.invalid' }) } } });
  await client.shutdown();
  expect(events).toMatchObject([{ id: 'safe', metadata: { guest: { email: '[redacted]' } } }]);
  expect(client.dropped).toBe(3);
  expect(client.droppedByReason).toEqual({ invalid: 1, redaction_failed: 2 });
  expect(onDrop.mock.calls).toEqual(
    ['cycle', 'throwing', 'bad-json'].map((id) => [
      { id, action: 'a' },
      { reason: id === 'cycle' ? 'invalid' : 'redaction_failed', mayBeStored: false },
    ]),
  );
  expect(onError).toHaveBeenCalledTimes(3);
  expect(onError.mock.calls.map(([error]) => error.code)).toEqual(['event_invalid', 'redaction_failed', 'redaction_failed']);
});

it('refuses malformed identifier subtrees and reports only safe scalar identity', async () => {
  const { send } = capture();
  const onDrop = vi.fn();
  const onError = vi.fn();
  const client = new Logbird({ ...connection, onDrop, onError, redaction: { paths: ['actor.id.secret'] } });
  const event = { id: { secret: 'invalid envelope' }, action: 'a', actor: { id: { secret: 'invalid party' } } } as unknown as EventInput;
  expect(() => redact()(event)).toThrow('An identifier must serialize to a scalar');
  client.track(event);
  await client.shutdown();
  expect(send).not.toHaveBeenCalled();
  expect(client.dropped).toBe(1);
  expect(onDrop.mock.calls).toEqual([
    [
      { action: 'a', id: expect.stringMatching(/^[\da-f-]{36}$/) },
      { reason: 'redaction_failed', mayBeStored: false },
    ],
  ]);
  expect(onError.mock.calls[0]?.[0].code).toBe('redaction_failed');
});

it('accounts for throwing metadata getters and redaction hooks without exposing exceptions or data', async () => {
  const { send } = capture();
  const onDrop = vi.fn();
  const onError = vi.fn();
  const client = new Logbird({ ...connection, onDrop, onError });
  client.track({
    id: 'getter',
    action: 'a',
    metadata: {
      get unsafe() {
        throw new Error('fictional secret');
      },
    },
  });
  await client.shutdown();
  const helper = new Logbird({ ...connection, redaction: false, beforeSend: redact(), onDrop, onError });
  helper.track({ id: 'helper', action: 'a', metadata: { nonscalar: 1n } });
  await helper.shutdown();
  expect(send).not.toHaveBeenCalled();
  expect(client.dropped).toBe(1);
  expect(helper.dropped).toBe(1);
  expect(onDrop.mock.calls).toEqual([
    [
      { action: 'a', id: 'getter' },
      { reason: 'invalid', mayBeStored: false },
    ],
    [
      { action: 'a', id: 'helper' },
      { reason: 'before_send_failed', mayBeStored: false },
    ],
  ]);
  expect(onError).toHaveBeenCalledTimes(2);
  expect(onError.mock.calls.map(([error]) => error.code)).toEqual(['event_invalid', 'before_send_failed']);
});

it('applies client redaction to the default host and BullMQ job audit entry points', async () => {
  const { events } = capture();
  const client = new Logbird({ ...connection, redaction: { addKeys: ['email'], keepPaths: ['actor.email'] } });
  const audit = await createAudit({ client, actor: () => ({ id: 'staff', email: 'staff@example.invalid' }) }, {}, new Request(connection.endpoint));
  audit('request', { metadata: { email: 'guest@example.invalid' } });
  const job = jobAudit({ client, job: { id: 42, name: 'process', queueName: 'audit' }, carrier: await audit.carrier() });
  job('job', { metadata: { email: 'guest@example.invalid', token: 'fictional secret' } });
  await Promise.all([audit.pending(), job.pending()]);
  await client.shutdown();
  expect(events).toMatchObject([
    { action: 'request', actor: { id: 'staff', email: 'staff@example.invalid' }, metadata: { email: '[redacted]' } },
    {
      action: 'job',
      actor: { id: 'staff', email: 'staff@example.invalid' },
      executor: { jobId: '42' },
      metadata: { email: '[redacted]', token: '[redacted]' },
    },
  ]);
});

it('enforces the value replacement budget while the result is built, refusing the capture as too large (#436)', async () => {
  const { send } = capture();
  const onDrop = vi.fn();
  const onError = vi.fn();
  const client = new Logbird({
    ...connection,
    onDrop,
    onError,
    redaction: { values: { builtins: false, patterns: [{ pattern: /x/, replacement: 'R'.repeat(1024) }] } },
  });
  // A 1,000-character source whose 1,000 replacements would build about 1 MiB: the pass stops near the 256 Ki budget.
  const replace = String.prototype.replace as (this: string, pattern: unknown, replacement: unknown) => string;
  let built = 0;
  const spy = vi.spyOn(String.prototype, 'replace').mockImplementation(function (this: string, pattern: unknown, next: unknown) {
    if (typeof next !== 'function') return Reflect.apply(replace, this, [pattern, next]) as string;
    return Reflect.apply(replace, this, [
      pattern,
      (...args: unknown[]) => {
        built++;
        return (next as (...rest: unknown[]) => string)(...args);
      },
    ]) as string;
  });
  try {
    client.track({ id: 'grown', action: 'a', metadata: { note: 'x'.repeat(1000) } });
  } finally {
    spy.mockRestore();
  }
  expect(built).toBeGreaterThan(0);
  expect(built).toBeLessThanOrEqual(257);
  await client.shutdown();
  expect(send).not.toHaveBeenCalled();
  expect(client.dropped).toBe(1);
  expect(onDrop).toHaveBeenCalledWith(expect.objectContaining({ id: 'grown' }), expect.objectContaining({ reason: 'too_large' }));
  expect(onError).toHaveBeenCalledOnce();
});
