import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual, promisify } from 'node:util';
import { gzip, gunzip } from 'node:zlib';
import { tr } from '../shared/i18n.js';
import { HttpError } from './storage.js';

// Only the index is read by the file browser, notebook polling and slider restore.
// The immutable history snapshot owns both files. No path comes from the index.
export const DESIGN_INLINE_BYTES = 2 * 1024 * 1024;
export const DESIGN_MAX_BYTES = 64 * 1024 * 1024;
// Incompressible DEFLATE streams may be slightly larger than the input.
export const DESIGN_STORED_BYTES = DESIGN_MAX_BYTES + 65536;
export const DESIGN_ARCHIVE_FILE = 'studio-design.json.gz';
const compress = promisify(gzip);
const expand = promisify(gunzip);
const digest = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');

const summaryKeys = ['source_sha256', 'design_status', 'trim', 'engine', 'parameters',
  'id', 'source', 'sourceHash', 'revision', 'createdAt', 'artifacts', 'executable',
  'template', 'schema_version', 'notebook_sha256', 'geometry_kind', 'volume_mm3',
  'parameter_overrides', 'saved_parameter_overrides', 'cells', 'timings'];

function summary(manifest: Record<string, unknown>) {
  return Object.fromEntries(summaryKeys.filter(key => Object.hasOwn(manifest, key)).map(key => [key, manifest[key]]));
}

function retainedFields(capture: Record<string, unknown> | undefined) {
  return Object.keys(capture ?? {}).filter(key => key !== 'parameters' ||
    (Array.isArray(capture?.parameters) && capture.parameters.length > 0));
}

export async function storePublication(directory: string, encoded: string, notebook = false): Promise<Buffer> {
  const full = Buffer.from(encoded);
  if (full.length <= DESIGN_INLINE_BYTES) return full;
  if (full.length > DESIGN_MAX_BYTES) throw new HttpError(413, tr('构建记录过大', 'Build record is too large'));
  const publication = JSON.parse(encoded);
  const manifest = notebook ? publication.manifest : publication;
  const bytes = notebook ? Buffer.from(JSON.stringify(manifest)) : full;
  const compressed = await compress(bytes, {level: 3});
  const design_archive = {version: 1, encoding: 'gzip', sha256: digest(compressed),
    bytes: bytes.length, stored_bytes: compressed.length,
    ...(manifest.trim && {retained: retainedFields(manifest.design_capture)})};
  const index = {...summary(manifest), design_archive};
  const result = Buffer.from(JSON.stringify(notebook ? {...publication, manifest: index} : index));
  if (result.length > DESIGN_INLINE_BYTES)
    throw new HttpError(413, tr('构建索引过大', 'Build index is too large'));
  // Script builds use a private staging directory. Notebook builds have a unique output directory.
  await fs.writeFile(path.join(directory, DESIGN_ARCHIVE_FILE), compressed, {mode: 0o600, flag: 'wx'});
  return result;
}

export class InvalidDesignArchive extends Error {
  constructor() { super(tr('建模历史缺失或校验失败，请重新构建', 'Modeling history is missing or damaged. Rebuild the model.')); }
}

type ReadFile = (name: string) => Promise<Buffer>;
export class StaleDesignArchive extends Error {}

// A notebook has two indices. Reuse a decoded document only within the same
// export, for an identical index from the same immutable revision reader.
type Opened = {archive: string; read: ReadFile; index: unknown; full: Buffer; manifest: Record<string, unknown>};

/** Resolve the archive only from the caller's own frozen revision or local workspace. */
export async function readDesignManifest(bytes: Buffer, archive: string, read: ReadFile, notebook = false): Promise<Buffer> {
  const document = await openDesignManifest(bytes, archive, read, notebook);
  return notebook && document.opened ? Buffer.from(JSON.stringify(document.data)) : document.bytes;
}

export async function openDesignManifest(bytes: Buffer, archive: string, read: ReadFile, notebook = false,
  expectedStep?: string, previous?: Opened) {
  if (bytes.length > DESIGN_INLINE_BYTES) throw new InvalidDesignArchive();
  const publication = JSON.parse(bytes.toString('utf8'));
  const index = notebook ? publication?.manifest : publication;
  if (expectedStep && index?.source_sha256 !== expectedStep) throw new StaleDesignArchive();
  if (!index || !Object.hasOwn(index, 'design_archive')) return {bytes, data: publication};
  if (previous && previous.read === read && previous.archive === archive && isDeepStrictEqual(previous.index, index)) {
    const data = notebook ? {...publication, manifest: previous.manifest} : previous.manifest;
    return {bytes: previous.full, data, opened: previous};
  }
  const {design_archive: ref, ...metadata} = index;
  if (ref?.version !== 1 || ref.encoding !== 'gzip' || typeof ref.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(ref.sha256)
    || Object.keys(ref).some(key => !['version','encoding','sha256','bytes','stored_bytes','retained'].includes(key))
    || !Number.isSafeInteger(ref.bytes) || ref.bytes < 1 || ref.bytes > DESIGN_MAX_BYTES
    || !Number.isSafeInteger(ref.stored_bytes) || ref.stored_bytes < 1 || ref.stored_bytes > DESIGN_STORED_BYTES)
    throw new InvalidDesignArchive();
  let packed: Buffer;
  try { packed = await read(archive + '/' + DESIGN_ARCHIVE_FILE); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error instanceof HttpError && error.status === 404))
      throw new InvalidDesignArchive();
    throw error;
  }
  if (packed.length !== ref.stored_bytes || digest(packed) !== ref.sha256) throw new InvalidDesignArchive();
  let full: Buffer;
  try { full = await expand(packed, {maxOutputLength: ref.bytes}); }
  catch { throw new InvalidDesignArchive(); }
  if (full.length !== ref.bytes) throw new InvalidDesignArchive();
  const manifest = JSON.parse(full.toString('utf8'));
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || Object.hasOwn(manifest, 'design_archive')
      || !isDeepStrictEqual(summary(manifest), metadata)
      || ('retained' in ref && (!manifest.trim || !Array.isArray(ref.retained) ||
        !isDeepStrictEqual([...ref.retained].sort(), retainedFields(manifest.design_capture).sort()))))
    throw new InvalidDesignArchive();
  const opened: Opened = {archive, read, index, full, manifest};
  return {bytes: full, data: notebook ? {...publication, manifest} : manifest, opened};
}

export type OpenedDesign = Awaited<ReturnType<typeof openDesignManifest>>['opened'];
