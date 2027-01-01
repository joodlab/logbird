# Logbird monitor

Checks a Logbird deployment from outside: readiness, worker progress and a canary event that is sent and read back. It
alerts when a check keeps failing and when it recovers, and writes a static status page. It runs with Node alone, so it
can live on a host that shares nothing with the deployment.

```sh
node packages/monitor/src/cli.ts --base-url https://logbird.example --dry-run
node packages/monitor/src/cli.ts --help
```

Setup, the alert format, the status page and the limits: [External monitoring](../../docs/external-monitoring.md).

Tests use stand-in servers on this machine and need no service: `pnpm --filter @logbird/monitor test`.
