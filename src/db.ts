import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { appEvents } from './events.js';
import type { ActivityLogRecord, AppSettings } from './types.js';

export interface AppPaths {
  dataDir: string;
  dbPath: string;
  artworkDir: string;
}

export function resolveAppPaths(customDataDir?: string): AppPaths {
  const dataDir = path.resolve(
    customDataDir || process.env.LOCALTUNE_DATA_DIR || path.join(process.cwd(), 'data')
  );
  const artworkDir = path.join(dataDir, 'artwork');
  const dbPath = path.join(dataDir, 'library.db');
  return { dataDir, dbPath, artworkDir };
}

export function openDatabase(customDataDir?: string): { db: DatabaseSync; paths: AppPaths } {
  const paths = resolveAppPaths(customDataDir);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  fs.mkdirSync(paths.artworkDir, { recursive: true });

  const db = new DatabaseSync(paths.dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      path TEXT UNIQUE NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      added_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS tracks (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      file_path TEXT UNIQUE NOT NULL,
      folder_id INTEGER REFERENCES folders(id) ON DELETE CASCADE,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      album TEXT NOT NULL,
      album_artist TEXT NOT NULL,
      genre TEXT NOT NULL,
      year INTEGER,
      track_number INTEGER,
      duration_sec REAL NOT NULL DEFAULT 0,
      bitrate INTEGER,
      codec TEXT,
      mime_type TEXT,
      file_size INTEGER NOT NULL,
      mtime_ms INTEGER NOT NULL,
      art_hash TEXT,
      norm_title TEXT NOT NULL,
      norm_artist TEXT NOT NULL,
      norm_album TEXT NOT NULL,
      norm_genre TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_tracks_norm_title ON tracks(norm_title);
    CREATE INDEX IF NOT EXISTS idx_tracks_norm_artist ON tracks(norm_artist);
    CREATE INDEX IF NOT EXISTS idx_tracks_norm_album ON tracks(norm_album);
    CREATE INDEX IF NOT EXISTS idx_tracks_norm_genre ON tracks(norm_genre);
    CREATE INDEX IF NOT EXISTS idx_tracks_folder_id ON tracks(folder_id);

    CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
      title,
      artist,
      album,
      album_artist,
      genre,
      content='tracks',
      content_rowid='id'
    );

    CREATE TRIGGER IF NOT EXISTS tracks_ai AFTER INSERT ON tracks BEGIN
      INSERT INTO tracks_fts(rowid, title, artist, album, album_artist, genre)
      VALUES (new.id, new.title, new.artist, new.album, new.album_artist, new.genre);
    END;

    CREATE TRIGGER IF NOT EXISTS tracks_ad AFTER DELETE ON tracks BEGIN
      INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album, album_artist, genre)
      VALUES ('delete', old.id, old.title, old.artist, old.album, old.album_artist, old.genre);
    END;

    CREATE TRIGGER IF NOT EXISTS tracks_au AFTER UPDATE ON tracks BEGIN
      INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album, album_artist, genre)
      VALUES ('delete', old.id, old.title, old.artist, old.album, old.album_artist, old.genre);
      INSERT INTO tracks_fts(rowid, title, artist, album, album_artist, genre)
      VALUES (new.id, new.title, new.artist, new.album, new.album_artist, new.genre);
    END;

    CREATE TABLE IF NOT EXISTS playlists (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      norm_name TEXT NOT NULL,
      source_type TEXT NOT NULL,
      source_path TEXT,
      UNIQUE(name, source_type)
    );

    CREATE INDEX IF NOT EXISTS idx_playlists_norm_name ON playlists(norm_name);

    CREATE TABLE IF NOT EXISTS playlist_tracks (
      playlist_id INTEGER NOT NULL REFERENCES playlists(id) ON DELETE CASCADE,
      track_id INTEGER NOT NULL REFERENCES tracks(id) ON DELETE CASCADE,
      position INTEGER NOT NULL,
      PRIMARY KEY (playlist_id, position)
    );

    CREATE TABLE IF NOT EXISTS playback_state (
      device_id TEXT PRIMARY KEY,
      queue_json TEXT NOT NULL,
      current_index INTEGER NOT NULL,
      offset_ms INTEGER NOT NULL DEFAULT 0,
      shuffle INTEGER NOT NULL DEFAULT 0,
      loop_mode TEXT NOT NULL DEFAULT 'off',
      status TEXT NOT NULL DEFAULT 'IDLE',
      current_token TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS activity_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      level TEXT NOT NULL,
      category TEXT NOT NULL,
      message TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
  `);

  ensureDefaultSettings(db);
  return { db, paths };
}

function ensureDefaultSettings(db: DatabaseSync): void {
  const defaults: Record<string, string> = {
    port: process.env.PORT || '52050',
    publicBaseUrl: process.env.LOCALTUNE_PUBLIC_URL || '',
    invocationName: 'local tune',
    allowedSkillId: '',
    verifyAlexaSignature: 'true',
    hmacSecret: crypto.randomBytes(32).toString('hex'),
    autoWatch: 'true',
    itunesXmlPath: '',
    transcodeBitrate: '192k',
    theme: 'system',
    defaultShuffle: 'false',
    defaultLoopMode: 'off',
  };

  const insertStmt = db.prepare(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)'
  );
  for (const [key, value] of Object.entries(defaults)) {
    insertStmt.run(key, value);
  }
}

export function getSettings(db: DatabaseSync): AppSettings {
  const rows = db.prepare('SELECT key, value FROM settings').all() as Array<{
    key: string;
    value: string;
  }>;
  const map: Record<string, string> = {};
  for (const row of rows) {
    map[row.key] = row.value;
  }
  return {
    port: map.port ?? '52050',
    publicBaseUrl: map.publicBaseUrl ?? '',
    invocationName: map.invocationName ?? 'local tune',
    allowedSkillId: map.allowedSkillId ?? '',
    verifyAlexaSignature: map.verifyAlexaSignature ?? 'true',
    hmacSecret: map.hmacSecret ?? '',
    autoWatch: map.autoWatch ?? 'true',
    itunesXmlPath: map.itunesXmlPath ?? '',
    transcodeBitrate: map.transcodeBitrate ?? '192k',
    theme: map.theme ?? 'system',
    defaultShuffle: map.defaultShuffle ?? 'false',
    defaultLoopMode: map.defaultLoopMode ?? 'off',
  };
}

export function updateSettings(
  db: DatabaseSync,
  updates: Partial<Omit<AppSettings, 'hmacSecret'>>
): AppSettings {
  const allowedKeys: Array<keyof Omit<AppSettings, 'hmacSecret'>> = [
    'port',
    'publicBaseUrl',
    'invocationName',
    'allowedSkillId',
    'verifyAlexaSignature',
    'autoWatch',
    'itunesXmlPath',
    'transcodeBitrate',
    'theme',
    'defaultShuffle',
    'defaultLoopMode',
  ];

  const stmt = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value'
  );

  for (const key of allowedKeys) {
    const val = updates[key];
    if (val !== undefined) {
      let clean = String(val).trim();
      if (key === 'publicBaseUrl') {
        clean = clean.replace(/\/+$/, '');
      }
      stmt.run(key, clean);
    }
  }
  return getSettings(db);
}

export function logActivity(
  db: DatabaseSync,
  level: 'info' | 'warn' | 'error',
  category: string,
  message: string
): ActivityLogRecord {
  const createdAt = new Date().toISOString();
  const res = db
    .prepare(
      'INSERT INTO activity_logs (level, category, message, created_at) VALUES (?, ?, ?, ?)'
    )
    .run(level, category, message, createdAt);

  // Prune older than latest 500 entries
  db.exec(`
    DELETE FROM activity_logs
    WHERE id NOT IN (
      SELECT id FROM activity_logs ORDER BY id DESC LIMIT 500
    )
  `);

  const entry: ActivityLogRecord = {
    id: Number(res.lastInsertRowid),
    level,
    category,
    message,
    created_at: createdAt,
  };
  appEvents.emit('log', entry);
  return entry;
}

export function getRecentLogs(db: DatabaseSync, limit = 100): ActivityLogRecord[] {
  return db
    .prepare(
      'SELECT id, level, category, message, created_at FROM activity_logs ORDER BY id DESC LIMIT ?'
    )
    .all(limit) as unknown as ActivityLogRecord[];
}
