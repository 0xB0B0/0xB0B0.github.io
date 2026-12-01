import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { parseFile } from 'music-metadata';
import type { AppPaths } from './db.js';
import { getSettings, logActivity } from './db.js';
import { appEvents } from './events.js';
import { importItunesXml, importM3uPlaylist } from './playlists.js';
import { normalizeForSearch } from './search.js';
import type { FolderRecord, ScanProgress } from './types.js';

export const SUPPORTED_AUDIO_EXTS = new Set([
  '.mp3',
  '.m4a',
  '.aac',
  '.flac',
  '.ogg',
  '.opus',
  '.wav',
  '.wma',
]);

const PLAYLIST_EXTS = new Set(['.m3u', '.m3u8']);

let currentScanStatus: ScanProgress = {
  scanning: false,
  processed: 0,
  total: 0,
  added: 0,
  updated: 0,
  removed: 0,
};

export function getScanStatus(): ScanProgress {
  return { ...currentScanStatus };
}

function guessMimeType(ext: string): string {
  switch (ext.toLowerCase()) {
    case '.mp3':
      return 'audio/mpeg';
    case '.m4a':
    case '.aac':
      return 'audio/mp4';
    case '.flac':
      return 'audio/flac';
    case '.ogg':
      return 'audio/ogg';
    case '.opus':
      return 'audio/opus';
    case '.wav':
      return 'audio/wav';
    case '.wma':
      return 'audio/x-ms-wma';
    default:
      return 'application/octet-stream';
  }
}

function parseFilenameFallback(filePath: string): {
  title: string;
  artist: string;
  album: string;
  trackNumber: number | null;
} {
  const stem = path.basename(filePath, path.extname(filePath)).trim();
  const parentDir = path.basename(path.dirname(filePath)) || 'Unknown Album';
  const grandParentDir = path.basename(path.dirname(path.dirname(filePath))) || 'Unknown Artist';

  let trackNumber: number | null = null;
  let working = stem;
  const numMatch = working.match(/^(\d{1,3})\s*[-._)]\s*(.+)$/);
  if (numMatch) {
    trackNumber = Number.parseInt(numMatch[1], 10);
    working = numMatch[2].trim();
  }

  const parts = working.split(/\s+-\s+/);
  if (parts.length >= 2) {
    return {
      artist: parts[0].trim() || grandParentDir,
      title: parts.slice(1).join(' - ').trim() || working,
      album: parentDir,
      trackNumber,
    };
  }

  return {
    title: working || stem,
    artist: grandParentDir,
    album: parentDir,
    trackNumber,
  };
}

function artExtensionFromMime(mime?: string): string {
  if (!mime) return '.jpg';
  const m = mime.toLowerCase();
  if (m.includes('png')) return '.png';
  if (m.includes('webp')) return '.webp';
  if (m.includes('gif')) return '.gif';
  return '.jpg';
}

function saveArtworkIfPresent(
  artworkDir: string,
  picture?: { data: Uint8Array; format?: string }
): string | null {
  if (!picture || !picture.data || picture.data.length === 0) return null;
  const hash = crypto.createHash('sha256').update(picture.data).digest('hex').slice(0, 32);
  const ext = artExtensionFromMime(picture.format);
  const artFileName = `${hash}${ext}`;
  const target = path.join(artworkDir, artFileName);
  if (!fs.existsSync(target)) {
    fs.writeFileSync(target, picture.data);
  }
  return artFileName;
}

function walkDirectory(
  rootDir: string,
  audioFiles: Array<{ filePath: string; folderId: number }>,
  m3uFiles: string[],
  folderId: number
): void {
  if (!fs.existsSync(rootDir)) return;
  const stack = [rootDir];

  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (entry.name.startsWith('.') || entry.name === '$RECYCLE.BIN' || entry.name === 'System Volume Information') {
        continue;
      }
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (SUPPORTED_AUDIO_EXTS.has(ext)) {
          audioFiles.push({ filePath: path.resolve(fullPath), folderId });
        } else if (PLAYLIST_EXTS.has(ext)) {
          m3uFiles.push(path.resolve(fullPath));
        }
      }
    }
  }
}

export async function upsertSingleTrack(
  db: DatabaseSync,
  paths: AppPaths,
  filePath: string,
  folderId: number | null
): Promise<'added' | 'updated' | 'skipped'> {
  const resolved = path.resolve(filePath);
  const stat = fs.statSync(resolved);
  const fileSize = stat.size;
  const mtimeMs = Math.trunc(stat.mtimeMs);

  const existing = db
    .prepare('SELECT id, file_size, mtime_ms, art_hash FROM tracks WHERE file_path = ?')
    .get(resolved) as
    | { id: number; file_size: number; mtime_ms: number; art_hash: string | null }
    | undefined;

  if (existing && existing.file_size === fileSize && existing.mtime_ms === mtimeMs) {
    return 'skipped';
  }

  const ext = path.extname(resolved).toLowerCase();
  const fallback = parseFilenameFallback(resolved);
  let title = fallback.title;
  let artist = fallback.artist;
  let album = fallback.album;
  let albumArtist = artist;
  let genre = '';
  let year: number | null = null;
  let trackNumber: number | null = fallback.trackNumber;
  let durationSec = 0;
  let bitrate: number | null = null;
  let codec: string | null = ext.replace('.', '').toUpperCase();
  let artHash: string | null = existing?.art_hash ?? null;

  try {
    const metadata = await parseFile(resolved, { duration: true, skipCovers: false });
    const c = metadata.common;
    const f = metadata.format;
    if (c.title?.trim()) title = c.title.trim();
    const parsedArtist = c.getArtist()?.trim() || c.artist?.trim();
    if (parsedArtist) artist = parsedArtist;
    if (c.album?.trim()) album = c.album.trim();
    albumArtist = c.albumArtist?.trim() || artist;
    if (Array.isArray(c.genres) && c.genres.length > 0 && c.genres[0]?.trim()) {
      genre = c.genres[0].trim();
    }
    if (typeof c.year === 'number') year = c.year;
    if (typeof c.trackNumber === 'number' && c.trackNumber > 0) trackNumber = c.trackNumber;
    if (typeof f.duration === 'number' && Number.isFinite(f.duration)) {
      durationSec = Math.round(f.duration * 100) / 100;
    }
    if (typeof f.bitrate === 'number' && Number.isFinite(f.bitrate)) {
      bitrate = Math.round(f.bitrate);
    }
    if (f.codec) codec = f.codec;
    if (c.picture && c.picture.length > 0) {
      artHash = saveArtworkIfPresent(paths.artworkDir, c.picture[0]);
    }
  } catch (err) {
    logActivity(
      db,
      'warn',
      'scanner',
      `Metadata parse warning for ${path.basename(resolved)}: ${(err as Error).message}`
    );
  }

  const normTitle = normalizeForSearch(title) || title.toLowerCase();
  const normArtist = normalizeForSearch(artist) || artist.toLowerCase();
  const normAlbum = normalizeForSearch(album) || album.toLowerCase();
  const normGenre = normalizeForSearch(genre);
  const mimeType = guessMimeType(ext);
  const updatedAt = new Date().toISOString();

  db.prepare(
    `INSERT INTO tracks (
      file_path, folder_id, title, artist, album, album_artist, genre, year, track_number,
      duration_sec, bitrate, codec, mime_type, file_size, mtime_ms, art_hash,
      norm_title, norm_artist, norm_album, norm_genre, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(file_path) DO UPDATE SET
      folder_id = excluded.folder_id,
      title = excluded.title,
      artist = excluded.artist,
      album = excluded.album,
      album_artist = excluded.album_artist,
      genre = excluded.genre,
      year = excluded.year,
      track_number = excluded.track_number,
      duration_sec = excluded.duration_sec,
      bitrate = excluded.bitrate,
      codec = excluded.codec,
      mime_type = excluded.mime_type,
      file_size = excluded.file_size,
      mtime_ms = excluded.mtime_ms,
      art_hash = COALESCE(excluded.art_hash, tracks.art_hash),
      norm_title = excluded.norm_title,
      norm_artist = excluded.norm_artist,
      norm_album = excluded.norm_album,
      norm_genre = excluded.norm_genre,
      updated_at = excluded.updated_at`
  ).run(
    resolved,
    folderId,
    title,
    artist,
    album,
    albumArtist,
    genre,
    year,
    trackNumber,
    durationSec,
    bitrate,
    codec,
    mimeType,
    fileSize,
    mtimeMs,
    artHash,
    normTitle,
    normArtist,
    normAlbum,
    normGenre,
    updatedAt
  );

  return existing ? 'updated' : 'added';
}

export function removeTrackByPath(db: DatabaseSync, filePath: string): boolean {
  const resolved = path.resolve(filePath);
  const res = db.prepare('DELETE FROM tracks WHERE file_path = ?').run(resolved);
  return res.changes > 0;
}

export async function scanLibrary(
  db: DatabaseSync,
  paths: AppPaths
): Promise<ScanProgress> {
  if (currentScanStatus.scanning) {
    return getScanStatus();
  }

  const folders = db
    .prepare('SELECT id, path, enabled, added_at FROM folders WHERE enabled = 1')
    .all() as unknown as FolderRecord[];

  const discoveredAudio: Array<{ filePath: string; folderId: number }> = [];
  const discoveredM3u: string[] = [];

  for (const folder of folders) {
    walkDirectory(folder.path, discoveredAudio, discoveredM3u, folder.id);
  }

  currentScanStatus = {
    scanning: true,
    processed: 0,
    total: discoveredAudio.length,
    added: 0,
    updated: 0,
    removed: 0,
  };
  appEvents.emit('scan:start', getScanStatus());

  try {
    const seenPaths = new Set<string>();
    for (const item of discoveredAudio) {
      seenPaths.add(item.filePath);
      currentScanStatus.currentFile = path.basename(item.filePath);
      try {
        const result = await upsertSingleTrack(db, paths, item.filePath, item.folderId);
        if (result === 'added') currentScanStatus.added++;
        else if (result === 'updated') currentScanStatus.updated++;
      } catch (err) {
        logActivity(
          db,
          'error',
          'scanner',
          `Failed scanning ${item.filePath}: ${(err as Error).message}`
        );
      }
      currentScanStatus.processed++;
      if (
        currentScanStatus.processed % 10 === 0 ||
        currentScanStatus.processed === currentScanStatus.total
      ) {
        appEvents.emit('scan:progress', getScanStatus());
      }
    }

    // Prune tracks that no longer exist or whose folder is no longer enabled
    const existingRows = db
      .prepare('SELECT id, file_path FROM tracks')
      .all() as Array<{ id: number; file_path: string }>;
    const deleteStmt = db.prepare('DELETE FROM tracks WHERE id = ?');
    for (const row of existingRows) {
      if (!seenPaths.has(path.resolve(row.file_path))) {
        deleteStmt.run(row.id);
        currentScanStatus.removed++;
      }
    }

    // Import M3U playlists
    for (const m3uPath of discoveredM3u) {
      try {
        importM3uPlaylist(db, m3uPath);
      } catch (err) {
        logActivity(
          db,
          'warn',
          'playlists',
          `Failed importing M3U ${m3uPath}: ${(err as Error).message}`
        );
      }
    }

    // Optional iTunes XML
    const settings = getSettings(db);
    if (settings.itunesXmlPath && fs.existsSync(settings.itunesXmlPath)) {
      try {
        importItunesXml(db, settings.itunesXmlPath);
      } catch (err) {
        logActivity(
          db,
          'warn',
          'playlists',
          `Failed importing iTunes XML: ${(err as Error).message}`
        );
      }
    }

    logActivity(
      db,
      'info',
      'scanner',
      `Scan finished: ${currentScanStatus.total} checked (${currentScanStatus.added} added, ${currentScanStatus.updated} updated, ${currentScanStatus.removed} removed)`
    );
  } finally {
    currentScanStatus.scanning = false;
    currentScanStatus.currentFile = undefined;
    appEvents.emit('scan:complete', getScanStatus());
  }

  return getScanStatus();
}
