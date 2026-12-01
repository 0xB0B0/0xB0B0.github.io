import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import express, { type Router } from 'express';
import { type AlexaEnvelope, handleAlexaRequest } from './alexa/handler.js';
import type { AppPaths } from './db.js';
import { getRecentLogs, getSettings, logActivity, updateSettings } from './db.js';
import { appEvents } from './events.js';
import { PlaybackEngine } from './playback.js';
import {
  getPlaylistWithTracks,
  importItunesXml,
  listPlaylists,
  upsertPlaylist,
} from './playlists.js';
import { getScanStatus, scanLibrary } from './scanner.js';
import { searchLibrary, searchLibraryTrackIds } from './search.js';
import { checkFfmpegAvailable } from './streaming.js';
import type { FolderRecord } from './types.js';
import type { LibraryWatcher } from './watcher.js';

export interface ApiDependencies {
  db: DatabaseSync;
  paths: AppPaths;
  playback: PlaybackEngine;
  watcher: LibraryWatcher;
  getPort: () => number;
}

function parseUtteranceToEnvelope(
  utterance: string,
  deviceId = 'simulator-device'
): AlexaEnvelope {
  const clean = utterance.trim();
  const lower = clean.toLowerCase();

  const makeIntent = (
    name: string,
    slots?: Record<string, { name: string; value: string }>
  ): AlexaEnvelope => ({
    version: '1.0',
    context: {
      System: {
        device: { deviceId },
      },
    },
    request: {
      type: 'IntentRequest',
      timestamp: new Date().toISOString(),
      intent: { name, slots },
    },
  });

  if (!lower || lower === 'launch' || lower === 'open' || lower === 'open local tune') {
    return {
      version: '1.0',
      context: { System: { device: { deviceId } } },
      request: { type: 'LaunchRequest', timestamp: new Date().toISOString() },
    };
  }
  if (/^(what'?s playing|what is playing|what song is this|who sings this)/.test(lower)) {
    return makeIntent('WhatsPlayingIntent');
  }
  if (/^(pause|pause music)$/.test(lower)) return makeIntent('AMAZON.PauseIntent');
  if (/^(resume|continue|unpause)$/.test(lower)) return makeIntent('AMAZON.ResumeIntent');
  if (/^(stop|stop music)$/.test(lower)) return makeIntent('AMAZON.StopIntent');
  if (/^(next|skip|next song|next track)$/.test(lower)) return makeIntent('AMAZON.NextIntent');
  if (/^(previous|back|previous song|last song)$/.test(lower)) {
    return makeIntent('AMAZON.PreviousIntent');
  }
  if (/^(start over|restart)$/.test(lower)) return makeIntent('AMAZON.StartOverIntent');
  if (/^(shuffle on|turn on shuffle)$/.test(lower)) return makeIntent('AMAZON.ShuffleOnIntent');
  if (/^(shuffle off|turn off shuffle)$/.test(lower)) return makeIntent('AMAZON.ShuffleOffIntent');
  if (/^(loop on|repeat on)$/.test(lower)) return makeIntent('AMAZON.LoopOnIntent');
  if (/^(loop off|repeat off)$/.test(lower)) return makeIntent('AMAZON.LoopOffIntent');
  if (/^(help)$/.test(lower)) return makeIntent('AMAZON.HelpIntent');
  if (/^(shuffle my music|play random music|shuffle everything|play my music|surprise me)$/.test(lower)) {
    return makeIntent('PlayRandomIntent');
  }

  const playlistMatch = clean.match(/^(?:play|start)\s+(?:my\s+|the\s+)?playlist\s+(.+)$/i);
  if (playlistMatch) {
    return makeIntent('PlayPlaylistIntent', {
      playlist: { name: 'playlist', value: playlistMatch[1].trim() },
    });
  }

  const artistMatch = clean.match(
    /^(?:play\s+(?:artist|music by|songs by)|listen to)\s+(.+)$/i
  );
  if (artistMatch) {
    return makeIntent('PlayArtistIntent', {
      artist: { name: 'artist', value: artistMatch[1].trim() },
    });
  }

  const albumByMatch = clean.match(
    /^play\s+(?:the\s+)?album\s+(.+?)\s+by\s+(.+)$/i
  );
  if (albumByMatch) {
    return makeIntent('PlayAlbumIntent', {
      album: { name: 'album', value: albumByMatch[1].trim() },
      artist: { name: 'artist', value: albumByMatch[2].trim() },
    });
  }

  const albumMatch = clean.match(/^play\s+(?:the\s+)?album\s+(.+)$/i);
  if (albumMatch) {
    return makeIntent('PlayAlbumIntent', {
      album: { name: 'album', value: albumMatch[1].trim() },
    });
  }

  const genreMatch = clean.match(/^play\s+(?:genre\s+)?([a-zA-Z\s-]+?)\s+music$/i);
  if (genreMatch) {
    return makeIntent('PlayGenreIntent', {
      genre: { name: 'genre', value: genreMatch[1].trim() },
    });
  }
  const explicitGenreMatch = clean.match(/^play\s+genre\s+(.+)$/i);
  if (explicitGenreMatch) {
    return makeIntent('PlayGenreIntent', {
      genre: { name: 'genre', value: explicitGenreMatch[1].trim() },
    });
  }

  const songByMatch = clean.match(
    /^play\s+(?:the\s+song\s+|track\s+)?(.+?)\s+by\s+(.+)$/i
  );
  if (songByMatch) {
    return makeIntent('PlaySongIntent', {
      song: { name: 'song', value: songByMatch[1].trim() },
      artist: { name: 'artist', value: songByMatch[2].trim() },
    });
  }

  const songMatch = clean.match(/^play\s+(?:the\s+song\s+|track\s+)?(.+)$/i);
  if (songMatch) {
    return makeIntent('PlaySongIntent', {
      song: { name: 'song', value: songMatch[1].trim() },
    });
  }

  return makeIntent('AMAZON.FallbackIntent');
}

export function createApiRouter(deps: ApiDependencies): Router {
  const router = express.Router();
  const { db, paths, playback, watcher } = deps;

  router.get('/status', (_req, res) => {
    const counts = db
      .prepare(
        `SELECT
          (SELECT COUNT(*) FROM tracks) AS tracks,
          (SELECT COUNT(DISTINCT artist) FROM tracks WHERE artist != '') AS artists,
          (SELECT COUNT(DISTINCT album) FROM tracks WHERE album != '') AS albums,
          (SELECT COUNT(*) FROM playlists) AS playlists,
          (SELECT COUNT(*) FROM folders WHERE enabled = 1) AS folders`
      )
      .get() as Record<string, number>;

    const settings = getSettings(db);
    const { hmacSecret: _secret, ...safeSettings } = settings;

    res.json({
      counts,
      scan: getScanStatus(),
      playback: playback.getLatestActiveSnapshot(),
      playbackDevices: playback.listSnapshots(),
      ffmpeg: checkFfmpegAvailable(),
      settings: safeSettings,
      port: deps.getPort(),
    });
  });

  router.get('/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const onScanStart = (d: unknown) => send('scan:start', d);
    const onScanProgress = (d: unknown) => send('scan:progress', d);
    const onScanComplete = (d: unknown) => send('scan:complete', d);
    const onPlayback = (d: unknown) => send('playback:update', d);
    const onLibrary = () => send('library:updated', { ts: Date.now() });
    const onLog = (d: unknown) => send('log', d);

    appEvents.on('scan:start', onScanStart);
    appEvents.on('scan:progress', onScanProgress);
    appEvents.on('scan:complete', onScanComplete);
    appEvents.on('playback:update', onPlayback);
    appEvents.on('library:updated', onLibrary);
    appEvents.on('log', onLog);

    const keepAlive = setInterval(() => {
      res.write(': ping\n\n');
    }, 25000);

    req.on('close', () => {
      clearInterval(keepAlive);
      appEvents.off('scan:start', onScanStart);
      appEvents.off('scan:progress', onScanProgress);
      appEvents.off('scan:complete', onScanComplete);
      appEvents.off('playback:update', onPlayback);
      appEvents.off('library:updated', onLibrary);
      appEvents.off('log', onLog);
    });
  });

  // Folders
  router.get('/folders', (_req, res) => {
    const folders = db
      .prepare(
        `SELECT f.*, COUNT(t.id) AS track_count
         FROM folders f
         LEFT JOIN tracks t ON t.folder_id = f.id
         GROUP BY f.id
         ORDER BY f.added_at DESC`
      )
      .all() as unknown as Array<FolderRecord & { track_count: number }>;
    res.json({ folders });
  });

  router.post('/folders', async (req, res) => {
    const rawPath = String(req.body?.path ?? '').trim();
    if (!rawPath) {
      res.status(400).json({ error: 'Folder path is required' });
      return;
    }
    const resolved = path.resolve(rawPath);
    if (!fs.existsSync(resolved) || !fs.statSync(resolved).isDirectory()) {
      res.status(400).json({ error: `Directory does not exist: ${resolved}` });
      return;
    }

    try {
      const info = db
        .prepare('INSERT INTO folders (path, enabled, added_at) VALUES (?, 1, ?)')
        .run(resolved, new Date().toISOString());
      logActivity(db, 'info', 'folders', `Added folder: ${resolved}`);
      await watcher.startOrReload();
      const folder = db
        .prepare('SELECT * FROM folders WHERE id = ?')
        .get(Number(info.lastInsertRowid));
      res.status(201).json({ folder });
    } catch (err) {
      const msg = (err as Error).message;
      if (msg.includes('UNIQUE')) {
        res.status(409).json({ error: 'Folder is already in the library' });
      } else {
        res.status(500).json({ error: msg });
      }
    }
  });

  router.delete('/folders/:id', async (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: 'Invalid folder id' });
      return;
    }
    const existing = db
      .prepare('SELECT path FROM folders WHERE id = ?')
      .get(id) as { path: string } | undefined;
    if (!existing) {
      res.status(404).json({ error: 'Folder not found' });
      return;
    }
    db.prepare('DELETE FROM folders WHERE id = ?').run(id);
    logActivity(db, 'info', 'folders', `Removed folder: ${existing.path}`);
    await watcher.startOrReload();
    appEvents.emit('library:updated');
    res.json({ ok: true });
  });

  // Scanning
  router.post('/scan', (_req, res) => {
    if (getScanStatus().scanning) {
      res.json({ started: false, scan: getScanStatus() });
      return;
    }
    void scanLibrary(db, paths);
    res.json({ started: true, scan: getScanStatus() });
  });

  // Tracks & Facets
  router.get('/tracks', (req, res) => {
    const result = searchLibrary(db, {
      q: typeof req.query.q === 'string' ? req.query.q : undefined,
      artist: typeof req.query.artist === 'string' ? req.query.artist : undefined,
      album: typeof req.query.album === 'string' ? req.query.album : undefined,
      genre: typeof req.query.genre === 'string' ? req.query.genre : undefined,
      limit: req.query.limit ? Number(req.query.limit) : 100,
      offset: req.query.offset ? Number(req.query.offset) : 0,
    });
    res.json(result);
  });

  router.get('/artists', (_req, res) => {
    const artists = db
      .prepare(
        `SELECT artist, COUNT(*) AS track_count
         FROM tracks WHERE artist != ''
         GROUP BY artist ORDER BY artist COLLATE NOCASE ASC`
      )
      .all();
    res.json({ artists });
  });

  router.get('/albums', (_req, res) => {
    const albums = db
      .prepare(
        `SELECT album, artist, MIN(art_hash) AS art_hash, COUNT(*) AS track_count
         FROM tracks WHERE album != ''
         GROUP BY album, artist ORDER BY album COLLATE NOCASE ASC`
      )
      .all();
    res.json({ albums });
  });

  router.get('/genres', (_req, res) => {
    const genres = db
      .prepare(
        `SELECT genre, COUNT(*) AS track_count
         FROM tracks WHERE genre != ''
         GROUP BY genre ORDER BY genre COLLATE NOCASE ASC`
      )
      .all();
    res.json({ genres });
  });

  // Playlists
  router.get('/playlists', (_req, res) => {
    res.json({ playlists: listPlaylists(db) });
  });

  router.get('/playlists/:id', (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: 'Invalid playlist id' });
      return;
    }
    const found = getPlaylistWithTracks(db, id);
    if (!found) {
      res.status(404).json({ error: 'Playlist not found' });
      return;
    }
    res.json(found);
  });

  router.post('/playlists', (req, res) => {
    const name = String(req.body?.name ?? '').trim();
    if (!name) {
      res.status(400).json({ error: 'Playlist name is required' });
      return;
    }

    let trackIds: number[] = [];
    if (req.body?.filter && typeof req.body.filter === 'object') {
      const f = req.body.filter as Record<string, unknown>;
      trackIds = searchLibraryTrackIds(db, {
        q: typeof f.q === 'string' ? f.q : undefined,
        artist: typeof f.artist === 'string' ? f.artist : undefined,
        album: typeof f.album === 'string' ? f.album : undefined,
        genre: typeof f.genre === 'string' ? f.genre : undefined,
      });
      if (trackIds.length === 0) {
        res.status(400).json({ error: 'No tracks matched the current filter' });
        return;
      }
    } else if (Array.isArray(req.body?.trackIds)) {
      trackIds = req.body.trackIds.map(Number).filter(Number.isFinite);
    }

    const playlist = upsertPlaylist(db, name, 'manual', null, trackIds);
    logActivity(
      db,
      'info',
      'playlists',
      `Created playlist "${playlist.name}" (${playlist.track_count ?? trackIds.length} track(s))`
    );
    res.status(201).json({ playlist });
  });

  router.put('/playlists/:id', (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: 'Invalid playlist id' });
      return;
    }
    const existing = getPlaylistWithTracks(db, id);
    if (!existing) {
      res.status(404).json({ error: 'Playlist not found' });
      return;
    }
    const name =
      typeof req.body?.name === 'string' && req.body.name.trim()
        ? req.body.name.trim()
        : existing.playlist.name;
    let trackIds = Array.isArray(req.body?.trackIds)
      ? req.body.trackIds.map(Number).filter(Number.isFinite)
      : existing.tracks.map((t) => t.id);

    if (typeof req.body?.addTrackId === 'number' && Number.isFinite(req.body.addTrackId)) {
      if (!trackIds.includes(req.body.addTrackId)) {
        trackIds = [...trackIds, req.body.addTrackId];
      }
    }

    if (Array.isArray(req.body?.addTrackIds)) {
      const seen = new Set(trackIds);
      for (const rawId of req.body.addTrackIds) {
        const tid = Number(rawId);
        if (Number.isFinite(tid) && !seen.has(tid)) {
          seen.add(tid);
          trackIds.push(tid);
        }
      }
    }

    const updated = upsertPlaylist(
      db,
      name,
      existing.playlist.source_type,
      existing.playlist.source_path,
      trackIds
    );
    res.json({ playlist: updated });
  });

  router.delete('/playlists/:id', (req, res) => {
    const id = Number.parseInt(String(req.params.id), 10);
    if (!Number.isFinite(id)) {
      res.status(400).json({ error: 'Invalid playlist id' });
      return;
    }
    const info = db.prepare('DELETE FROM playlists WHERE id = ?').run(id);
    if (info.changes === 0) {
      res.status(404).json({ error: 'Playlist not found' });
      return;
    }
    res.json({ ok: true });
  });

  router.post('/playlists/import-itunes', (req, res) => {
    const xmlPath = String(
      req.body?.xmlPath ?? getSettings(db).itunesXmlPath ?? ''
    ).trim();
    if (!xmlPath) {
      res.status(400).json({ error: 'iTunes Library XML path is required' });
      return;
    }
    try {
      const result = importItunesXml(db, xmlPath);
      updateSettings(db, { itunesXmlPath: xmlPath });
      res.json(result);
    } catch (err) {
      res.status(400).json({ error: (err as Error).message });
    }
  });

  // Playback Options (Shuffle & Loop)
  router.put('/playback/options', (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const deviceId = typeof body.deviceId === 'string' ? body.deviceId.trim() : '__all__';
    const hasShuffle = typeof body.shuffle === 'boolean';
    const hasLoop = body.loopMode !== undefined;

    if (hasLoop && body.loopMode !== 'off' && body.loopMode !== 'all' && body.loopMode !== 'one') {
      res.status(400).json({ error: "Invalid loopMode. Expected 'off', 'all', or 'one'." });
      return;
    }
    if (!hasShuffle && !hasLoop) {
      res.status(400).json({ error: 'Specify shuffle and/or loopMode to update.' });
      return;
    }

    const loopMode = hasLoop ? (body.loopMode as 'off' | 'all' | 'one') : undefined;
    if (!deviceId || deviceId === '__all__') {
      const settingPatch: { defaultShuffle?: string; defaultLoopMode?: string } = {};
      if (hasShuffle) {
        const enabled = body.shuffle as boolean;
        settingPatch.defaultShuffle = enabled ? 'true' : 'false';
        playback.setShuffleAll(enabled);
      }
      if (loopMode) {
        settingPatch.defaultLoopMode = loopMode;
        playback.setLoopModeAll(loopMode);
      }
      updateSettings(db, settingPatch);
      logActivity(
        db,
        'info',
        'playback',
        `Updated all devices & defaults (${hasShuffle ? `shuffle=${String(body.shuffle)}` : ''}${hasShuffle && loopMode ? ', ' : ''}${loopMode ? `loop=${loopMode}` : ''})`
      );
    } else {
      if (hasShuffle) playback.setShuffle(deviceId, body.shuffle as boolean);
      if (loopMode) playback.setLoopMode(deviceId, loopMode);
      logActivity(
        db,
        'info',
        'playback',
        `Updated device ${deviceId} (${hasShuffle ? `shuffle=${String(body.shuffle)}` : ''}${hasShuffle && loopMode ? ', ' : ''}${loopMode ? `loop=${loopMode}` : ''})`
      );
    }

    const { hmacSecret: _secret, ...safeSettings } = getSettings(db);
    res.json({
      ok: true,
      settings: safeSettings,
      playback: playback.getLatestActiveSnapshot(),
      playbackDevices: playback.listSnapshots(),
    });
  });

  // Settings
  router.get('/settings', (_req, res) => {
    const { hmacSecret: _secret, ...safe } = getSettings(db);
    res.json({ settings: safe });
  });

  router.put('/settings', async (req, res) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const updated = updateSettings(db, {
      port: body.port !== undefined ? String(body.port) : undefined,
      publicBaseUrl:
        body.publicBaseUrl !== undefined ? String(body.publicBaseUrl) : undefined,
      invocationName:
        body.invocationName !== undefined ? String(body.invocationName) : undefined,
      allowedSkillId:
        body.allowedSkillId !== undefined ? String(body.allowedSkillId) : undefined,
      verifyAlexaSignature:
        body.verifyAlexaSignature !== undefined
          ? String(body.verifyAlexaSignature)
          : undefined,
      autoWatch: body.autoWatch !== undefined ? String(body.autoWatch) : undefined,
      itunesXmlPath:
        body.itunesXmlPath !== undefined ? String(body.itunesXmlPath) : undefined,
      transcodeBitrate:
        body.transcodeBitrate !== undefined
          ? String(body.transcodeBitrate)
          : undefined,
      theme: body.theme !== undefined ? String(body.theme) : undefined,
    });
    await watcher.startOrReload();
    logActivity(db, 'info', 'settings', 'Updated server settings');
    const { hmacSecret: _secret, ...safe } = updated;
    res.json({ settings: safe });
  });

  // Interaction Model
  router.get('/alexa/interaction-model', (_req, res) => {
    const modelPath = path.resolve(process.cwd(), 'alexa', 'interactionModel.json');
    if (!fs.existsSync(modelPath)) {
      res.status(404).json({ error: 'interactionModel.json not found' });
      return;
    }
    const raw = JSON.parse(fs.readFileSync(modelPath, 'utf8')) as {
      interactionModel: { languageModel: { invocationName: string } };
    };
    const settings = getSettings(db);
    raw.interactionModel.languageModel.invocationName =
      settings.invocationName || 'local tune';
    res.json(raw);
  });

  // Voice Simulator
  router.post('/alexa/simulate', async (req, res) => {
    const utterance = typeof req.body?.utterance === 'string' ? req.body.utterance : '';
    const explicitIntent =
      typeof req.body?.intent === 'string' ? req.body.intent : '';
    const explicitSlots =
      typeof req.body?.slots === 'object' && req.body.slots !== null
        ? (req.body.slots as Record<string, string>)
        : {};

    let envelope: AlexaEnvelope;
    if (explicitIntent) {
      const slots: Record<string, { name: string; value: string }> = {};
      for (const [k, v] of Object.entries(explicitSlots)) {
        slots[k] = { name: k, value: String(v) };
      }
      envelope = {
        version: '1.0',
        context: { System: { device: { deviceId: 'simulator-device' } } },
        request: {
          type: 'IntentRequest',
          timestamp: new Date().toISOString(),
          intent: { name: explicitIntent, slots },
        },
      };
    } else {
      envelope = parseUtteranceToEnvelope(utterance);
    }

    const localBaseUrl = `http://127.0.0.1:${deps.getPort()}`;
    const alexaResponse = await handleAlexaRequest(envelope, {
      db,
      playback,
      isSimulator: true,
      localBaseUrl,
    });

    const directives = alexaResponse.response.directives ?? [];
    const playDirective = directives.find(
      (d) => d.type === 'AudioPlayer.Play'
    ) as
      | {
          type: string;
          audioItem?: {
            stream?: { url?: string; token?: string; offsetInMilliseconds?: number };
            metadata?: { title?: string; subtitle?: string };
          };
        }
      | undefined;

    res.json({
      speech: alexaResponse.response.outputSpeech?.text ?? '',
      audioUrl: playDirective?.audioItem?.stream?.url ?? null,
      metadata: playDirective?.audioItem?.metadata ?? null,
      directiveType: directives[0]?.type ?? null,
      requestEnvelope: envelope,
      alexaResponse,
    });
  });

  router.get('/logs', (req, res) => {
    const limit = req.query.limit ? Number(req.query.limit) : 100;
    res.json({ logs: getRecentLogs(db, Math.min(Math.max(limit, 1), 500)) });
  });

  return router;
}
