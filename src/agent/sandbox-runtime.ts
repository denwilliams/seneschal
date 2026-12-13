import { execFile } from "node:child_process";

export const INSTANCE_LABEL = "harness.sandbox-instance";
export type ContainerBackend = "docker" | "macos-container" | "kiri";
/** Real calls are asynchronous: a container CLI can take seconds (a minute at
 * its timeout), and a synchronous child would stop Slack, the console and
 * every other session for that long. A synchronous result is accepted so a
 * test can supply plain recorded output.
 */
export type DockerCall = (args: string[], env?: NodeJS.ProcessEnv) => string | Promise<string>;

export interface CliOptions { timeout?: number; env?: NodeJS.ProcessEnv; maxBuffer?: number }

/** Run a CLI without blocking the event loop. Rejects like execFileSync threw:
 * the message carries the command's stderr, which callers match on.
 */
export function runCli(command: string, args: string[], options: CliOptions = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(command, args, {
      encoding: "utf8", timeout: options.timeout ?? 60_000, maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
      ...(options.env ? { env: options.env } : {}),
    }, (error, stdout, stderr) => {
      if (!error) { resolve(stdout); return; }
      if (stderr && !error.message.includes(stderr.trim())) error.message += `\n${stderr}`;
      reject(error);
    });
    child.stdin?.end(); // as with the former stdin: "ignore", a CLI never waits on input
  });
}

export const dockerCall: DockerCall = (args, env) => runCli("docker", args, { env });
export const appleCall: DockerCall = (args, env) => runCli("container", args, { env });

/** Native Kiri commands forward Docker CLI operations to Kiri's own socket. */
export const kiriCall: DockerCall = (args, env) => runCli("kiri", args, { env });

export interface ContainerInfo {
  Id: string;
  /** Apple uses the name as its ID. Bind readiness to creation date + nonce. */
  identity?: string;
  Config: { Labels: Record<string, string> | null };
  State: { Running: boolean };
  /** Undefined means the backend cannot enumerate pending executions, never idle evidence. */
  ExecIDs?: string[] | null;
}

export interface LifecycleRuntime {
  kind: ContainerBackend;
  /** Apple and Kiri have no pending-exec enumeration; crash-interrupted activity stays protected. */
  conservativeRecovery?: boolean;
  inspect(name: string): Promise<ContainerInfo | undefined>;
  quiescent(info: ContainerInfo): Promise<boolean>;
  start(info: ContainerInfo): Promise<void>;
  stop(info: ContainerInfo): Promise<void>;
  remove(info: ContainerInfo): Promise<void>;
}

export function dockerRuntime(call: DockerCall = dockerCall): LifecycleRuntime {
  return {
    kind: "docker",
    async inspect(name) {
      try {
        const info = (JSON.parse(await call(["inspect", name])) as ContainerInfo[])[0];
        if (!info || typeof info.Id !== "string" || typeof info.State?.Running !== "boolean" || !info.Config ||
            (info.ExecIDs !== null && !Array.isArray(info.ExecIDs))) throw new Error("Invalid Docker container inspection");
        return info;
      } catch (err) {
        if (/No such (object|container)/i.test(String(err))) return undefined;
        throw err;
      }
    },
    async quiescent(info) {
      if (info.ExecIDs?.length) return false;
      if (!info.State.Running) return true;
      const rows = (await call(["top", info.Id, "-eo", "pid"])).trim().split("\n");
      return rows.length === 2 && /^\s*\d+\s*$/.test(rows[1] ?? "");
    },
    start: async (info) => { await call(["start", info.Id]); },
    stop: async (info) => { await call(["stop", "--time", "0", info.Id]); },
    remove: async (info) => { await call(["rm", info.Id]); },
  };
}

/** Kiri v0.2.1 daemon/api.rs omits ExecIDs; ops.rs returns a fixed ps -ef
 * table (ignoring ps_args). See docs/kiri-sandbox.md for pinned provenance.
 * Pending execs are protected by the lifecycle's durable conservative recovery.
 */
export function kiriRuntime(call: DockerCall = kiriCall): LifecycleRuntime {
  return {
    kind: "kiri",
    conservativeRecovery: true,
    async inspect(name) {
      let raw: string;
      try { raw = await call(["inspect", name]); }
      catch (err) {
        if (/No such (object|container)/i.test(String(err))) return undefined;
        throw err;
      }
      const list = JSON.parse(raw);
      const info = Array.isArray(list) && list.length === 1 ? list[0] : undefined;
      const labels = info?.Config?.Labels;
      if (!info || typeof info.Id !== "string" || !/^[0-9a-f]{64}$/.test(info.Id) || typeof info.State?.Running !== "boolean" ||
          !info.Config || typeof info.Config !== "object" || Array.isArray(info.Config) ||
          !(labels === null || (labels && typeof labels === "object" && !Array.isArray(labels) && Object.values(labels).every((v) => typeof v === "string"))) ||
          !(info.ExecIDs === undefined || info.ExecIDs === null || (Array.isArray(info.ExecIDs) && info.ExecIDs.every((id: unknown) => typeof id === "string")))) {
        throw new Error("Invalid Kiri container inspection (requires Kiri 0.2.1 or compatible)");
      }
      return info as ContainerInfo;
    },
    async quiescent(info) {
      if (info.ExecIDs?.length) return false;
      if (!info.State.Running) return true;
      const rows = (await call(["top", info.Id])).trim().split("\n");
      // Do not apply Docker's `-eo pid` parser: Kiri ignores that option.
      return rows.length === 2 && rows[0]!.trim().split(/\s+/).join(" ") === "UID PID PPID C STIME TTY TIME CMD" &&
        /^\S+\s+[1-9]\d*\s+\d+\s+\d+\s+\S+\s+\S+\s+\S+\s+\S/.test(rows[1]!);
    },
    start: async (info) => { await call(["start", info.Id]); },
    stop: async (info) => { await call(["stop", "--time", "0", info.Id]); },
    remove: async (info) => { await call(["rm", info.Id]); },
  };
}

/** Apple container 1.6.1 JSON schemas, not Docker's inspect/top/rm protocol.
 * Unknown states, missing statistics and service errors must not mean absent/idle.
 */
export function appleRuntime(call: DockerCall = appleCall): LifecycleRuntime {
  return {
    kind: "macos-container",
    conservativeRecovery: true,
    async inspect(name) {
      let raw: string;
      try { raw = await call(["inspect", name]); }
      catch (err) {
        if (/container not found:/i.test(String(err))) return undefined;
        throw err;
      }
      const info = (JSON.parse(raw) as {
        id: string;
        configuration: { id: string; creationDate: string | number; labels: Record<string, string> };
        status: { state: string };
      }[])[0];
      const date = info?.configuration?.creationDate;
      if (info?.id !== name || info.configuration?.id !== name ||
          !((typeof date === "string" && date.length > 0) || (typeof date === "number" && Number.isFinite(date))) ||
          !info.configuration.labels || typeof info.configuration.labels !== "object" ||
          !["running", "stopped"].includes(info.status?.state)) {
        throw new Error("Invalid Apple container inspection (requires container 1.6.1 or compatible)");
      }
      return { Id: name, identity: JSON.stringify([name, date, info.configuration.labels[INSTANCE_LABEL]]), Config: { Labels: info.configuration.labels },
        State: { Running: info.status.state === "running" }, ExecIDs: null };
    },
    async quiescent(info) {
      if (!info.State.Running) return true;
      // Daemon-sourced cgroup process count, not a guest-controlled `ps` script.
      // Only the idle sleep process is safe; absent/unknown counts fail closed.
      const stats = JSON.parse(await call(["stats", "--no-stream", "--format", "json", info.Id])) as {
        id: string; numProcesses?: number;
      }[];
      return stats.length === 1 && stats[0]?.id === info.Id && stats[0].numProcesses === 1;
    },
    start: async (info) => { await call(["start", info.Id]); },
    stop: async (info) => { if (info.State.Running) await call(["stop", "--time", "0", info.Id]); },
    remove: async (info) => { await call(["delete", info.Id]); },
  };
}
