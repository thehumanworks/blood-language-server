#!/usr/bin/env node
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename } from "node:path";

const args = process.argv.slice(2);
const input = readFileSync(0, "utf8");
const mode = basename(args[1], ".blood");

switch (mode) {
  case "pending":
    writeFileSync(`${args[1]}.tmp`, String(process.pid));
    renameSync(`${args[1]}.tmp`, `${args[1]}.started`);
    setInterval(() => {}, 1000);
    break;
  case "hang":
    setInterval(() => {}, 1000);
    break;
  case "rejected":
    process.stdout.write("incorrect partial result");
    process.stderr.write("Bad input\n");
    process.exitCode = 2;
    break;
  case "binary":
    process.stdout.write(Buffer.from([0xc0, 0xaf]));
    break;
  case "empty":
    break;
  case "verbose":
    process.stderr.write("j".repeat(10_000));
    break;
  case "echo":
    process.stdout.write(input);
    break;
  case "trim":
    process.stdout.write(input.trim());
    break;
  default:
    process.stdout.write(JSON.stringify({ args, input }));
}
