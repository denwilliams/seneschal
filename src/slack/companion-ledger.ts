import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { CompanionReceipt } from "../console2/source.ts";
import { logger } from "../util/log.ts";

/**
 * Which companion app requests this harness has already admitted, kept on disk so a retry after a restart does not post
 * the same message twice.
 *
 * A request is written down as pending before anything is posted to Slack, and as accepted once Slack took it. A request
 * still pending when a new process reads the file was interrupted between those two moments: nobody can know from here
 * whether Slack has it, so it is never posted again and the app is told to look before resending.
 *
 * The file holds a hash of the request's identity, its receipt and a time. It never holds message text.
 */

const KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES = 5000;

interface Entry { state: "pending" | "accepted"; at: number; requestId?: string; disposition?: CompanionReceipt["disposition"] }
interface LedgerFile { version: 1; sends: Record<string, Entry> }

export type LedgerLookup = { state: "new" } | { state: "accepted"; receipt: CompanionReceipt } | { state: "unknown" };

export class CompanionLedger {
  private readonly file: string;
  private sends: Map<string, Entry> | undefined;
  private readonly now: () => number;

  constructor(dataDir: string, now: () => number = Date.now) {
    this.file = join(dataDir, "companion-sends.json");
    this.now = now;
  }

  private static id(identity: string): string {
    return createHash("sha256").update(identity).digest("hex").slice(0, 40);
  }

  private load(): Map<string, Entry> {
    if (this.sends) return this.sends;
    const sends = new Map<string, Entry>();
    if (existsSync(this.file)) {
      // An unreadable ledger must not be treated as an empty one: that would let every remembered request post again.
      const parsed = JSON.parse(readFileSync(this.file, "utf-8")) as LedgerFile;
      if (parsed?.version !== 1 || typeof parsed.sends !== "object" || parsed.sends === null) throw new Error("companion send ledger has an unknown format");
      for (const [id, entry] of Object.entries(parsed.sends)) {
        if ((entry?.state === "pending" || entry?.state === "accepted") && typeof entry.at === "number") sends.set(id, entry);
      }
    }
    this.sends = sends;
    return sends;
  }

  private save(sends: Map<string, Entry>): void {
    const cutoff = this.now() - KEEP_MS;
    for (const [id, entry] of sends) if (entry.at < cutoff) sends.delete(id);
    while (sends.size > MAX_ENTRIES) sends.delete(sends.keys().next().value!);
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ version: 1, sends: Object.fromEntries(sends) } satisfies LedgerFile), { mode: 0o600 });
    renameSync(tmp, this.file);
  }

  /**
   * Opens a request. `new` means it is now written down as pending and may be posted. Throws when the ledger cannot be
   * read or written, in which case nothing may be posted.
   */
  begin(identity: string): LedgerLookup {
    const id = CompanionLedger.id(identity);
    const sends = this.load();
    const entry = sends.get(id);
    if (entry && entry.at >= this.now() - KEEP_MS) {
      if (entry.state === "accepted" && entry.requestId && entry.disposition) {
        return { state: "accepted", receipt: { requestId: entry.requestId, status: "duplicate", disposition: entry.disposition } };
      }
      // In this process a request in flight is answered from memory before it gets here, so a pending entry is an interrupted one.
      return { state: "unknown" };
    }
    sends.set(id, { state: "pending", at: this.now() });
    try { this.save(sends); } catch (error) { sends.delete(id); throw error; }
    return { state: "new" };
  }

  /** Slack took the message. A failure to write this leaves the request pending, which only ever errs towards not posting again. */
  accept(identity: string, receipt: CompanionReceipt): void {
    const id = CompanionLedger.id(identity);
    try {
      const sends = this.load();
      sends.set(id, { state: "accepted", at: this.now(), requestId: receipt.requestId, disposition: receipt.disposition });
      this.save(sends);
    } catch (error) {
      logger.warn(`companion send ledger could not record an accepted message: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** The request was refused before anything was posted, so its key may be used again. */
  forget(identity: string): void {
    const id = CompanionLedger.id(identity);
    try {
      const sends = this.load();
      if (sends.delete(id)) this.save(sends);
    } catch (error) {
      logger.warn(`companion send ledger could not clear a refused message: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
