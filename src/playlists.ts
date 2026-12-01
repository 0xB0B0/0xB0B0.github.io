import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { XMLParser } from 'fast-xml-parser';
import { logActivity } from './db.js';
import { normalizeForSearch } from './search.js';
import type { PlaylistRecord, PlaylistSourceType, TrackRecord } from './types.js';

function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function buildTrackPathIndex(db: DatabaseSync): Map<string, number> {
  const rows = db.prepare('SELECT id, file_path FROM tracks').all() as Array<{
    id: number;
    file_path: string;
  }>;
  const map = new Map<string, number>();
  for (const row of rows) {
    map.set(normalizePathKey(row.file_path), row.id);
  }
  return map;
}

export function upsertPlaylist(
  db: DatabaseSync,
  name: string,
  sourceType: PlaylistSourceType,
  sourcePath: string | null,
  trackIds: number[]
): PlaylistRecord {
  const cleanName = name.trim() || 'Untitled Playlist';
  const normName = normalizeForSearch(cleanName) || cleanName.toLowerCase();

  db.prepare(
    `INSERT INTO playlists (name, norm_name, source_type, source_path)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(name, source_type) DO UPDATE SET
       norm_name = excluded.norm_name,
       source_path = excluded.source_path`
  ).run(cleanName, normName, sourceType, sourcePath);

  const playlist = db
    .prepare('SELECT * FROM playlists WHERE name = ? AND source_type = ?')
    .get(cleanName, sourceType) as unknown as PlaylistRecord;

  db.prepare('DELETE FROM playlist_tracks WHERE playlist_id = ?').run(playlist.id);

  const insertPt = db.prepare(
    'INSERT OR IGNORE INTO playlist_tracks (playlist_id, track_id, position) VALUES (?, ?, ?)'
  );
  const seen = new Set<number>();
  let pos = 0;
  for (const trackId of trackIds) {
    if (seen.has(trackId)) continue;
    seen.add(trackId);
    insertPt.run(playlist.id, trackId, pos++);
  }

  return { ...playlist, track_count: pos };
}

export function importM3uPlaylist(
  db: DatabaseSync,
  m3uPath: string,
  pathIndex?: Map<string, number>
): PlaylistRecord | null {
  if (!fs.existsSync(m3uPath)) return null;
  const content = fs.readFileSync(m3uPath, 'utf8');
  const lines = content.split(/\r?\n/);
  const baseDir = path.dirname(m3uPath);
  const index = pathIndex ?? buildTrackPathIndex(db);

  let playlistName = path.basename(m3uPath, path.extname(m3uPath));
  const matchedTrackIds: number[] = [];

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#PLAYLIST:')) {
      const explicit = line.slice('#PLAYLIST:'.length).trim();
      if (explicit) playlistName = explicit;
      continue;
    }
    if (line.startsWith('#')) continue;

    let candidatePath = line;
    if (candidatePath.startsWith('file://')) {
      candidatePath = decodeFileUrl(candidatePath);
    }
    const resolved = path.isAbsolute(candidatePath)
      ? path.resolve(candidatePath)
      : path.resolve(baseDir, candidatePath);

    const trackId = index.get(normalizePathKey(resolved));
    if (trackId !== undefined) {
      matchedTrackIds.push(trackId);
    }
  }

  return upsertPlaylist(db, playlistName, 'm3u', m3uPath, matchedTrackIds);
}

function decodeFileUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    let p = decodeURIComponent(url.pathname);
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) {
      p = p.slice(1);
    }
    return path.normalize(p);
  } catch {
    return rawUrl.replace(/^file:\/\/(localhost)?\//i, '');
  }
}

type OrderedXmlNode = Record<string, unknown>;

function getTagName(node: OrderedXmlNode): string | null {
  for (const key of Object.keys(node)) {
    if (key !== ':@' && key !== '#text') return key;
  }
  return null;
}

function getTextValue(children: unknown): string {
  if (!Array.isArray(children)) return '';
  return children
    .map((c) => {
      if (typeof c === 'object' && c !== null && '#text' in c) {
        return String((c as Record<string, unknown>)['#text'] ?? '');
      }
      return '';
    })
    .join('');
}

function parsePlistValue(node: OrderedXmlNode): unknown {
  const tag = getTagName(node);
  if (!tag) return null;
  const children = node[tag];

  switch (tag) {
    case 'dict': {
      const result: Record<string, unknown> = {};
      if (!Array.isArray(children)) return result;
      let currentKey: string | null = null;
      for (const child of children as OrderedXmlNode[]) {
        const childTag = getTagName(child);
        if (!childTag) continue;
        if (childTag === 'key') {
          currentKey = getTextValue(child.key);
        } else if (currentKey !== null) {
          result[currentKey] = parsePlistValue(child);
          currentKey = null;
        }
      }
      return result;
    }
    case 'array': {
      if (!Array.isArray(children)) return [];
      const arr: unknown[] = [];
      for (const child of children as OrderedXmlNode[]) {
        const childTag = getTagName(child);
        if (!childTag) continue;
        arr.push(parsePlistValue(child));
      }
      return arr;
    }
    case 'string':
    case 'date':
    case 'data':
      return getTextValue(children);
    case 'integer':
    case 'real':
      return Number(getTextValue(children));
    case 'true':
      return true;
    case 'false':
      return false;
    default:
      return null;
  }
}

const SYSTEM_ITUNES_PLAYLISTS = new Set([
  'master',
  'library',
  'music',
  'movies',
  'tv shows',
  'podcasts',
  'audiobooks',
  'downloaded',
  'genius',
]);

export function importItunesXml(
  db: DatabaseSync,
  xmlPath: string
): { imported: number; playlists: PlaylistRecord[] } {
  if (!xmlPath || !fs.existsSync(xmlPath)) {
    throw new Error(`iTunes Library XML file not found: ${xmlPath}`);
  }

  const xmlText = fs.readFileSync(xmlPath, 'utf8');
  const parser = new XMLParser({
    preserveOrder: true,
    ignoreAttributes: true,
    trimValues: false,
  });
  const parsed = parser.parse(xmlText) as OrderedXmlNode[];

  let rootDict: Record<string, unknown> | null = null;
  for (const node of parsed) {
    if ('plist' in node && Array.isArray(node.plist)) {
      for (const child of node.plist as OrderedXmlNode[]) {
        if ('dict' in child) {
          rootDict = parsePlistValue(child) as Record<string, unknown>;
          break;
        }
      }
    }
  }

  if (!rootDict) {
    throw new Error('Invalid iTunes Library XML: missing plist root dict');
  }

  const rawTracks = (rootDict['Tracks'] ?? {}) as Record<string, Record<string, unknown>>;
  const rawPlaylists = (rootDict['Playlists'] ?? []) as Array<Record<string, unknown>>;

  const pathIndex = buildTrackPathIndex(db);
  const allTracks = db
    .prepare('SELECT id, norm_artist, norm_title FROM tracks')
    .all() as Array<Pick<TrackRecord, 'id' | 'norm_artist' | 'norm_title'>>;

  const metaIndex = new Map<string, number>();
  for (const t of allTracks) {
    metaIndex.set(`${t.norm_artist}::${t.norm_title}`, t.id);
  }

  const itunesIdToLocalId = new Map<string, number>();
  for (const [idKey, info] of Object.entries(rawTracks)) {
    const loc = typeof info['Location'] === 'string' ? info['Location'] : '';
    let localId: number | undefined;

    if (loc) {
      const decoded = decodeFileUrl(loc);
      localId = pathIndex.get(normalizePathKey(decoded));
    }

    if (localId === undefined) {
      const name = typeof info['Name'] === 'string' ? normalizeForSearch(info['Name']) : '';
      const artist =
        typeof info['Artist'] === 'string' ? normalizeForSearch(info['Artist']) : '';
      if (name && artist) {
        localId = metaIndex.get(`${artist}::${name}`);
      }
    }

    if (localId !== undefined) {
      itunesIdToLocalId.set(String(idKey), localId);
    }
  }

  const importedPlaylists: PlaylistRecord[] = [];
  for (const pl of rawPlaylists) {
    const name = typeof pl['Name'] === 'string' ? pl['Name'].trim() : '';
    if (!name) continue;
    if (pl['Master'] === true || SYSTEM_ITUNES_PLAYLISTS.has(name.toLowerCase())) {
      continue;
    }

    const items = Array.isArray(pl['Playlist Items'])
      ? (pl['Playlist Items'] as Array<Record<string, unknown>>)
      : [];

    const trackIds: number[] = [];
    for (const item of items) {
      const tid = item['Track ID'];
      if (tid !== undefined && tid !== null) {
        const localId = itunesIdToLocalId.get(String(tid));
        if (localId !== undefined) trackIds.push(localId);
      }
    }

    const record = upsertPlaylist(db, name, 'itunes', xmlPath, trackIds);
    importedPlaylists.push(record);
  }

  logActivity(
    db,
    'info',
    'playlists',
    `Imported ${importedPlaylists.length} playlist(s) from iTunes XML`
  );

  return { imported: importedPlaylists.length, playlists: importedPlaylists };
}

export function listPlaylists(db: DatabaseSync): PlaylistRecord[] {
  return db
    .prepare(
      `SELECT p.id, p.name, p.norm_name, p.source_type, p.source_path,
              COUNT(pt.track_id) AS track_count
       FROM playlists p
       LEFT JOIN playlist_tracks pt ON pt.playlist_id = p.id
       GROUP BY p.id
       ORDER BY p.name COLLATE NOCASE ASC`
    )
    .all() as unknown as PlaylistRecord[];
}

export function getPlaylistWithTracks(
  db: DatabaseSync,
  playlistId: number
): { playlist: PlaylistRecord; tracks: TrackRecord[] } | null {
  const playlist = db
    .prepare('SELECT * FROM playlists WHERE id = ?')
    .get(playlistId) as unknown as PlaylistRecord | undefined;
  if (!playlist) return null;

  const tracks = db
    .prepare(
      `SELECT t.* FROM playlist_tracks pt
       JOIN tracks t ON t.id = pt.track_id
       WHERE pt.playlist_id = ?
       ORDER BY pt.position ASC`
    )
    .all(playlistId) as unknown as TrackRecord[];

  return { playlist: { ...playlist, track_count: tracks.length }, tracks };
}
