# History example

A page with the history of a fictional website editor, as a custom element, in React and in Vue. The data is made up.

From the repository root:

```sh
pnpm install
pnpm --filter @logbird/example-embed dev
```

Open http://localhost:4740, http://localhost:4740/react or http://localhost:4740/vue. Use `localhost`, not `127.0.0.1`:
the token route accepts only that origin.

| Add to the address | Shows |
| --- | --- |
| `?locale=ar` | Arabic, right to left |
| `?view=record` | One article |
| `?view=actor` | One person |
| `?view=operation` | One operation |

Set `EMBED_MASK=on` to hide IP addresses, browsers and email addresses. Set `PORT` to use another port.

## With your own Logbird

By default the example answers its own reads from memory. To use a real server, create a disposable project with a read
key whose embed origins include `http://localhost:4740`, then set these in your shell:

- `LOGBIRD_ENDPOINT`, such as `http://localhost:4731`
- `LOGBIRD_READ_KEY`
- `LOGBIRD_INGEST_KEY`, only to send the fictional events. They are sent again on every start.

Never commit keys. The example has no sign-in: in your product, the token route must take the tenant from the session.
Setup for your own product is in the [package README](../../packages/embed/README.md).
