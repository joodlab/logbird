import { LogbirdError, safeDiagnostic } from './errors';
import { checkEventBounds, stringifyEvent } from './event-bounds';
import type { EventInput } from './index';

export const DEFAULT_SECRET_KEYS = /passw(or)?d|secret|token|otp|api[-_]?key|authorization|cookie|credential|private[-_]?key/i;
/**
 * The identifier and classification fields of the parties and of each change's record and commit: never redacted,
 * whatever the pattern. A redacted id would merge every identity into one, and an executor's attempt must stay a number.
 * To pseudonymise an id, transform it before recording. The .NET SDK's `Redactor.IdentifierFields` lists the same fields.
 */
export const IDENTIFIER_FIELDS: readonly string[] = Object.freeze([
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

type Level =
  | 'nested'
  | 'top'
  | 'actor'
  | 'impersonator'
  | 'executor'
  | 'tenant'
  | 'targets'
  | 'target'
  | 'changes'
  | 'change'
  | 'record'
  | 'commit'
  | 'context';

const IDENTITY: Record<Level, readonly string[]> = {
  nested: [],
  top: ['id', 'action'],
  actor: ['id', 'type'],
  impersonator: ['id'],
  executor: ['id', 'type', 'jobId', 'attempt'],
  tenant: ['id'],
  targets: [],
  target: ['id', 'type'],
  changes: [],
  change: [],
  record: ['type', 'id', 'version'],
  commit: ['state', 'id'],
  context: ['operationId', 'parentEventId', 'requestId', 'traceId'],
};

const PROTECTED_OBJECTS: Partial<Record<Level, Record<string, Level>>> = {
  top: {
    actor: 'actor',
    impersonator: 'impersonator',
    executor: 'executor',
    tenant: 'tenant',
    targets: 'targets',
    context: 'context',
  },
  change: { record: 'record', commit: 'commit' },
};

/** Names of the built-in detectors for secret and personal data in string values. */
export type ValueDetector =
  | 'jwt'
  | 'authorization'
  | 'privateKey'
  | 'urlCredentials'
  | 'apiKey'
  | 'paymentCard'
  | 'email'
  | 'phone'
  | 'iban'
  | 'ipv4';

/** Value scanning rules. Secret detectors default to on, and personal-data detectors default to off. */
export interface ValueRedactionOptions {
  /** Toggle individual detectors, or pass false to run only your custom patterns. */
  builtins?: false | Readonly<Partial<Record<ValueDetector, boolean>>>;
  /** Trusted patterns, applied to every non-empty match after the built-ins. Shorthand classes are ASCII and replacements are literal. */
  patterns?: readonly { pattern: RegExp; replacement?: string }[];
}

export interface RedactionOptions {
  /** Matches keys at any depth. Defaults to DEFAULT_SECRET_KEYS. */
  keys?: RegExp;
  /** Extra literal substrings, matched with ASCII case folding. */
  addKeys?: string[];
  /** Matches full change field names. Defaults to keys and addKeys applied to the whole name and its dot-separated segments. */
  changeFields?: RegExp;
  /** Exact event paths to redact. A whole segment of '*' matches one key or index. */
  paths?: string[];
  /** Exact event paths exempt from their own key match and value scanning. */
  keepPaths?: string[];
  /** Defaults to '[redacted]'. */
  replacement?: string;
  /** Scan string values for secrets by default. Pass false to disable value scanning. */
  values?: false | ValueRedactionOptions;
}

// Keep the detector grammar and ordering in sync with the .NET SDK. ASCII classes make the
// boundaries consistent across engines. Unbounded runs have disjoint separators or a start boundary.
const MAX_VALUE_LENGTH = 65_536;
const PEM_MARKER = /-----(BEGIN|END) ((?:[A-Z0-9]+ ){0,4}PRIVATE KEY)-----/g;
// oxlint-disable-next-line no-control-regex -- ASCII controls and spaces delimit URL userinfo.
const URL_CREDENTIALS = /(?<![A-Za-z0-9+.-])([A-Za-z][A-Za-z0-9+.-]*:\/\/[^\x00-\x20:/?#<>"']*:)[^\x00-\x20/?#<>"']+@/g;
const AUTHORIZATION = /(?<![A-Za-z0-9_-])((?:proxy-)?authorization["']?[ \t]*[:=][ \t]*(?:["'][ \t]*)?)?(bearer|basic)[ \t]+/gi;
const TOKEN68 = /([A-Za-z0-9._~+/-]+)=*/y;
const TOKEN_MARKER = /[0-9._~+/-]/;
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const JWT = /(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/g;
const API_KEY =
  /(?<![A-Za-z0-9_-])(?:(?:lb|tm)_(?:read|ingest)_(?:[A-Za-z0-9]{48}|[A-Za-z0-9]{32})|gh[opusr]_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|npm_[A-Za-z0-9]{36}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}|sk-[A-Za-z0-9_-]{20,}|(?:xox[abprs]|xapp)-[A-Za-z0-9-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[A-Za-z0-9_-]{35})(?![A-Za-z0-9_])/g;
const DIGIT_RUN = /[0-9]+/g;
const API_KEY_MARKER = /[_-]|AKIA|ASIA|AIza/;
const WORD_CHAR = /[A-Za-z0-9_]/;
const CARD_PREFIX = /[\p{L}\p{N}+_/#-]$/u;
const CARD_SUFFIX = /^[\p{L}\p{N}_]/u;
const NON_DIGIT = /[^0-9]/g;
const EMAIL =
  /(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,64}@(?:[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?\.){1,8}([A-Za-z]{2,63})(?![A-Za-z0-9_-]|\.[A-Za-z0-9])/g;
const PHONE = /(?<![A-Za-z0-9_+])\+[1-9](?:[ -]?[0-9]){7,}(?![0-9])/g;
const IBAN = /(?<![A-Za-z0-9_])[A-Za-z]{2}[0-9]{2}(?:[A-Za-z0-9]{11,30}|(?: [A-Za-z0-9]{4}){2,7} [A-Za-z0-9]{1,4})(?![A-Za-z0-9_])/g;
// SWIFT IBAN Registry, release 103 (September 2026), registered national lengths.
const IBAN_LENGTHS = new Map(
  (
    'AD24 AE23 AL28 AT20 AZ28 BA20 BE16 BG22 BH22 BI27 BR29 BY28 CH21 CR22 CY28 CZ24 ' +
    'DE22 DJ27 DK18 DO28 EE20 EG29 ES24 FI18 FK18 FO18 FR27 GB22 GE22 GI23 GL18 GR27 ' +
    'GT28 HN28 HR21 HU28 IE22 IL23 IQ23 IS26 IT27 JO30 KW30 KZ20 LB28 LC32 LI21 LT20 ' +
    'LU20 LV21 LY25 MC27 MD24 ME22 MK19 MN20 MR27 MT31 MU30 NI28 NL18 NO15 OM23 PK24 ' +
    'PL28 PS29 PT25 QA29 RO24 RS22 RU33 SA24 SC31 SD18 SE24 SI19 SK24 SM27 SO23 ST25 ' +
    'SV28 TL23 TN24 TR26 UA29 VA22 VG24 XK20 YE30'
  )
    .split(' ')
    .map((country) => [country.slice(0, 2), Number(country.slice(2))]),
);
const OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])';
const IPV4 = new RegExp(String.raw`(?<![A-Za-z0-9_.])(?:${OCTET}\.){3}(${OCTET})(?![A-Za-z0-9_]|\.[0-9])`, 'g');

function redactPrivateKeys(value: string, replacement: string, grow: Grow): string {
  if (!value.includes('-----BEGIN ')) return value;
  let start = 0;
  let label: string | undefined;
  let end = 0;
  let result = '';
  for (const marker of value.matchAll(PEM_MARKER)) {
    if (marker[1] === 'BEGIN') {
      start = marker.index;
      label = marker[2];
    } else if (marker[2] === label) {
      grow(replacement.length, marker.index + marker[0].length - start);
      result += value.slice(end, start) + replacement;
      end = marker.index + marker[0].length;
      label = undefined;
    }
  }
  return end === 0 ? value : result + value.slice(end);
}

function isBasicCredential(token: string): boolean {
  return token.length % 4 === 0 && BASE64.test(token) && atob(token).includes(':');
}

function redactAuthorization(value: string, replacement: string, grow: Grow): string {
  let copied = 0;
  const parts: string[] = [];
  // Find schemes without consuming a rejected candidate, which may itself begin a header.
  for (const match of value.matchAll(AUTHORIZATION)) {
    if (match.index < copied) continue;
    const start = match.index + match[0].length;
    TOKEN68.lastIndex = start;
    const token = TOKEN68.exec(value);
    if (!token) continue;
    const [credential, unpadded = ''] = token;
    const authorized =
      match[1] || (match[2]?.toLowerCase() === 'basic' ? isBasicCredential(credential) : unpadded.length >= 20 && TOKEN_MARKER.test(unpadded));
    if (!authorized) continue;
    grow(replacement.length, credential.length);
    parts.push(value.slice(copied, start), replacement);
    copied = start + credential.length;
  }
  return copied === 0 ? value : parts.join('') + value.slice(copied);
}

function cardIssuerLength(digits: string): boolean {
  const firstTwo = Number(digits.slice(0, 2));
  const firstFour = Number(digits.slice(0, 4));
  const length = digits.length;
  if (digits.startsWith('4')) return length === 16 || length === 19;
  if ((firstTwo >= 51 && firstTwo <= 55) || (firstFour >= 2221 && firstFour <= 2720)) return length === 16;
  if (firstTwo === 34 || firstTwo === 37) return length === 15;
  const firstThree = Math.floor(firstFour / 10);
  if (firstTwo === 36) return length >= 14;
  if ((firstThree >= 300 && firstThree <= 305) || firstTwo === 38 || firstTwo === 39) return length === 14 || length >= 16;
  if (firstFour === 6011 || (firstThree >= 644 && firstThree <= 649) || firstTwo === 65) return length >= 16;
  return ((firstFour >= 3528 && firstFour <= 3589) || firstTwo === 62) && length >= 16;
}

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let i = digits.length - 1; i >= 0; i--) {
    const digit = digits.charCodeAt(i) - 48;
    const doubled = (digits.length - i) % 2 === 0 ? digit * 2 : digit;
    sum += doubled > 9 ? doubled - 9 : doubled;
  }
  return sum % 10 === 0;
}

function isDigit(value: string, index: number): boolean {
  const code = value.charCodeAt(index);
  return code >= 48 && code <= 57;
}

function redactCards(value: string): string {
  let copied = 0;
  const parts: string[] = [];
  // Start only at a digit run boundary. Each attempt visits at most 19 digits, and
  // a space may end a candidate or join the next group. A hyphen only joins groups.
  for (const match of value.matchAll(DIGIT_RUN)) {
    const start = match.index;
    const first = value.charCodeAt(start);
    if (start < copied || match[0].length > 19 || first < 50 || first > 54 || CARD_PREFIX.test(value.slice(Math.max(0, start - 2), start))) continue;
    let digits = '';
    let end = start;
    let cardEnd = start;
    let lastFour = '';
    for (let index = start; digits.length < 19; index = end) {
      digits += value[index];
      end = index + 1;
      if (isDigit(value, end)) continue;
      const next = value[end];
      const anotherGroup = (next === ' ' || next === '-') && isDigit(value, end + 1);
      if (
        digits.length >= 13 &&
        !(anotherGroup && next === '-') &&
        !CARD_SUFFIX.test(value.slice(end, end + 2)) &&
        cardIssuerLength(digits) &&
        passesLuhn(digits)
      ) {
        cardEnd = end;
        lastFour = digits.slice(-4);
        if (digits.length === end - start) break;
      }
      if (!anotherGroup) break;
      end += 1;
    }
    if (cardEnd === start) continue;
    parts.push(value.slice(copied, start), `****${lastFour}`);
    copied = cardEnd;
  }
  return copied === 0 ? value : parts.join('') + value.slice(copied);
}

function redactIban(candidate: string): string {
  const length = IBAN_LENGTHS.get(candidate.slice(0, 2).toUpperCase());
  if (length === undefined) return candidate;
  const grouped = candidate[4] === ' ';
  const end = grouped ? length + Math.floor((length - 1) / 4) : length;
  if (candidate.length !== end && !(grouped && candidate[end] === ' ')) return candidate;
  const compact = candidate.slice(0, end).replaceAll(' ', '');
  if (compact.length !== length) return candidate;
  let remainder = 0;
  const upper = compact.toUpperCase();
  // IBAN checksum order starts after the country and check digits, then wraps around.
  for (let i = 0; i < upper.length; i++) {
    const code = upper.charCodeAt((i + 4) % upper.length);
    remainder = (code < 65 ? remainder * 10 + code - 48 : remainder * 100 + code - 55) % 97;
  }
  return remainder === 1 ? `****${compact.slice(-4)}${candidate.slice(end)}` : candidate;
}

/**
 * Accounts for one replacement before it is built (#436): `added` code units replace `removed` ones. Throws once the
 * value would pass its output budget, so repeated large replacements never allocate past it.
 */
type Grow = (added: number, removed: number) => void;
type Scan = (value: string, grow: Grow) => string;
/** A replacement callback for `String.replace` that charges the budget before it returns its text. */
const charged = (grow: Grow, text: (match: string, prefix: string) => string) => (match: string, prefix: string) => {
  const result = text(match, prefix);
  grow(result.length, match.length);
  return result;
};

function customValuePattern(pattern: RegExp): RegExp {
  const unicodeSets = pattern.flags.includes('v');
  const last = pattern.unicode || unicodeSets ? '\\u{10FFFF}' : '\\uFFFF';
  const ascii = {
    d: ['0-9', `\\x00-\\x2F\\x3A-${last}`],
    w: ['A-Za-z0-9_', `\\x00-\\x2F\\x3A-\\x40\\x5B-\\x5E\\x60\\x7B-${last}`],
    s: ['\\x09-\\x0D\\x20', `\\x00-\\x08\\x0E-\\x1F\\x21-${last}`],
  } as const;
  let classDepth = 0;
  const source = pattern.source.replace(/\\[\s\S]|\[|\]/g, (token) => {
    if (token === '[' && (classDepth === 0 || unicodeSets)) classDepth += 1;
    if (token === ']' && classDepth > 0) classDepth -= 1;
    const shorthand = token[1]?.toLowerCase();
    if (shorthand !== 'd' && shorthand !== 'w' && shorthand !== 's') return token;
    const negated = token[1] !== shorthand;
    const [chars, inverted] = ascii[shorthand];
    if (classDepth > 0) return negated ? inverted : chars;
    return negated ? `[^${chars}]` : `[${chars}]`;
  });
  return new RegExp(source, `${pattern.flags.replace(/[gy]/g, '')}g`);
}

function compileValueScanner(options: RedactionOptions['values'], replacement: string): ((value: string) => string) | undefined {
  if (options === false) return undefined;
  const detectors: readonly [ValueDetector, boolean, Scan][] = [
    ['privateKey', true, (value, grow) => redactPrivateKeys(value, replacement, grow)],
    [
      'urlCredentials',
      true,
      (value, grow) =>
        value.includes('://')
          ? value.replace(
              URL_CREDENTIALS,
              charged(grow, (_, prefix: string) => `${prefix}${replacement}@`),
            )
          : value,
    ],
    ['authorization', true, (value, grow) => redactAuthorization(value, replacement, grow)],
    [
      'jwt',
      true,
      (value, grow) =>
        value.includes('eyJ')
          ? value.replace(
              JWT,
              charged(grow, () => replacement),
            )
          : value,
    ],
    [
      'apiKey',
      true,
      (value, grow) =>
        API_KEY_MARKER.test(value)
          ? value.replace(
              API_KEY,
              charged(grow, () => replacement),
            )
          : value,
    ],
    ['paymentCard', true, redactCards],
    ['email', false, (value) => value.replace(EMAIL, (email, tld: string) => `${email[0]}***@***.${tld}`)],
    [
      'phone',
      false,
      (value) =>
        value.replace(PHONE, (phone, offset: number) => {
          if (WORD_CHAR.test(value[offset + phone.length] ?? '')) return phone;
          const digits = phone.replace(NON_DIGIT, '');
          return digits.length <= 15 ? `+****${digits.slice(-4)}` : phone;
        }),
    ],
    ['iban', false, (value) => value.replace(IBAN, redactIban)],
    ['ipv4', false, (value) => value.replace(IPV4, (_, last: string) => `***.***.***.${last}`)],
  ];
  const builtins = options?.builtins;
  const scans = detectors.filter(([name, enabled]) => builtins !== false && (builtins?.[name] ?? enabled)).map(([, , scan]) => scan);
  for (const { pattern, replacement: literal = replacement } of options?.patterns ?? []) {
    const global = customValuePattern(pattern);
    scans.push((value, grow) =>
      value.replace(
        global,
        charged(grow, (match) => (match.length ? literal : match)),
      ),
    );
  }
  if (scans.length === 0) return undefined;
  return (value) => {
    if (value.length > MAX_VALUE_LENGTH) return value;
    // The budget is enforced while each pass builds its output, not after (#436).
    let length = value.length;
    const grow: Grow = (added, removed) => {
      length += added - removed;
      if (length > MAX_VALUE_LENGTH * 4) throw new LogbirdError('event_too_large');
    };
    let result = value;
    for (const scan of scans) {
      result = scan(result, grow);
      // Masks of the other detectors are bounded by their matches; resynchronise and check the pass as a whole.
      length = result.length;
      if (length > MAX_VALUE_LENGTH * 4) throw new LogbirdError('event_too_large');
    }
    return result;
  };
}

const WILDCARD = Symbol('wildcard');
type Segment = string | typeof WILDCARD;
type PathNode = { children: Map<Segment, PathNode>; redact?: true; keep?: true };
const NO_PATHS: readonly PathNode[] = [];
const TARGET_INDEX = /^(0|[1-9][0-9]*)$/;
const IDENTIFIER_PATHS = [...IDENTITY.top, ...IDENTIFIER_FIELDS, ...IDENTITY.context.map((key) => `context.${key}`)].map((field) => ({
  field,
  parts: field.replace('[]', '.*').split('.'),
}));
const PATH_SEGMENT = /^(?:\*|(?:[^.*\\]|\\[.*\\])+)$/;
const PATH_PART = /(?:\\.|[^.\\])+/gs;
const PATH_ESCAPE = /\\([.*\\])/g;
const ASCII_UPPER = /[A-Z]/g;
const asciiLower = (value: string) => value.replace(ASCII_UPPER, (letter) => letter.toLowerCase());
const isRawJSON = (JSON as { isRawJSON?: (value: unknown) => value is { readonly rawJSON: string } }).isRawJSON;

function parsePath(value: string, option: 'paths' | 'keepPaths', index: number): Segment[] {
  const parts = typeof value === 'string' ? value.match(PATH_PART) : null;
  if (!parts || parts.join('.') !== value || parts.some((part) => !PATH_SEGMENT.test(part))) {
    throw new TypeError(`Invalid redaction ${option} entry at index ${index}`);
  }
  return parts.map((part) => (part === '*' ? WILDCARD : part.replace(PATH_ESCAPE, '$1')));
}

function compilePaths(options: RedactionOptions) {
  const root: PathNode = { children: new Map() };
  const matchesIdentifier = new Set<string>();
  for (const option of ['paths', 'keepPaths'] as const) {
    for (const [index, value] of (options[option] ?? []).entries()) {
      const segments = parsePath(value, option, index);
      if (option === 'paths') {
        for (const { field, parts } of IDENTIFIER_PATHS) {
          if (
            parts.length === segments.length &&
            segments.every((segment, j) => {
              const part = parts[j];
              return segment === WILDCARD || (part === '*' ? TARGET_INDEX.test(segment) : part === segment);
            })
          ) {
            matchesIdentifier.add(field);
          }
        }
      }
      let node = root;
      for (const segment of segments) {
        let child = node.children.get(segment);
        if (!child) {
          child = { children: new Map() };
          node.children.set(segment, child);
        }
        node = child;
      }
      if (option === 'paths') node.redact = true;
      else node.keep = true;
    }
  }
  return { root, matchesIdentifier };
}

function childPaths(nodes: readonly PathNode[], key: string): readonly PathNode[] {
  if (nodes.length === 0) return NO_PATHS;
  const children: PathNode[] = [];
  for (const node of nodes) {
    const exact = node.children.get(key);
    const wildcard = node.children.get(WILDCARD);
    if (exact) children.push(exact);
    if (wildcard) children.push(wildcard);
  }
  return children.length === 0 ? NO_PATHS : children;
}

/**
 * Redact a deep copy. Logbird clients apply redaction automatically; use this helper
 * when you need to redact an event yourself.
 *
 * A key matches when the pattern matches any part of it (the default redacts `tokenCount` and `secretary` too); anchor
 * your own pattern (`/^name$/`) to match whole keys. A matching key keeps its name and its value becomes the replacement,
 * at any depth. The top-level `id` and `action`, direct context correlation IDs and {@link IDENTIFIER_FIELDS} are protected. A pattern
 * that matches a party's own key (`actor`, `impersonator`, `executor`, `tenant` or `targets`), or a target's index, redacts
 * every other field of that party and keeps its identifier fields; a party object is never replaced as a whole (one that
 * is not an object is replaced like any other value). A change's
 * values are replaced when its `field` is a string the change pattern matches. Strings that survive those rules are
 * scanned for secrets. Use {@link RedactionOptions.keepPaths} for exact value exemptions and
 * {@link RedactionOptions.values} to configure detectors and patterns.
 *
 * The .NET SDK's `Redactor` follows the same rules, checked against one shared fixture: with the default pattern (and
 * names added like the .NET `AddKeys`), both redact exactly the same keys. A pattern of your own runs on each platform's
 * regular-expression engine, which can differ at the edges (in .NET, `$` also matches before a final line feed; flags
 * such as `i` fold case differently), so keep custom patterns to plain alternatives and anchors that mean the same in
 * both. It returns the event as JSON will send it: redaction runs inside `JSON.stringify` itself (as its replacer), so
 * every value is read, and every `toJSON` applied, exactly as sending the event reads them, and a matched value is
 * replaced before it is serialized (a value JSON cannot hold, such as a `BigInt` under a secret key, never stops the
 * event). An object reached twice becomes two copies. A cycle throws a `LogbirdError` with code `redaction_failed`.
 *
 * The contract: `redact()` is exact for JSON data, which is what `EventInput` types: plain objects, arrays, primitives,
 * and `toJSON` values (such as `Date`) without side effects on other parts of the event. Getters or `toJSON` with side
 * effects on other parts of the event, or anything that changes the event while it is serialized, are outside it. A
 * change whose `field` is a getter, an inherited or non-enumerable property, a boxed string, a bigint, or an object
 * with a `toJSON` has its `before` and `after` redacted, whatever the pattern. Other non-string fields are not matched.
 */
export function redact(options?: RedactionOptions): (event: EventInput) => EventInput {
  const serialize = createRedactor(options);
  return (event) => JSON.parse(serialize(event)) as EventInput;
}

export function createRedactor(options: RedactionOptions = {}, report?: (error: LogbirdError) => void): (event: EventInput) => string {
  try {
    return compileRedactor(options, report);
  } catch {
    throw new LogbirdError('redaction_options_invalid');
  }
}

function compileRedactor(options: RedactionOptions, report?: (error: LogbirdError) => void): (event: EventInput) => string {
  const keys = new RegExp(options.keys ?? DEFAULT_SECRET_KEYS);
  const fields = options.changeFields && new RegExp(options.changeFields);
  const names = options.addKeys?.map(asciiLower) ?? [];
  const replacement = options.replacement ?? '[redacted]';
  const scan = compileValueScanner(options.values, replacement);
  const { root, matchesIdentifier } = compilePaths(options);
  const rootPaths = root.children.size ? [root] : NO_PATHS;
  const matches = (pattern: RegExp, key: string) => {
    pattern.lastIndex = 0;
    return pattern.test(key);
  };
  const matchesKey = (key: string) => {
    if (matches(keys, key)) return true;
    if (names.length === 0) return false;
    const folded = asciiLower(key);
    return names.some((name) => folded.includes(name));
  };
  const matchesChangeField = (field: string) =>
    fields ? matches(fields, field) : matchesKey(field) || (field.includes('.') && field.split('.').some(matchesKey));
  if (report) {
    for (const key of ['id', 'action', 'type', 'jobId', 'attempt', ...IDENTITY.context]) {
      if (matchesKey(key)) matchesIdentifier.add(key);
    }
    if (matchesIdentifier.size) report(new LogbirdError('redaction_identifier_rule', { count: matchesIdentifier.size }));
  }
  return (event) => {
    // Redaction runs as JSON.stringify's replacer, so the event is read exactly as sending it reads it (each getter once,
    // in order; toJSON applied first; boxed primitives unwrapped; a cycle throws a TypeError). The replacer sees each
    // value after toJSON and before it is serialized: a matched value is replaced without being serialized. Each object
    // it lets through is recorded with the rules for its own children; serialization is depth-first, so an object reached
    // twice is finished in its first place before its second. The result is the event as JSON will send it, which is also
    // the tree the .NET SDK redacts.
    type Context = { level: Level; whole: boolean; changed: boolean; paths: readonly PathNode[] };
    const contexts = new WeakMap<object, Context>();
    const omitted = (value: unknown) => value === undefined || typeof value === 'function' || typeof value === 'symbol';
    // A boxed primitive as JSON.stringify tells one, by its internal slot (any realm), not by its prototype: only a real
    // Number, String, Boolean or BigInt object is serialized as its primitive.
    const brands: Array<(this: unknown) => unknown> = [
      Number.prototype.valueOf,
      String.prototype.valueOf,
      Boolean.prototype.valueOf,
      BigInt.prototype.valueOf,
    ];
    const hasBrand = (value: object, unbox: (this: unknown) => unknown) => {
      try {
        unbox.call(value);
        return true;
      } catch {
        return false;
      }
    };
    const isObject = (value: unknown): value is Record<string, unknown> =>
      !!value && typeof value === 'object' && !Array.isArray(value) && !isRawJSON?.(value) && !brands.some((unbox) => hasBrand(value, unbox));
    const keep = (value: unknown, context: Context) => {
      if (value && typeof value === 'object') contexts.set(value, context);
      return value;
    };
    const scanOrKeep = (value: unknown, context: Context, kept: boolean) => {
      if (scan && !kept) {
        if (typeof value === 'string') return scan(value);
        if (value && typeof value === 'object') {
          if (isRawJSON?.(value) && value.rawJSON.startsWith('"')) {
            const raw = JSON.parse(value.rawJSON) as string;
            const scanned = scan(raw);
            return scanned === raw ? value : scanned;
          }
          // A boxed string always has its own length. Convert it once, as stringifyEvent would,
          // and retain its input-size check even when custom coercion grew the string.
          if (!Array.isArray(value) && Object.hasOwn(value, 'length') && hasBrand(value, String.prototype.valueOf)) {
            const text = String(value);
            if (text.length > MAX_VALUE_LENGTH) checkEventBounds(text);
            return scan(text);
          }
        }
      }
      return keep(value, context);
    };
    const nested: Context = { level: 'nested', whole: false, changed: false, paths: NO_PATHS };
    // A change's values are decided from its field's property descriptor, before anything is serialized and without
    // reading the field. An own, enumerable string data property is matched against the change pattern. A field whose
    // field can serialize to a string through toJSON or boxed-string coercion, or come from a getter, inherited or
    // non-enumerable property. In those cases redact the values without trying to evaluate the field again.
    const changeEntry = (entry: Record<string, unknown>, paths: readonly PathNode[]) => {
      const own = Object.getOwnPropertyDescriptor(entry, 'field');
      let changed: boolean;
      if (own === undefined) changed = 'field' in entry;
      else if (!('value' in own) || !own.enumerable) changed = true;
      else {
        // JSON.rawJSON can supply a primitive string without using a JS string or toJSON.
        const field: unknown = isRawJSON?.(own.value) ? JSON.parse(own.value.rawJSON) : own.value;
        if (typeof field === 'string') changed = matchesChangeField(field);
        // JSON.stringify can invoke BigInt.prototype.toJSON even for primitive fields, including 0n.
        else if (typeof field === 'bigint') changed = true;
        else
          changed =
            !!field &&
            (typeof field === 'object' || typeof field === 'function') &&
            (typeof (field as { toJSON?: unknown }).toJSON === 'function' || hasBrand(field, String.prototype.valueOf));
      }
      return keep(entry, { level: 'change', whole: false, changed, paths });
    };
    function replacer(this: unknown, key: string, value: unknown): unknown {
      const holder = this && typeof this === 'object' ? contexts.get(this) : undefined;
      if (!holder) return keep(value, { level: 'top', whole: false, changed: false, paths: rootPaths });
      const { level, whole, changed } = holder;
      if (!Array.isArray(this) && IDENTITY[level].includes(key)) {
        // Identifiers are scalar. Refuse malformed containers so the identity exemption cannot hide a secret subtree.
        if (Array.isArray(value) || isObject(value)) throw new LogbirdError('redaction_identifier_invalid');
        return value;
      }
      const paths = childPaths(holder.paths, key);
      const kept = paths.some((path) => path.keep);
      const matched = whole || (changed && (key === 'before' || key === 'after')) || paths.some((path) => path.redact) || (!kept && matchesKey(key));
      const child = paths.length ? { ...nested, paths } : nested;
      if (Array.isArray(this)) {
        if (level === 'targets') {
          // Target entries are parties: never replaced as a whole, and their type and id are kept. A pattern matching
          // an entry's index (or the targets key) redacts the entry's other fields; a scalar entry is replaced.
          if (isObject(value)) return keep(value, { level: 'target', whole: matched, changed: false, paths });
          return matched ? replacement : scanOrKeep(value, child, kept);
        }
        // Array entries are matched by their index ("0", "1", ...), as Object.entries gives them.
        if (matched) return replacement;
        // Change values are decided on the field as recorded; only an object entry with a string field is matched.
        if (level === 'changes' && isObject(value)) return changeEntry(value, paths);
        return scanOrKeep(value, child, kept);
      }
      const objects = PROTECTED_OBJECTS[level];
      const protectedLevel = objects && Object.hasOwn(objects, key) ? objects[key] : undefined;
      if (protectedLevel && (protectedLevel === 'targets' ? Array.isArray(value) : isObject(value))) {
        // A whole-object match keeps structural identifiers and redacts the other fields.
        return keep(value, { level: protectedLevel, whole: matched, changed: false, paths });
      }
      if (matched) return omitted(value) ? undefined : replacement;
      if (level === 'top' && key === 'changes' && Array.isArray(value)) return keep(value, { ...child, level: 'changes' });
      return scanOrKeep(value, child, kept);
    }
    try {
      const serialized = stringifyEvent(event, replacer);
      if (!serialized?.startsWith('{')) throw new LogbirdError('redaction_failed');
      return serialized;
    } catch (error) {
      const diagnostic = safeDiagnostic(error, 'redaction_failed');
      if (
        diagnostic.code === 'input_too_large' ||
        diagnostic.code === 'input_too_deep' ||
        diagnostic.code === 'event_too_large' ||
        diagnostic.code === 'redaction_identifier_invalid'
      )
        throw diagnostic;
      throw new LogbirdError('redaction_failed');
    }
  };
}
