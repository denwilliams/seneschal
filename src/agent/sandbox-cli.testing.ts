import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { TestContext } from "node:test";

type Cli = (file: string, args: string[], options: { env?: Record<string, string> }) => string;

/** Replace the container CLI with recorded output. The harness runs it with
 * the asynchronous execFile, so a test supplies the result (or throws) and
 * this adapter delivers it through execFile's callback.
 */
export function mockCli<T extends Cli>(t: TestContext, respond: T) {
  const cli = t.mock.fn(respond);
  t.mock.method(childProcess, "execFile", (file: string, args: string[], options: { env?: Record<string, string> },
    done: (error: Error | null, stdout: string, stderr: string) => void) => {
    let out = "", error: Error | null = null;
    try { out = cli(file, args, options); } catch (err) { error = err as Error; }
    queueMicrotask(() => done(error, out, ""));
    return {};
  });
  syncBuiltinESMExports();
  return cli;
}

/** Provisioning no longer blocks the event loop, so a command's process starts
 * a few turns after exec() is called. Wait for it instead of assuming an order.
 */
export async function until(done: () => boolean): Promise<void> {
  while (!done()) await new Promise((resolve) => setImmediate(resolve));
}
