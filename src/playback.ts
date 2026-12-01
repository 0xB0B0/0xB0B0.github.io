import type { DatabaseSync } from 'node:sqlite';
import { getSettings } from './db.js';
import { appEvents } from './events.js';
import type {
  LoopMode,
  PlaybackStateRecord,
  PlaybackStatus,
  TrackRecord,
} from './types.js';

export interface StoredQueue {
  version: number;
  trackIds: number[];
  originalOrder: number[];
}

export interface PlaybackSnapshot {
  deviceId: string;
  trackIds: number[];
  currentIndex: number;
  currentTrack: TrackRecord | null;
  offsetMs: number;
  shuffle: boolean;
  loopMode: LoopMode;
  status: PlaybackStatus;
  currentToken: string | null;
  updatedAt: string;
}

function shuffleArray(arr: number[]): number[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

export function makeTrackToken(trackId: number, version: number, index: number): string {
  return `track:${trackId}:${version}:${index}`;
}

export function parseTrackToken(
  token: string | undefined | null
): { trackId: number; version: number; index: number } | null {
  if (!token) return null;
  const parts = token.split(':');
  if (parts.length !== 4 || parts[0] !== 'track') return null;
  const trackId = Number.parseInt(parts[1], 10);
  const version = Number.parseInt(parts[2], 10);
  const index = Number.parseInt(parts[3], 10);
  if (!Number.isFinite(trackId) || !Number.isFinite(version) || !Number.isFinite(index)) {
    return null;
  }
  return { trackId, version, index };
}

function parseQueueJson(raw: string): StoredQueue {
  try {
    const parsed = JSON.parse(raw) as Partial<StoredQueue>;
    const trackIds = Array.isArray(parsed.trackIds)
      ? parsed.trackIds.filter((n) => Number.isFinite(n))
      : [];
    const originalOrder = Array.isArray(parsed.originalOrder)
      ? parsed.originalOrder.filter((n) => Number.isFinite(n))
      : [...trackIds];
    return {
      version: typeof parsed.version === 'number' ? parsed.version : Date.now(),
      trackIds,
      originalOrder,
    };
  } catch {
    return { version: Date.now(), trackIds: [], originalOrder: [] };
  }
}

function getTrackById(db: DatabaseSync, trackId: number | undefined): TrackRecord | null {
  if (trackId === undefined) return null;
  const row = db
    .prepare('SELECT * FROM tracks WHERE id = ?')
    .get(trackId) as unknown as TrackRecord | undefined;
  return row ?? null;
}

export class PlaybackEngine {
  constructor(private readonly db: DatabaseSync) {}

  private getRawState(deviceId: string): PlaybackStateRecord | null {
    const row = this.db
      .prepare('SELECT * FROM playback_state WHERE device_id = ?')
      .get(deviceId) as unknown as PlaybackStateRecord | undefined;
    return row ?? null;
  }

  private emitUpdate(deviceId: string): void {
    const snap = this.getSnapshot(deviceId);
    appEvents.emit('playback:update', snap);
  }

  getSnapshot(deviceId: string): PlaybackSnapshot {
    const row = this.getRawState(deviceId);
    if (!row) {
      return {
        deviceId,
        trackIds: [],
        currentIndex: 0,
        currentTrack: null,
        offsetMs: 0,
        shuffle: false,
        loopMode: 'off',
        status: 'IDLE',
        currentToken: null,
        updatedAt: new Date().toISOString(),
      };
    }

    const queue = parseQueueJson(row.queue_json);
    const trackId = queue.trackIds[row.current_index];
    const currentTrack = getTrackById(this.db, trackId);

    return {
      deviceId: row.device_id,
      trackIds: queue.trackIds,
      currentIndex: row.current_index,
      currentTrack,
      offsetMs: row.offset_ms,
      shuffle: row.shuffle === 1,
      loopMode: row.loop_mode,
      status: row.status,
      currentToken: row.current_token,
      updatedAt: row.updated_at,
    };
  }

  getLatestActiveSnapshot(): PlaybackSnapshot | null {
    const row = this.db
      .prepare('SELECT device_id FROM playback_state ORDER BY updated_at DESC LIMIT 1')
      .get() as { device_id: string } | undefined;
    if (!row) return null;
    return this.getSnapshot(row.device_id);
  }

  listSnapshots(): PlaybackSnapshot[] {
    const rows = this.db
      .prepare('SELECT device_id FROM playback_state ORDER BY updated_at DESC')
      .all() as Array<{ device_id: string }>;
    return rows.map((r) => this.getSnapshot(r.device_id));
  }

  startQueue(
    deviceId: string,
    trackIds: number[],
    options: { shuffle?: boolean; loopMode?: LoopMode } = {}
  ): { track: TrackRecord; token: string; offsetMs: number } | null {
    if (trackIds.length === 0) return null;

    const existing = this.getRawState(deviceId);
    const settings = getSettings(this.db);
    const defaultLoop: LoopMode =
      settings.defaultLoopMode === 'all' || settings.defaultLoopMode === 'one'
        ? settings.defaultLoopMode
        : 'off';

    const shuffle =
      options.shuffle !== undefined
        ? options.shuffle
        : existing
        ? existing.shuffle === 1
        : settings.defaultShuffle === 'true';
    const loopMode: LoopMode =
      options.loopMode !== undefined
        ? options.loopMode
        : existing
        ? existing.loop_mode
        : defaultLoop;

    const originalOrder = [...trackIds];
    const orderedIds = shuffle ? shuffleArray(trackIds) : [...trackIds];
    const version = Date.now();
    const firstId = orderedIds[0];
    const track = getTrackById(this.db, firstId);
    if (!track) return null;

    const token = makeTrackToken(track.id, version, 0);
    const queueJson = JSON.stringify({
      version,
      trackIds: orderedIds,
      originalOrder,
    } satisfies StoredQueue);

    this.db
      .prepare(
        `INSERT INTO playback_state (
          device_id, queue_json, current_index, offset_ms, shuffle, loop_mode, status, current_token, updated_at
        ) VALUES (?, ?, 0, 0, ?, ?, 'PLAYING', ?, ?)
        ON CONFLICT(device_id) DO UPDATE SET
          queue_json = excluded.queue_json,
          current_index = excluded.current_index,
          offset_ms = excluded.offset_ms,
          shuffle = excluded.shuffle,
          loop_mode = excluded.loop_mode,
          status = excluded.status,
          current_token = excluded.current_token,
          updated_at = excluded.updated_at`
      )
      .run(
        deviceId,
        queueJson,
        shuffle ? 1 : 0,
        loopMode,
        token,
        new Date().toISOString()
      );

    this.emitUpdate(deviceId);
    return { track, token, offsetMs: 0 };
  }

  getCurrent(
    deviceId: string
  ): { track: TrackRecord; token: string; offsetMs: number; status: PlaybackStatus } | null {
    const row = this.getRawState(deviceId);
    if (!row) return null;
    const queue = parseQueueJson(row.queue_json);
    const trackId = queue.trackIds[row.current_index];
    const track = getTrackById(this.db, trackId);
    if (!track) return null;
    const token =
      row.current_token || makeTrackToken(track.id, queue.version, row.current_index);
    return { track, token, offsetMs: row.offset_ms, status: row.status };
  }

  getNextTrack(
    deviceId: string,
    advance: boolean,
    fromToken?: string
  ): { track: TrackRecord; token: string; expectedPreviousToken: string | null } | null {
    const row = this.getRawState(deviceId);
    if (!row) return null;
    const queue = parseQueueJson(row.queue_json);
    if (queue.trackIds.length === 0) return null;

    let baseIndex = row.current_index;
    const parsedFrom = parseTrackToken(fromToken);
    if (parsedFrom && parsedFrom.version === queue.version) {
      baseIndex = parsedFrom.index;
    }

    let nextIndex: number;
    if (row.loop_mode === 'one' && !advance) {
      nextIndex = baseIndex;
    } else if (baseIndex + 1 < queue.trackIds.length) {
      nextIndex = baseIndex + 1;
    } else if (row.loop_mode === 'all') {
      nextIndex = 0;
    } else {
      return null;
    }

    const nextTrackId = queue.trackIds[nextIndex];
    const track = getTrackById(this.db, nextTrackId);
    if (!track) return null;

    const nextToken = makeTrackToken(track.id, queue.version, nextIndex);
    const expectedPreviousToken =
      fromToken ||
      row.current_token ||
      makeTrackToken(queue.trackIds[baseIndex], queue.version, baseIndex);

    if (advance) {
      this.db
        .prepare(
          `UPDATE playback_state
           SET current_index = ?, offset_ms = 0, status = 'PLAYING', current_token = ?, updated_at = ?
           WHERE device_id = ?`
        )
        .run(nextIndex, nextToken, new Date().toISOString(), deviceId);
      this.emitUpdate(deviceId);
    }

    return { track, token: nextToken, expectedPreviousToken };
  }

  getPreviousTrack(deviceId: string): { track: TrackRecord; token: string } | null {
    const row = this.getRawState(deviceId);
    if (!row) return null;
    const queue = parseQueueJson(row.queue_json);
    if (queue.trackIds.length === 0) return null;

    let prevIndex = row.current_index - 1;
    if (prevIndex < 0) {
      prevIndex = row.loop_mode === 'all' ? queue.trackIds.length - 1 : 0;
    }

    const prevTrackId = queue.trackIds[prevIndex];
    const track = getTrackById(this.db, prevTrackId);
    if (!track) return null;

    const token = makeTrackToken(track.id, queue.version, prevIndex);
    this.db
      .prepare(
        `UPDATE playback_state
         SET current_index = ?, offset_ms = 0, status = 'PLAYING', current_token = ?, updated_at = ?
         WHERE device_id = ?`
      )
      .run(prevIndex, token, new Date().toISOString(), deviceId);

    this.emitUpdate(deviceId);
    return { track, token };
  }

  syncStartedToken(deviceId: string, token: string | undefined, offsetMs = 0): void {
    const row = this.getRawState(deviceId);
    if (!row) return;
    const queue = parseQueueJson(row.queue_json);
    const parsed = parseTrackToken(token);
    const nextIndex =
      parsed && parsed.version === queue.version ? parsed.index : row.current_index;

    this.db
      .prepare(
        `UPDATE playback_state
         SET current_index = ?, offset_ms = ?, status = 'PLAYING', current_token = COALESCE(?, current_token), updated_at = ?
         WHERE device_id = ?`
      )
      .run(nextIndex, offsetMs, token ?? null, new Date().toISOString(), deviceId);
    this.emitUpdate(deviceId);
  }

  setOffsetAndStatus(
    deviceId: string,
    offsetMs: number,
    status: PlaybackStatus,
    token?: string
  ): void {
    const row = this.getRawState(deviceId);
    if (!row) return;
    const queue = parseQueueJson(row.queue_json);
    const parsed = parseTrackToken(token);
    const indexToSave =
      parsed && parsed.version === queue.version ? parsed.index : row.current_index;

    this.db
      .prepare(
        `UPDATE playback_state
         SET current_index = ?, offset_ms = ?, status = ?, updated_at = ?
         WHERE device_id = ?`
      )
      .run(
        indexToSave,
        Math.max(0, Math.trunc(offsetMs)),
        status,
        new Date().toISOString(),
        deviceId
      );
    this.emitUpdate(deviceId);
  }

  setStatus(deviceId: string, status: PlaybackStatus): void {
    this.db
      .prepare('UPDATE playback_state SET status = ?, updated_at = ? WHERE device_id = ?')
      .run(status, new Date().toISOString(), deviceId);
    this.emitUpdate(deviceId);
  }

  setShuffle(deviceId: string, enabled: boolean): void {
    const row = this.getRawState(deviceId);
    if (!row) {
      const settings = getSettings(this.db);
      const defaultLoop: LoopMode =
        settings.defaultLoopMode === 'all' || settings.defaultLoopMode === 'one'
          ? settings.defaultLoopMode
          : 'off';
      this.db
        .prepare(
          `INSERT INTO playback_state (device_id, queue_json, current_index, offset_ms, shuffle, loop_mode, status, current_token, updated_at)
           VALUES (?, '{"version":1,"trackIds":[],"originalOrder":[]}', 0, 0, ?, ?, 'IDLE', NULL, ?)`
        )
        .run(deviceId, enabled ? 1 : 0, defaultLoop, new Date().toISOString());
      this.emitUpdate(deviceId);
      return;
    }

    const queue = parseQueueJson(row.queue_json);
    const currentId = queue.trackIds[row.current_index];

    let newOrder: number[];
    let newIndex = 0;

    if (enabled) {
      const rest = queue.originalOrder.filter((id) => id !== currentId);
      const shuffledRest = shuffleArray(rest);
      newOrder = currentId !== undefined ? [currentId, ...shuffledRest] : shuffledRest;
      newIndex = 0;
    } else {
      newOrder = [...queue.originalOrder];
      newIndex = currentId !== undefined ? Math.max(0, newOrder.indexOf(currentId)) : 0;
    }

    const newVersion = Date.now();
    const newToken =
      newOrder[newIndex] !== undefined
        ? makeTrackToken(newOrder[newIndex], newVersion, newIndex)
        : row.current_token;

    this.db
      .prepare(
        `UPDATE playback_state
         SET queue_json = ?, current_index = ?, shuffle = ?, current_token = ?, updated_at = ?
         WHERE device_id = ?`
      )
      .run(
        JSON.stringify({
          version: newVersion,
          trackIds: newOrder,
          originalOrder: queue.originalOrder,
        } satisfies StoredQueue),
        newIndex,
        enabled ? 1 : 0,
        newToken,
        new Date().toISOString(),
        deviceId
      );
    this.emitUpdate(deviceId);
  }

  setShuffleAll(enabled: boolean): void {
    const rows = this.db
      .prepare('SELECT device_id FROM playback_state')
      .all() as Array<{ device_id: string }>;
    for (const row of rows) {
      this.setShuffle(row.device_id, enabled);
    }
  }

  setLoopMode(deviceId: string, mode: LoopMode): void {
    const row = this.getRawState(deviceId);
    if (!row) {
      const defaultShuffle = getSettings(this.db).defaultShuffle === 'true' ? 1 : 0;
      this.db
        .prepare(
          `INSERT INTO playback_state (device_id, queue_json, current_index, offset_ms, shuffle, loop_mode, status, current_token, updated_at)
           VALUES (?, '{"version":1,"trackIds":[],"originalOrder":[]}', 0, 0, ?, ?, 'IDLE', NULL, ?)`
        )
        .run(deviceId, defaultShuffle, mode, new Date().toISOString());
    } else {
      this.db
        .prepare('UPDATE playback_state SET loop_mode = ?, updated_at = ? WHERE device_id = ?')
        .run(mode, new Date().toISOString(), deviceId);
    }
    this.emitUpdate(deviceId);
  }

  setLoopModeAll(mode: LoopMode): void {
    const rows = this.db
      .prepare('SELECT device_id FROM playback_state')
      .all() as Array<{ device_id: string }>;
    for (const row of rows) {
      this.setLoopMode(row.device_id, mode);
    }
  }

  clear(deviceId: string): void {
    this.db.prepare('DELETE FROM playback_state WHERE device_id = ?').run(deviceId);
    this.emitUpdate(deviceId);
  }
}
