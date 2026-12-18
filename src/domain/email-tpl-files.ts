// Attachments of e-mail templates (Configuration → Email Templates). Optional: a template may have none.
// Uploading stores the file and returns its details; saving the template lists the files it carries; every e-mail made
// from the template (individual, bulk or automated) sends them. Table: migrations/0020_email_template_files.sql.
import { HttpError } from '../types';
import { nowIso } from '../lib/db';
import type { MailAttachment } from '../integrations/smtp';

export const TPL_FILE_MAX = 5 * 1024 * 1024; // bytes per file
export const TPL_FILES_MAX = 5; // files per template
export const TPL_FILES_TOTAL = 10 * 1024 * 1024; // bytes per template (an e-mail grows by a third when encoded)
const PART = 1_000_000;
/** Allowed files, by extension; the type is decided here, never taken from the browser. */
export const TPL_FILE_TYPES: Record<string, string> = {
  pdf: 'application/pdf',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  doc: 'application/msword',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  csv: 'text/csv',
  txt: 'text/plain',
};
export interface TplFile {
  id: string;
  name: string;
  type: string;
  size: number;
}
const ID_RE = /^ETF-[0-9a-f]{16}$/;
const bad = (message: string) => new HttpError(422, message, { field: 'file' });

export async function saveTplFile(db: D1Database, by: string, rawName: string, bytes: ArrayBuffer): Promise<TplFile> {
  const name = String(rawName || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120)
    .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_');
  const ext = (name.match(/\.([a-z0-9]{1,5})$/i)?.[1] || '').toLowerCase();
  const type = TPL_FILE_TYPES[ext];
  if (!name || !type)
    throw bad('Allowed: PDF, photos (JPG, PNG, GIF, WEBP), Word, Excel, PowerPoint, CSV and text files');
  if (!bytes.byteLength) throw bad('The file is empty');
  if (bytes.byteLength > TPL_FILE_MAX) throw bad(`Attachments can be at most ${TPL_FILE_MAX / 1024 / 1024} MB each`);
  const id = 'ETF-' + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
  const stmts: D1PreparedStatement[] = [
    db
      .prepare('INSERT INTO email_tpl_files (id, name, type, size, by, at) VALUES (?,?,?,?,?,?)')
      .bind(id, name, type, bytes.byteLength, by, nowIso()),
  ];
  for (let n = 0, o = 0; o < bytes.byteLength; n++, o += PART)
    stmts.push(
      db
        .prepare('INSERT INTO email_tpl_file_parts (file, n, data) VALUES (?,?,?)')
        .bind(id, n, bytes.slice(o, o + PART)),
    );
  await db.batch(stmts);
  return { id, name, type, size: bytes.byteLength };
}

async function metaOf(db: D1Database, ids: string[]): Promise<Map<string, TplFile>> {
  const ok = ids.filter((x) => ID_RE.test(x));
  if (!ok.length) return new Map();
  const rows =
    (
      await db
        .prepare(`SELECT id, name, type, size FROM email_tpl_files WHERE id IN (${ok.map(() => '?').join(',')})`)
        .bind(...ok)
        .all<TplFile>()
    ).results || [];
  return new Map(rows.map((r) => [r.id, { id: r.id, name: r.name, type: r.type, size: Number(r.size) }]));
}

/** Replaces each template's file list with the stored details; a problem message when a file is unknown or too much. */
export async function checkTplFiles(db: D1Database, tpls: any[]): Promise<string | null> {
  const ids = tpls.flatMap((t) => (Array.isArray(t.files) ? t.files.map((f: any) => String(f?.id ?? f)) : []));
  const meta = await metaOf(db, ids);
  for (const t of tpls) {
    const list = Array.isArray(t.files) ? [...new Set<string>(t.files.map((f: any) => String(f?.id ?? f)))] : [];
    const where = `E-mail template "${t.n}"`;
    if (list.length > TPL_FILES_MAX) return `${where}: at most ${TPL_FILES_MAX} attachments`;
    const files = list.map((id) => meta.get(id));
    if (files.some((f) => !f)) return `${where}: an attachment was not found – add it again`;
    if (files.reduce((s, f) => s + f!.size, 0) > TPL_FILES_TOTAL)
      return `${where}: attachments can be at most ${TPL_FILES_TOTAL / 1024 / 1024} MB together`;
    if (files.length) t.files = files;
    else delete t.files;
  }
  return null;
}

/** The file with its bytes, or null. */
export async function readTplFile(db: D1Database, id: string) {
  if (!ID_RE.test(id)) return null;
  const f = (await metaOf(db, [id])).get(id);
  if (!f) return null;
  const rows =
    (
      await db
        .prepare('SELECT data FROM email_tpl_file_parts WHERE file=? ORDER BY n')
        .bind(id)
        .all<{ data: ArrayBuffer | number[] }>()
    ).results || [];
  const parts = rows.map((r) => new Uint8Array(r.data as ArrayBuffer));
  const bytes = new Uint8Array(parts.reduce((s, p) => s + p.length, 0));
  let o = 0;
  for (const p of parts) {
    bytes.set(p, o);
    o += p.length;
  }
  return bytes.length === f.size ? { ...f, bytes } : null;
}

/** Attachments for an e-mail; files removed since the e-mail was queued are left out and named in `missing`. */
export async function tplAttachments(db: D1Database, files: TplFile[] | undefined) {
  const attachments: MailAttachment[] = [],
    missing: string[] = [];
  for (const f of files || []) {
    const r = await readTplFile(db, f.id);
    if (r) attachments.push({ filename: r.name, contentType: r.type, content: r.bytes });
    else missing.push(f.name);
  }
  return { attachments, missing };
}

/** The attachments of the template an e-mail is made from: only the id, name and size travel with the e-mail. */
export const tplFilesOf = (t: { files?: TplFile[] } | null | undefined): TplFile[] | undefined =>
  t?.files?.length ? t.files.map((f) => ({ id: f.id, name: f.name, type: f.type, size: f.size })) : undefined;
