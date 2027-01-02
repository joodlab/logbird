# @logbird/embed

Shows Logbird history inside your own product: all activity, the history of one record, one operation, one person's
activity, and one event with its changes. It works on any page, in React and in Vue, and has a headless API for your own
markup.

The browser reads Logbird directly with a short-lived viewer token that your server creates. Logbird enforces the
token's tenant, record, actions and masks on every read. A read key never goes to the browser.

You need Logbird 0.4.1 or later. React 18.3 or 19 and Vue 3.5.22 or later are optional.

## Install

```sh
npm install --save-exact @logbird/embed@0.7.1 @logbird/sdk@0.7.1
# or
pnpm add --save-exact @logbird/embed@0.7.1 @logbird/sdk@0.7.1
```

Keep both packages on the same version. You can also use the [GitHub Release tarballs](https://github.com/joodlab/logbird/blob/master/docs/integrating-a-backend.md#install-from-tarballs).
`react` and `vue` are optional peers: install the one you use, or neither.

## 1. Allow your site

In the Logbird console, create a read key and add your site's origin, such as `https://app.example.com`, to its embed
origins. Logbird refuses browser reads from every other origin.

## 2. Create tokens on your server

```ts
import { createViewerToken } from '@logbird/embed/server';

app.post('/history-token', async (c) => {
  const session = await requireSession(c); // your own session check
  c.header('Cache-Control', 'no-store');
  return c.json(
    await createViewerToken({
      endpoint: 'https://audit.example.com',
      readKey: process.env.LOGBIRD_READ_KEY,
      scope: { tenantId: session.tenantId, mask: ['ip', 'user_agent', 'actor_email'] },
    }),
  );
});
```

- Take the scope from the session, never from the request.
- Protect the route like your other session routes, including against requests from other sites.
- `scope` can also hold `target: { type, id }` for one record and `actionPrefixes` for some actions.
- `ttlSeconds` is 60 to 3600. Logbird uses 900 when you leave it out.
- In another server language, send the same request to `POST /v1/viewer-tokens` and return its answer unchanged.

## 3. Show the history

### On any page

```html
<script type="module" src="/assets/logbird-embed.js"></script>
<logbird-history
  endpoint="https://audit.example.com"
  token-url="/history-token"
  view="record"
  record-type="article"
  record-id="art_100"
  name="Spring guide"
></logbird-history>
```

`logbird-embed.js` is a copy of `node_modules/@logbird/embed/dist/standalone.js`, which needs no other file. Serve it from
your own site. With a bundler, call
`defineHistoryElement()` from `@logbird/embed/dom` instead.

| `view` | Attributes |
| --- | --- |
| `activity` (default) | |
| `record` | `record-type`, `record-id`, `name` |
| `actor` | `actor-id`, `name` |
| `operation` | `operation-id` |
| `event` | `event-id` |

`locale` and `time-zone` are optional on every view. For the other options, set the element's `options` property.

### Without a custom element

```ts
import { createViewerClient, tokenFromUrl } from '@logbird/embed';
import { mountHistory } from '@logbird/embed/dom';

const client = createViewerClient({ endpoint: 'https://audit.example.com', getToken: tokenFromUrl('/history-token') });
const history = mountHistory(document.querySelector('#history'), { client, view: { kind: 'activity' } });
// history.update(options) and history.destroy()
```

### React

```tsx
import { createViewerClient, tokenFromUrl } from '@logbird/embed';
import { LogbirdHistory } from '@logbird/embed/react';

const client = createViewerClient({ endpoint: 'https://audit.example.com', getToken: tokenFromUrl('/history-token') });

export const ArticleHistory = ({ id, title }: { id: string; title: string }) => (
  <LogbirdHistory client={client} view={{ kind: 'record', record: { type: 'article', id, name: title } }} />
);
```

### Vue

```vue
<script setup lang="ts">
import { createViewerClient, tokenFromUrl } from '@logbird/embed';
import { LogbirdHistory } from '@logbird/embed/vue';

const client = createViewerClient({ endpoint: 'https://audit.example.com', getToken: tokenFromUrl('/history-token') });
</script>

<template>
  <LogbirdHistory :options="{ client, view: { kind: 'actor', actorId: 'usr_lina' } }" />
</template>
```

A client belongs to one scope. Create a new one when the signed-in user or tenant changes. If a new token has another
scope, the client stops with `scope_changed` and the loaded events are removed.

## Options

| Option | Purpose |
| --- | --- |
| `client`, `view` | Required. |
| `locale` | `en` and `ar` have all texts. Other languages format dates and numbers, and need `messages`. |
| `dir` | `ltr` or `rtl`. Follows the language by default. |
| `timeZone` | An IANA name. The reader's own zone by default. |
| `labels` | `action`, `field` and `recordType` functions that return your words for recorded values. |
| `categories` | Choices of the category filter: `[{ label: 'Articles', actions: ['article.*'] }]`. |
| `heading` | Heading level 1 to 6, 2 by default. `false` hides the heading but still announces it. |
| `pageSize` | 25 by default. |
| `messages` | Replaces any text. |
| `onNavigate` | Called when a reader opens another view. Return `false` to handle it yourself, for example to put the view in the URL. When you then pass the new `view`, focus moves to its heading. |

Every view except `event` also accepts `q` (a Logbird query), `outcome`, `actions` and `period`: `{ days: 30 }`, `{ from, to }` or
`'all'`.

## Colours and type

The history uses the text colour and font of your page, so it follows light and dark pages. Set these CSS properties on
the element or any parent to change it:

`--logbird-text`, `--logbird-background`, `--logbird-muted`, `--logbird-border`, `--logbird-control-border`,
`--logbird-accent`, `--logbird-danger`, `--logbird-added`, `--logbird-removed`, `--logbird-radius`, `--logbird-font`,
`--logbird-font-size`

Check the contrast of the colours you choose. No inline styles or scripts are used. A strict Content-Security-Policy
needs only the Logbird origin in `connect-src` and your own origin in `script-src`.

## Your own markup

```tsx
import { describeChange } from '@logbird/embed';
import { useHistory } from '@logbird/embed/react';

const { status, events, total, totalExact, hasMore, loadingMore, error, loadMore, refresh, retry } =
  useHistory(client, { kind: 'record', record: { type: 'article', id: 'art_100' } });
```

- `useEvent(client, id)` reads one event. Vue has the same two functions, which return `{ state, … }` with a ref.
- Without a framework, use `createHistory` and `createEvent`. Both have `getState` and `subscribe`.
- `describeChange(change)` tells a missing value, null, an empty text, a hidden value and the text "null" apart.
- `changesSent(event)` and `recordsSent(event)` return the original number when Logbird stored only some of them.
- `causeFirst(events)` puts each event after the event that caused it.

## Demos and tests

```ts
import { createMemoryClient } from '@logbird/embed';

const client = createMemoryClient(events, { scope: { tenantId: 'biz_7' } });
```

`createMemoryClient` reads the events you pass, with no server, token or network, for a story, a test or a demo page.
It limits every read to the scope's tenant, record and actions, and answers every view. It refuses a query of your own
(`q`) and does not apply masks to the events.

## What readers are told

- Masked and redacted values say "Hidden".
- A total Logbird did not count exactly is shown as a minimum.
- An older event that did not record value types says that the type is unknown.
- When Logbird stored only some of an event's changes, the reader sees how many are missing.
- An event that does not exist and one outside the token's scope give the same message, because Logbird does not tell
  them apart.
- All pages of a list use the same time window. New events appear after a refresh.

## Errors

A failed read has a `ViewerError` with a `code`. Its message never holds a token or a URL.

| Code | Meaning |
| --- | --- |
| `token_unavailable` | Your token route failed. |
| `token_invalid` | Your token route returned something other than a viewer token. |
| `scope_changed` | The new token has another scope. |
| `unauthorized` | Logbird refused a newly created token too. |
| `forbidden` | The token may not make this read. |
| `rate_limited` | Too many reads. |
| `query_invalid` | Logbird refused the query. |
| `response_invalid` | The answer was not what the kit expects, such as one from an older Logbird. |
| `unavailable` | No answer. A site missing from the embed origins looks like this too, because the browser hides that answer. |

After `token_invalid`, `scope_changed`, `unauthorized` and `forbidden`, loaded events are removed. After the others they
stay, with a "Try again" button.

## Limits

- It only reads. Exports, searching by text and the original event document are not included.
- React and Vue render an empty container on the server and fill it in the browser.
- A viewer token keeps working until it expires, or for up to 30 seconds after its read key is revoked. Use a short
  `ttlSeconds` when access must end soon after sign-out.

A complete example with fictional data is in
[examples/embed](https://github.com/joodlab/logbird/tree/master/examples/embed).
