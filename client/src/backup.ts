// Personal backups: a JSON file with every live record, and importing one back.
import type { Store } from "./store.ts";
import type { Rec, RecordType } from "./types.ts";
import { fitsSize, isPlainObject, isValidId, normaliseRecord, tooDeep } from "./schema.ts";
import { toDateStr, todayStr } from "./dates.ts";

const NOT_A_BACKUP = "That file isn't a Horizon backup.";
const NOUN: Record<RecordType, string> = { task: "action", project: "project", folder: "folder", tag: "tag", goal: "goal" };

/**
 * Writes records as the app sees them (known fields normalised), so every export imports again. Fields this version
 * doesn't know are kept: a newer version wrote them, and a restore must give them back.
 */
export function exportData(store: Store, now = new Date()): string {
  const today = toDateStr(now);
  const records = [...store.records.values()]
    .filter(r => !r.deleted)
    .map(r => normaliseRecord(r, today))
    .filter((r): r is Rec => !!r)
    .map(({ id, type, data }) => ({ id, type, data }));
  return JSON.stringify({ app: "horizon", version: 1, exportedAt: now.toISOString(), records }, null, 1);
}

/**
 * Writes every record in the backup as a fresh edit, so the backup's version wins on every device.
 * Records not in the backup are left alone. Validates the whole file before changing anything; records are
 * stored normalised (missing fields filled in; fields this version doesn't know kept as they are). The file is refused
 * if a record is damaged beyond that or would change an existing item's type. Records the sync server would refuse
 * (bad id, too large once normalised, nested too deeply) are skipped, and counted.
 */
export function importData(store: Store, text: string): { imported: number; skipped: number } {
  let file: unknown;
  try { file = JSON.parse(text); } catch { throw new Error(NOT_A_BACKUP); }
  const f = file as { app?: unknown; version?: unknown; records?: unknown };
  if (f?.app !== "horizon" || !Array.isArray(f.records)) throw new Error(NOT_A_BACKUP);
  if (f.version !== 1) throw new Error(`${NOT_A_BACKUP} It was made by a newer version of the app.`);
  const today = todayStr();
  const types = new Map<string, RecordType>([...store.records.values()].map(r => [r.id, r.type]));
  const records: Rec[] = [];
  let skipped = 0;
  for (const raw of f.records as unknown[]) {
    if (!isPlainObject(raw)) throw new Error(`${NOT_A_BACKUP} Some of its records are damaged.`);
    if (tooDeep(raw.data)) { skipped++; continue; }
    const r = normaliseRecord({ ...raw, deleted: false }, today);
    if (!r) throw new Error(`${NOT_A_BACKUP} Some of its records are damaged.`);
    const data = r.data as Record<string, unknown>;
    // Checked after normalising, which fills in missing fields: the stored data is what must fit.
    if (!isValidId(r.id) || tooDeep(data) || !fitsSize(data)) { skipped++; continue; }
    const had = types.get(r.id);
    if (had && had !== r.type) {
      const label = (r.type === "task" ? (data.title as string) : (data.name as string)) || r.id;
      throw new Error(`This backup can't be imported: its ${NOUN[r.type]} "${label}" has the id of ${NOUN[had] === "action" ? "an" : "a"} ` +
        `${NOUN[had]} here (${r.id}), and importing it would replace that ${NOUN[had]}. Nothing was imported.`);
    }
    types.set(r.id, r.type);
    records.push({ ...r, data });
  }
  for (const r of records) store.put({ id: r.id, type: r.type, data: r.data, deleted: false });
  return { imported: records.length, skipped };
}
