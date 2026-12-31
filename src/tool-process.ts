import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";

interface RunOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxBytes?: number;
  label?: string;
}

interface Result {
  code: number;
  stdout: string;
  stderr: string;
}

/** Execute a launcher-selected program, collecting both pipes under one byte limit.
 * Wait for close on cancellation so callers can clean up the child's working files.
 * Only the caller knows which nonzero exits represent actionable findings.
 */
export function runTool(executable: string, args: string[], options: RunOptions): Promise<Result> {
  const { signal, label = "Tool", timeoutMs = 10_000, maxBytes = 16 * 1024 * 1024 } = options;
  signal?.throwIfAborted();
  if (!isAbsolute(executable)) throw new Error(`${label} requires an absolute executable path`);
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > 0x7fffffff ||
    !Number.isSafeInteger(maxBytes) ||
    maxBytes < 1
  ) {
    throw new Error(`Invalid ${label} resource limits`);
  }
  return new Promise((resolve, reject) => {
    // Give launcher wrappers and their workers a private POSIX process group.
    // Cancelling only the wrapper could leave a delayed formatter running.
    const group = process.platform !== "win32";
    const child = spawn(executable, args, {
      detached: group,
      cwd: options.cwd,
      env: options.env,
      stdio: "pipe",
      shell: false,
    });
    const output: Buffer[] = [];
    const errors: Buffer[] = [];
    let bytes = 0;
    let failure: Error | undefined;
    let inputError: Error | undefined;
    const abort = () => fail(signal?.reason ?? new Error("Request cancelled"));
    const timer = setTimeout(() => fail(new Error(`${label} timed out`)), timeoutMs);
    function fail(error: Error) {
      if (failure) return;
      failure = error;
      child.stdin.destroy();
      child.stdout.destroy();
      child.stderr.destroy();
      // A wrapper can already have exited while a worker in its group
      // still owns the pipes. The job stays live until the close event.
      if (group && child.pid) {
        try {
          process.kill(-child.pid, "SIGKILL");
          return;
        } catch {
          // The child may have exited between the check and the signal.
        }
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
    function collect(parts: Buffer[], chunk: Buffer) {
      if (failure) return;
      bytes += chunk.length;
      if (bytes > maxBytes) fail(new Error(`${label} exceeded its output limit`));
      else parts.push(chunk);
    }
    child.on("error", fail);
    child.stdin.on("error", (error) => {
      // A tool can reject its arguments and close stdin before we've sent
      // the entire buffer. Prefer its actual error message in that case.
      inputError = error;
    });
    child.stdout.on("error", fail).on("data", (chunk: Buffer) => collect(output, chunk));
    child.stderr.on("error", fail).on("data", (chunk: Buffer) => collect(errors, chunk));
    child.once("close", (code, killedBy) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      if (failure) return reject(failure);
      if (code === null) return reject(new Error(`${label} stopped (${killedBy})`));
      if (code === 0 && inputError) return reject(inputError);
      try {
        const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
        resolve({
          code,
          stdout: decoder.decode(Buffer.concat(output)),
          stderr: decoder.decode(Buffer.concat(errors)),
        });
      } catch {
        reject(new Error(`${label} returned invalid UTF-8`));
      }
    });
    signal?.addEventListener("abort", abort, { once: true });
    child.stdin.end(options.input ?? "", "utf8");
  });
}
