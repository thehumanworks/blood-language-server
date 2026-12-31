import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const { TMPDIR, BLOOD_OFFLINE, BLOOD_TOOLCHAIN, BLOOD_TOOLCHAIN_AUTO } = process.env;
appendFileSync(
  "trace",
  `${JSON.stringify({ args: process.argv.slice(2), TMPDIR, BLOOD_OFFLINE, BLOOD_TOOLCHAIN, BLOOD_TOOLCHAIN_AUTO })}\n`,
);
const { code, output, change } = JSON.parse(readFileSync("reply", "utf8"));
if (change) writeFileSync(change, "changed while linting");
process.exitCode = code;
if (output === "hang") setTimeout(() => {}, 30_000);
else if (output === "overflow") process.stdout.write("X".repeat(4 * 1024 * 1024 + 1));
else process.stdout.write(typeof output === "string" ? output : JSON.stringify(output));
