#!/usr/bin/env node
import { setTimeout as sleep } from 'node:timers/promises';
import { type Config, ConfigError, HELP, parseConfig, redactor } from './config.ts';
import { EXIT, runOnce } from './run.ts';

const print = (line: string) => process.stdout.write(`${line}\n`);

async function main(args: string[]): Promise<number> {
  if (args.includes('--help')) {
    process.stdout.write(HELP);
    return EXIT.ok;
  }
  let config: Config;
  try {
    config = parseConfig(args, process.env);
  } catch (error) {
    if (!(error instanceof ConfigError)) throw error;
    process.stderr.write(`${error.message}\n\n${HELP}`);
    return EXIT.problem;
  }
  const redact = redactor(config);
  const attempt = async () => {
    try {
      return await runOnce(config, { fetch, now: () => new Date(), print });
    } catch (error) {
      // A full disk or an unwritable directory: say so and, when looping, try again next time.
      print(redact(JSON.stringify({ event: 'run.error', reason: error instanceof Error ? error.message : 'Unknown error.' })));
      return EXIT.problem;
    }
  };
  if (config.intervalSeconds === null) return attempt();

  const stop = new AbortController();
  for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => stop.abort());
  let exitCode: number = EXIT.ok;
  while (!stop.signal.aborted) {
    const started = Date.now();
    exitCode = await attempt();
    await sleep(Math.max(0, config.intervalSeconds * 1000 - (Date.now() - started)), undefined, { signal: stop.signal }).catch(() => undefined);
  }
  return exitCode;
}

process.exitCode = await main(process.argv.slice(2));
