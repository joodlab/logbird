#!/usr/bin/env node
import { HELP, main } from './main.ts';
import { isOperation, operate } from './ops/main.ts';

const args = process.argv.slice(2);
const output = {
  out: (text: string) => process.stdout.write(text),
  error: (text: string) => process.stderr.write(text),
};
process.exitCode = isOperation(args[0]) ? await operate(args, process.cwd(), output, HELP) : main(args, process.cwd(), output);
