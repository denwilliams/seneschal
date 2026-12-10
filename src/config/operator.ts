import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { Document, isAlias, isMap, isNode, isScalar, parse as parseYaml, parseDocument, visit } from "yaml";
import { parseConfigText } from "./load.ts";
import { ContextSchema, DefaultsSchema, HarnessConfigSchema, RecentConversationsSchema } from "./schema.ts";
import { assertWritable, audit, backUp, replaceAtomically, serialised, type ReloadResult } from "./edit.ts";
import { expectedTree, normalizeTree, patchText, type TextEdit } from "./edit-text.ts";

/** Deliberately NOT the agent edit API: this is equivalent to editing the file on the host. */
export interface OperatorConfig {
  configPath: string;
  dataDir: string;
  reload?: () => Promise<ReloadResult>;
}
export class OperatorConfigError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
/** Loader diagnostics can quote expanded cross-reference values; never send those environment values to a browser. */
export function safeConfigMessage(text: string, message: string): string {
  const names = new Set<string>();
  const scan = (value: string) => { for (const match of value.matchAll(/\$\{([A-Z0-9_]+)\}/gi)) names.add(match[1]!); };
  scan(text);
  try {
    // Match the loader's YAML decoding (including escaped dollars, braces and names).
    // Walk values, not expanded runtime config; aliases may share or cycle objects.
    const pending: unknown[] = [parseYaml(text)];
    const seen = new Set<object>();
    while (pending.length) {
      const value = pending.pop();
      if (typeof value === "string") scan(value);
      else if (value && typeof value === "object" && !seen.has(value)) {
        seen.add(value);
        for (const child of Object.values(value)) pending.push(child);
      }
    }
  } catch { /* Malformed YAML never reaches expansion; retain raw-reference scrubbing. */ }
  const references = [...names].map((name) => ({ name, value: process.env[name] }))
    .filter((entry): entry is { name: string; value: string } => !!entry.value).sort((a, b) => b.value.length - a.value.length);
  for (const { name, value } of references) message = message.split(value).join("$" + "{" + name + "}");
  return message;
}
export function validateOperatorConfig(text: string): void {
  try { parseConfigText(text, "edited config"); }
  catch (error) { throw new OperatorConfigError(422, safeConfigMessage(text, error instanceof Error ? error.message : "Invalid configuration.")); }
}
export const configRevision = (text: string): string => createHash("sha256").update(text).digest("hex");
export function readOperatorConfig(service: OperatorConfig) {
  const text = readFileSync(service.configPath, "utf8");
  // No runtime config, environment expansion or credential store is ever returned.
  return { text, revision: configRevision(text) };
}

const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
function hasPath(tree: unknown, path: string[]): boolean {
  return path.length === 0 || record(tree) && Object.hasOwn(tree, path[0]!) && hasPath(tree[path[0]!], path.slice(1));
}
/** Match scheduled-task runtime validation without expanding configuration references. */
function validTimezone(value: unknown): value is string {
  if (typeof value !== "string" || !value.length) return false;
  try { new Intl.DateTimeFormat("en", { timeZone: value }).format(); return true; }
  catch { return false; }
}
const fields = ["model", "thinkingLevel", "description", "preferences"] as const;
const contextDefaults = ContextSchema.parse({});
const contextFields = Object.keys(contextDefaults);
function validContextValue(key: string, value: unknown): boolean {
  return contextFields.includes(key) && value !== undefined && ContextSchema.safeParse({ [key]: value }).success;
}
/** Never descend through references/aliases or rewrite a flow map's comments/anchors. */
function safeContextPath(doc: Document, path: string[]): boolean {
  for (let depth = 0; depth <= path.length; depth++) {
    const node = nodeAtStringPath(doc, path.slice(0, depth));
    if (isAlias(node) || isNode(node) && node.anchor) return false;
    if (depth < path.length && node != null && !(isScalar(node) && node.value == null) && !isMap(node)) return false;
    if (isMap(node) && node.flow) {
      if (depth === 0) return false;
      let unsafe = false;
      visit(node, { Node(_key, child) {
        if (isAlias(child) || child.anchor || child.comment || child.commentBefore) unsafe = true;
      } });
      if (unsafe) return false;
    }
  }
  return true;
}
function contextValues(v: unknown, doc: Document, path: string[]) {
  const data = record(v) ? v.context : undefined;
  const entries = Object.fromEntries(contextFields.flatMap((key) => record(data) && Object.hasOwn(data, key) ? [[key, data[key]]] : []));
  return { basic: (data == null || record(data)) && safeContextPath(doc, path), values: entries,
    unsupported: Object.keys(entries).filter((key) => !validContextValue(key, entries[key]) || !safeContextPath(doc, [...path, key])) };
}
const recentDefaults = RecentConversationsSchema.parse({});
const recentFields = Object.keys(recentDefaults);
function validRecentValue(key: string, value: unknown): boolean {
  return recentFields.includes(key) && value !== undefined && RecentConversationsSchema.safeParse({ [key]: value }).success;
}
function values(v: unknown) {
  const data = record(v) ? v : {};
  const recent = data.recentConversations;
  const entries = Object.fromEntries(recentFields.flatMap((key) => record(recent) && Object.hasOwn(recent, key) ? [[key, recent[key]]] : []));
  return {
    ...Object.fromEntries(fields.flatMap((k) => typeof data[k] === "string" ? [[k, data[k] as string]] : [])) as Partial<Record<(typeof fields)[number], string>>,
    recentConversations: { basic: recent == null || record(recent), values: entries,
      unsupported: Object.keys(entries).filter((key) => !validRecentValue(key, entries[key])) },
  };
}
/** Match parsed object/string path identities, as the text patcher does (YAML keys may be numeric). */
function nodeAtStringPath(doc: Document, path: string[]): unknown {
  let node: unknown = doc.contents;
  for (const key of path) {
    if (!isMap(node)) return undefined;
    node = node.items.find((pair) => (isScalar(pair.key) ? String(pair.key.value) : String(pair.key)) === key)?.value;
  }
  return node;
}

const limitSchemas = {
  schedules: HarnessConfigSchema.shape.schedules.unwrap().pick({ maxPerChannel: true, minIntervalMinutes: true }),
  dreams: HarnessConfigSchema.shape.dreams.unwrap().pick({ maxConversations: true, forgetAfterDays: true, keepTranscripts: true }),
};
const scheduleLimitDefaults = limitSchemas.schedules.parse({});
const dreamLimitDefaults = limitSchemas.dreams.parse({});
interface IntegerLimitField {
  range?: { keyStart: number; start: number; end: number; value: number };
  insertion?: { range: [number, number, number]; root: boolean };
  form: { basic: boolean; present: boolean; value?: number; defaultValue: number };
}
const lineStart = (text: string, offset: number) => text.lastIndexOf("\n", offset - 1) + 1;
const blockMap = (node: unknown) => isMap(node) && !node.flow && !node.anchor && !node.tag;
const emptyBlock = (node: unknown) => isScalar(node) && node.value === null && node.source === "" && !node.anchor && !node.tag;
function literalKey(text: string, node: unknown, name: string) {
  if (!isScalar(node) || node.value !== name || node.anchor || node.tag || !node.range) return undefined;
  const [start] = node.range;
  return /^ *$/.test(text.slice(lineStart(text, start), start)) ? start : undefined;
}

function integerLimitFields<K extends string>(text: string, raw: Record<string, unknown>, doc: Document, group: keyof typeof limitSchemas, defaults: Record<K, number>): Record<K, IntegerLimitField> {
  const parentPair = isMap(doc.contents) ? doc.contents.items.find(pair => isScalar(pair.key) && pair.key.value === group) : undefined;
  const parent = parentPair?.value;
  // With a YAML merge, removing an override could reveal a value from the merged mapping.
  const merged = isMap(parent) && parent.items.some(item => isScalar(item.key) && typeof item.key.value === "symbol");
  const safeParent = (doc.contents === null || blockMap(doc.contents) || emptyBlock(doc.contents) && !doc.directives?.docEnd)
    && (parentPair ? literalKey(text, parentPair.key, group) !== undefined && (blockMap(parent) || emptyBlock(parent)) && !merged
      : !Object.hasOwn(raw, group));
  const insertion = isMap(parent) && parent.range ? { range: parent.range, root: false }
    : !parentPair && isMap(doc.contents) && doc.contents.range ? { range: doc.contents.range, root: true } : undefined;
  function field(key: K): IntegerLimitField {
    const present = hasPath(raw, [group, key]);
    const pair = isMap(parent) ? parent.items.find(item => isScalar(item.key) && item.key.value === key) : undefined;
    const keyStart = literalKey(text, pair?.key, key);
    const node = pair?.value;
    // Only splice single-line, untagged literal pairs. Unsupported siblings are independent.
    const range = keyStart !== undefined && isScalar(node) && !node.anchor && !node.tag && typeof node.value === "number" && Number.isFinite(node.value)
      && node.range && lineStart(text, keyStart) === lineStart(text, node.range[1])
      ? { keyStart, start: node.range[0], end: node.range[1], value: node.value } : undefined;
    const basic = safeParent && (present ? !!range : !pair);
    return { range, insertion, form: { basic, present, ...(basic && range ? { value: range.value } : {}), defaultValue: defaults[key] } };
  }
  return Object.fromEntries((Object.keys(defaults) as K[]).map(key => [key, field(key)])) as Record<K, IntegerLimitField>;
}

function patchIntegerLimit(text: string, edit: TextEdit, field: IntegerLimitField): string {
  const { range, insertion } = field;
  if (!range) {
    if (!insertion) return patchText(text, [edit]); // Empty document or an empty parent block.
    // Use the map's range, not a sibling key's prefix: an explicit, tagged or
    // anchored key can have more than indentation before its scalar text.
    const [start, end] = insertion.range;
    const indent = /^ */.exec(text.slice(lineStart(text, start), start))![0];
    const eol = text.includes("\r\n") ? "\r\n" : "\n";
    const lead = text[end - 1] === "\n" ? "" : eol;
    const block = insertion.root ? `${indent}${edit.path[0]}:${eol}${indent}  ` : indent;
    const tail = end < text.length || text.endsWith("\n") ? eol : "";
    return text.slice(0, end) + lead + block + `${edit.path[1]}: ${edit.value}` + tail + text.slice(end);
  }
  if (!edit.remove) return text.slice(0, range.start) + String(edit.value) + text.slice(range.end);
  // Keep an inline comment as a standalone comment when its override is removed.
  const newline = text.indexOf("\n", range.end);
  const afterLine = newline === -1 ? text.length : newline + 1;
  const comment = /^[ \t]*(#[^\n]*\n?)$/.exec(text.slice(range.end, afterLine))?.[1];
  const start = lineStart(text, range.keyStart);
  return text.slice(0, start) + (comment === undefined ? "" : text.slice(start, range.keyStart) + comment) + text.slice(afterLine);
}

function rootMessageValue(v: unknown, doc: Document, path: string[]) {
  const present = record(v) && Object.hasOwn(v, "respondToRootMessages");
  const value = present ? v.respondToRootMessages : undefined;
  return { basic: (!present || typeof value === "boolean") && safeContextPath(doc, path),
    ...(present ? { value } : {}) };
}

const compactionDefault = DefaultsSchema.parse({}).compaction.backgroundFraction;
const validCompactionFraction = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value > 0 && value < 1;
/** Block mappings only: a flow edit would reserialize siblings and their references/comments. */
function compactionValue(raw: Record<string, unknown>, doc: Document) {
  const path = ["defaults", "compaction", "backgroundFraction"];
  const present = hasPath(raw, path);
  const value = record(raw.defaults) && record(raw.defaults.compaction) ? raw.defaults.compaction.backgroundFraction : undefined;
  let basic = true;
  for (let depth = 0; depth <= path.length; depth++) {
    const node = nodeAtStringPath(doc, path.slice(0, depth));
    if (isAlias(node) || isNode(node) && (node.anchor || node.tag)) basic = false;
    if (depth < path.length && node !== undefined && node !== null
      && !(isScalar(node) && node.value === null && node.source === "") && !(isMap(node) && !node.flow)) basic = false;
    if (isMap(node) && depth < path.length) {
      const key = node.items.find((pair) => isScalar(pair.key) && String(pair.key.value) === path[depth])?.key;
      if (isNode(key) && (key.anchor || key.tag)) basic = false;
    }
  }
  return { basic: basic && (!present || typeof value === "number" && Number.isFinite(value)), present,
    ...(present ? { value } : {}), defaultFraction: compactionDefault };
}

/** Inspection does not require a valid schema, so an operator can fix invalid settings in either mode. */
function inspectConfigDraft(text: string) {
  const raw: unknown = parseYaml(text) ?? {};
  if (!record(raw)) throw new OperatorConfigError(422, "The YAML root must be a mapping.");
  if (raw.channels != null && !record(raw.channels)) throw new OperatorConfigError(422, "channels must be a mapping; fix it in raw YAML.");
  if (raw.connectors != null && !record(raw.connectors)) throw new OperatorConfigError(422, "connectors must be a mapping; fix it in raw YAML.");
  const doc = parseDocument(text);
  const scheduleLimits = integerLimitFields(text, raw, doc, "schedules", scheduleLimitDefaults);
  const dreamLimits = integerLimitFields(text, raw, doc, "dreams", dreamLimitDefaults);
  const form = {
    dreams: { maxConversations: dreamLimits.maxConversations.form, forgetAfterDays: dreamLimits.forgetAfterDays.form, keepTranscripts: dreamLimits.keepTranscripts.form },
    connectors: Object.entries(record(raw.connectors) ? raw.connectors : {}).map(([key, value]) => {
      const data = record(value) ? value : {};
      const node = nodeAtStringPath(doc, ["connectors", key]);
      const fragment = new Document();
      fragment.contents = isNode(node) ? node.clone() as Document["contents"] : fragment.createNode(value);
      const strings = (v: unknown): v is Record<string, string> => record(v) && Object.values(v).every((x) => typeof x === "string");
      const args = Array.isArray(data.args) && data.args.every((x) => typeof x === "string") ? data.args as string[] : undefined;
      return { key, yaml: fragment.toString({ verifyAliasOrder: false }), transport: typeof data.transport === "string" ? data.transport : "",
        command: typeof data.command === "string" ? data.command : "", url: typeof data.url === "string" ? data.url : "",
        args: args ?? [], env: strings(data.env) ? data.env : {}, headers: strings(data.headers) ? data.headers : {},
        basic: (data.transport === "stdio" && typeof data.command === "string" && (data.args === undefined || !!args) && (data.env === undefined || strings(data.env)))
          || (data.transport === "http" && typeof data.url === "string" && (data.headers === undefined || strings(data.headers))),
      };
    }),
    schedules: (() => {
      const parent = nodeAtStringPath(doc, ["schedules"]);
      const zone = nodeAtStringPath(doc, ["schedules", "timezone"]);
      const present = hasPath(raw, ["schedules", "timezone"]);
      const value = record(raw.schedules) ? raw.schedules.timezone : undefined;
      // Flow edits rewrite siblings; anchors/aliases and references need explicit operator intent.
      const basic = (doc.contents === null || isMap(doc.contents) && !doc.contents.flow)
        && (parent === undefined || isScalar(parent) && parent.value === null && parent.source === "" && !parent.anchor
          || isMap(parent) && !parent.flow && !parent.anchor)
        && (!present || isScalar(zone) && !zone.anchor && typeof value === "string" && !value.includes("${"));
      return { basic, present, ...(typeof value === "string" ? { timezone: value } : {}), defaultTimezone: "UTC",
        limits: { maxPerChannel: scheduleLimits.maxPerChannel.form, minIntervalMinutes: scheduleLimits.minIntervalMinutes.form } };
    })(),
    contextDefaults,
    recentConversationDefaults: recentDefaults,
    defaults: { ...values(raw.defaults), context: contextValues(raw.defaults, doc, ["defaults", "context"]), compaction: compactionValue(raw, doc) },
    channels: Object.entries(record(raw.channels) ? raw.channels : {}).map(([key, value]) => ({ key, ...values(value),
      respondToRootMessages: rootMessageValue(value, doc, ["channels", key, "respondToRootMessages"]),
      context: contextValues(value, doc, ["channels", key, "context"]) })),
  };
  return { raw, limits: { schedules: scheduleLimits, dreams: dreamLimits }, form };
}

export function inspectOperatorConfig(text: string) { return inspectConfigDraft(text).form; }

/** Raw fragments are only allowed for one connector; all other form edits remain field-scoped. */
export interface OperatorEdit extends TextEdit { yaml?: string; create?: boolean }
function patchConnectorYaml(text: string, path: string[], yaml: string): string {
  // Reuse the text patcher's key quoting, flow-map handling and alias protection, then insert
  // the original fragment text rather than serialising its values (which would discard comments).
  const marker = "connector_" + randomUUID().replaceAll("-", "");
  const staged = patchText(text, [{ path, value: marker }]);
  const node = nodeAtStringPath(parseDocument(staged), path);
  if (!isScalar(node) || node.value !== marker || !node.range) {
    throw new OperatorConfigError(422, "Cannot locate the connector YAML in this draft; edit it in full-config raw YAML instead.");
  }
  const start = staged.lastIndexOf("\n", node.range[0]) + 1;
  const end = staged.indexOf("\n", node.range[1]);
  const prefix = staged.slice(start, node.range[0]).trimEnd();
  const indent = " ".repeat(prefix.length - prefix.trimStart().length + 2);
  const eol = staged.includes("\r\n") ? "\r\n" : "\n";
  const body = yaml.replace(/\r\n/g, "\n").split("\n").map((line) => line ? indent + line : "").join(eol);
  const suffix = staged.slice(end < 0 ? staged.length : end - (eol === "\r\n" ? 1 : 0));
  return staged.slice(0, start) + prefix + eol + body + (body.endsWith(eol) && suffix.startsWith(eol) ? suffix.slice(eol.length) : suffix);
}

/** Patch only the form subset, prove aliases did not alter another setting, and leave all other text alone. */
export function patchOperatorConfig(text: string, edits: OperatorEdit[]): string {
  let patched = text;
  for (const edit of edits) {
    const { raw, limits, form } = inspectConfigDraft(patched);
    const p = edit.path;
    const [group, limitKey] = p;
    const limitGroup = p.length === 2 && (group === "schedules" || group === "dreams") ? group : undefined;
    const groupFields: Partial<Record<string, IntegerLimitField>> | undefined = limitGroup ? limits[limitGroup] : undefined;
    const limit = limitKey !== undefined && groupFields && Object.hasOwn(groupFields, limitKey) ? groupFields[limitKey] : undefined;
    const connector = form.connectors.find((c) => c.key === p[1]);
    const entry = p.length === 2 && p[0] === "connectors";
    if (edit.create && (!entry || !p[1]?.trim() || connector)) throw new OperatorConfigError(400, "A new connector needs a non-empty, unique name.");
    let expected: TextEdit = edit;
    let next: string;
    if (edit.yaml !== undefined) {
      if (!entry || edit.remove || edit.value !== undefined) throw new OperatorConfigError(400, "Raw YAML must replace a single connector definition.");
      const value: unknown = parseYaml(edit.yaml);
      if (!record(value)) throw new OperatorConfigError(422, "Connector YAML must be a mapping (transport and its settings).");
      if (!connector && !edit.create) throw new OperatorConfigError(400, "Connector no longer exists.");
      expected = { path: p, value };
      next = patchConnectorYaml(patched, p, edit.yaml);
    } else {
      const timezonePath = p.length === 2 && p[0] === "schedules" && p[1] === "timezone";
      if (timezonePath) {
        if (edit.remove && !hasPath(raw, p)) continue;
        if (!form.schedules.basic) throw new OperatorConfigError(422, "schedules.timezone uses a reference, alias, or unsupported YAML shape. Edit schedules explicitly in Raw YAML (use a block mapping with a literal timezone for Basic settings).");
        if (!edit.remove && !validTimezone(edit.value)) throw new OperatorConfigError(422, "schedules.timezone requires a non-empty timezone accepted by the runtime, such as UTC or Australia/Sydney.");
      }
      if (limitGroup && limitKey !== undefined && limit) {
        const name = `${limitGroup}.${limitKey}`;
        if (edit.remove && !limit.form.present && (limit.form.basic || limitGroup === "schedules")) continue;
        if (!edit.remove && !(typeof edit.value === "number" && limitSchemas[limitGroup].safeParse({ [limitKey]: edit.value }).success)) {
          const nonnegative = name === "dreams.keepTranscripts";
          throw new OperatorConfigError(422, `${name} requires a numeric ${nonnegative ? "non-negative" : "positive"} safe integer (${nonnegative ? 0 : 1} to ${Number.MAX_SAFE_INTEGER}).`);
        }
        if (limit.form.basic) {
          try {
            const draft = patchIntegerLimit(patched, edit, limit);
            if (matchesPatch(patched, draft, edit)) { patched = draft; continue; }
          } catch { /* Fall back to Raw YAML if the textual edit cannot be verified. */ }
        }
        throw new OperatorConfigError(422, `Cannot safely edit ${name} in Basic settings. Use Raw YAML; Basic settings requires a block mapping with literal numbers. The draft is unchanged.`);
      }
      const compactionField = p.length === 3 && p[0] === "defaults" && p[1] === "compaction" && p[2] === "backgroundFraction";
      if (compactionField) {
        if (edit.remove && !hasPath(raw, p)) continue;
        if (!form.defaults.compaction.basic) throw new OperatorConfigError(422, "defaults.compaction.backgroundFraction uses a reference, alias, anchor or unsupported YAML shape. Edit it explicitly in Raw YAML; use block mappings with a literal number for Basic settings.");
        if (!edit.remove && !validCompactionFraction(edit.value)) throw new OperatorConfigError(422, "defaults.compaction.backgroundFraction requires a finite numeric fraction strictly between 0 and 1 (for example 0.5); remove the override to restore the built-in default.");
      }
      const scalar = edit.remove || typeof edit.value === "string";
      const recentPath = p.length === 3 && p[0] === "defaults" && p[1] === "recentConversations"
        || p.length === 4 && p[0] === "channels" && form.channels.some((c) => c.key === p[1]) && p[2] === "recentConversations";
      if (recentPath && recentFields.includes(p.at(-1)!) && !edit.remove && !validRecentValue(p.at(-1)!, edit.value)) {
        throw new OperatorConfigError(422, "recentConversations." + p.at(-1) + " requires " + (p.at(-1) === "enabled" ? "a boolean." : p.at(-1) === "model" ? "a string." : "a positive integer."));
      }
      const contextPath = p.length === 3 && p[0] === "defaults" && p[1] === "context"
        || p.length === 4 && p[0] === "channels" && form.channels.some((c) => c.key === p[1]) && p[2] === "context";
      const contextField = contextPath && contextFields.includes(p.at(-1)!);
      if (contextField) {
        if (!edit.remove && !validContextValue(p.at(-1)!, edit.value)) {
          throw new OperatorConfigError(422, "context." + p.at(-1) + " requires a numeric nonnegative integer (0 disables backfill); unset the field to inherit.");
        }
        const context = p[0] === "defaults" ? form.defaults.context : form.channels.find((c) => c.key === p[1])!.context;
        if (!context.basic || context.unsupported.includes(p.at(-1)!)) {
          throw new OperatorConfigError(422, "This context mapping, reference or YAML alias cannot be edited safely in Basic settings. Edit it explicitly in Raw YAML; the draft is unchanged.");
        }
      }
      const rootMessageField = p.length === 3 && p[0] === "channels" && p[2] === "respondToRootMessages"
        && form.channels.some((c) => c.key === p[1]);
      if (rootMessageField) {
        if (!edit.remove && typeof edit.value !== "boolean") {
          throw new OperatorConfigError(422, "respondToRootMessages requires a boolean; remove the override to use the built-in false default.");
        }
        if (!form.channels.find((c) => c.key === p[1])!.respondToRootMessages.basic) {
          throw new OperatorConfigError(422, "This channel, value, reference or YAML alias cannot be edited safely in Basic settings. Edit it explicitly in Raw YAML; the draft is unchanged.");
        }
      }
      const allowed = timezonePath || compactionField || rootMessageField || contextField || recentPath && recentFields.includes(p.at(-1)!) && (edit.remove || validRecentValue(p.at(-1)!, edit.value))
        || scalar && (p.length === 2 && p[0] === "defaults" && ["model", "thinkingLevel", "preferences"].includes(p[1]!)
        || p.length === 3 && p[0] === "channels" && form.channels.some((c) => c.key === p[1]) && fields.some((field) => field === p[2]))
        || entry && !!connector && edit.remove
        || p[0] === "connectors" && !!connector && (
          p.length === 3 && scalar && (connector.transport === "stdio" && p[2] === "command" || connector.transport === "http" && p[2] === "url")
          || p.length === 3 && connector.transport === "stdio" && p[2] === "args" && (edit.remove || Array.isArray(edit.value) && edit.value.every((v) => typeof v === "string"))
          || p.length === 4 && scalar && (connector.transport === "stdio" && p[2] === "env" || connector.transport === "http" && p[2] === "headers"));
      if (!allowed) throw new OperatorConfigError(400, "That field has no form control; use raw YAML.");
      // Removing a never-persisted form entry must not invent empty parent mappings.
      if (edit.remove && !hasPath(raw, p)) continue;
      try { next = patchText(patched, [edit]); }
      catch (error) {
        if (compactionField) throw new OperatorConfigError(422, "Cannot safely patch defaults.compaction.backgroundFraction; edit it in Raw YAML. The draft is unchanged.");
        if (timezonePath) throw new OperatorConfigError(422, "Cannot safely patch schedules.timezone; edit it in Raw YAML. " + (error instanceof Error ? error.message : "Unsupported YAML shape."));
        throw error;
      }
    }
    if (!matchesPatch(patched, next, expected)) {
      throw new OperatorConfigError(422, "A YAML alias would also change another setting. Edit it explicitly in raw YAML instead.");
    }
    patched = next;
  }
  return patched;
}

function matchesPatch(before: string, after: string, edit: TextEdit): boolean {
  return isDeepStrictEqual(normalizeTree(parseYaml(after)), normalizeTree(expectedTree(before, [edit])));
}

export async function saveOperatorConfig(service: OperatorConfig, text: string, revision: string, remote: string) {
  const realPath = realpathSync(service.configPath);
  // Shares the agent editor's queue, including reload/rollback, to prevent two internal writers racing.
  return serialised(realPath, async () => {
    const original = readFileSync(realPath, "utf8");
    const conflict = () => { throw new OperatorConfigError(409, "The persisted config changed since you loaded it. Copy your draft, reload the persisted config, and reconcile your changes."); };
    if (configRevision(original) !== revision) conflict();
    validateOperatorConfig(text);
    assertWritable(realPath);
    const backup = backUp(realPath, service.dataDir);
    // No await between the final compare and rename. External host edits are checked too.
    if (readFileSync(realPath, "utf8") !== original || realpathSync(service.configPath) !== realPath) conflict();
    replaceAtomically(realPath, text);
    audit(service.dataDir, { event: "operator-config-save", remote, backup, revision: configRevision(text) });
    let reload: ReloadResult;
    try {
      reload = service.reload ? await service.reload() : { applied: false, warnings: ["Restart required: live reload is unavailable."] };
      if (service.reload && !reload.applied) throw new Error(reload.error ?? "reload refused");
    } catch {
      // Never clobber a host edit that landed while reload was running.
      if (readFileSync(realPath, "utf8") !== text || realpathSync(service.configPath) !== realPath) throw new OperatorConfigError(500, "Apply failed and the file changed again during reload. No rollback was attempted; check the persisted config and restart the harness. The draft is retained.");
      try { replaceAtomically(realPath, original); }
      catch { throw new OperatorConfigError(500, "Apply failed and the previous file could not be restored. Check file permissions and restart the harness; the saved config may still be on disk."); }
      audit(service.dataDir, { event: "operator-config-rollback", remote, backup });
      // A throwing reload may have partially applied; try to bring the runtime back to the restored file.
      let restored = false;
      try { restored = (await service.reload?.())?.applied === true; } catch { /* report uncertain runtime below */ }
      throw new OperatorConfigError(500, "Apply/reload failed. The previous file was restored. " + (restored ? "The previous config was reloaded." : "Runtime state is uncertain; restart the harness.") + " Your draft is retained.");
    }
    return { ok: true, saved: true, backup, applied: reload.applied, revision: configRevision(text), warnings: reload.warnings.map((warning) => safeConfigMessage(text, warning)) };
  });
}
