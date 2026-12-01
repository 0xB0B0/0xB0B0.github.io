import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { getSettings, logActivity } from '../db.js';
import { PlaybackEngine } from '../playback.js';
import {
  searchByAlbum,
  searchByArtist,
  searchByGenre,
  searchPlaylist,
  searchSongs,
} from '../search.js';
import { signMediaUrl } from '../streaming.js';
import type { TrackRecord } from '../types.js';

export interface AlexaHandlerContext {
  db: DatabaseSync;
  playback: PlaybackEngine;
  isSimulator?: boolean;
  localBaseUrl?: string;
}

export interface AlexaEnvelope {
  version?: string;
  session?: {
    application?: { applicationId?: string };
    user?: { userId?: string };
  };
  context?: {
    System?: {
      application?: { applicationId?: string };
      device?: { deviceId?: string };
      user?: { userId?: string };
    };
    AudioPlayer?: {
      token?: string;
      offsetInMilliseconds?: number;
      playerActivity?: string;
    };
  };
  request: {
    type: string;
    requestId?: string;
    timestamp?: string;
    locale?: string;
    token?: string;
    offsetInMilliseconds?: number;
    intent?: {
      name: string;
      slots?: Record<string, { name?: string; value?: string }>;
    };
    error?: { type?: string; message?: string };
    reason?: string;
  };
}

export interface AlexaResponseEnvelope {
  version: '1.0';
  response: {
    outputSpeech?: { type: 'PlainText'; text: string };
    card?: {
      type: 'Simple';
      title: string;
      content: string;
    };
    reprompt?: {
      outputSpeech: { type: 'PlainText'; text: string };
    };
    directives?: Array<Record<string, unknown>>;
    shouldEndSession?: boolean;
  };
}

const NATIVE_EXTS = new Set(['.mp3', '.m4a', '.aac']);

function getDeviceId(envelope: AlexaEnvelope): string {
  return (
    envelope.context?.System?.device?.deviceId ||
    envelope.context?.System?.user?.userId ||
    envelope.session?.user?.userId ||
    'default-device'
  );
}

function getSlotValue(envelope: AlexaEnvelope, slotName: string): string {
  const raw = envelope.request.intent?.slots?.[slotName]?.value;
  return typeof raw === 'string' ? raw.trim() : '';
}

function speakResponse(
  text: string,
  options: {
    endSession?: boolean;
    reprompt?: string;
    directives?: Array<Record<string, unknown>>;
    cardTitle?: string;
  } = {}
): AlexaResponseEnvelope {
  const response: AlexaResponseEnvelope['response'] = {
    outputSpeech: { type: 'PlainText', text },
  };
  if (options.cardTitle) {
    response.card = {
      type: 'Simple',
      title: options.cardTitle,
      content: text,
    };
  }
  if (options.reprompt) {
    response.reprompt = {
      outputSpeech: { type: 'PlainText', text: options.reprompt },
    };
  }
  if (options.directives && options.directives.length > 0) {
    response.directives = options.directives;
  }
  if (options.endSession !== undefined) {
    response.shouldEndSession = options.endSession;
  }
  return { version: '1.0', response };
}

function emptyResponse(directives?: Array<Record<string, unknown>>): AlexaResponseEnvelope {
  const response: AlexaResponseEnvelope['response'] = {};
  if (directives && directives.length > 0) {
    response.directives = directives;
  }
  return { version: '1.0', response };
}

function resolveStreamBaseUrl(ctx: AlexaHandlerContext): {
  baseUrl: string | null;
  errorSpeech?: string;
} {
  const settings = getSettings(ctx.db);
  if (settings.publicBaseUrl && /^https:\/\//i.test(settings.publicBaseUrl)) {
    return { baseUrl: settings.publicBaseUrl };
  }
  if (ctx.isSimulator && ctx.localBaseUrl) {
    return { baseUrl: ctx.localBaseUrl };
  }
  return {
    baseUrl: null,
    errorSpeech:
      'Your public HTTPS tunnel URL is not configured yet. Open the LocalTune dashboard on your computer, enter your Cloudflare Tunnel HTTPS URL in Settings, and try again.',
  };
}

function buildPlayDirective(
  ctx: AlexaHandlerContext,
  baseUrl: string,
  track: TrackRecord,
  token: string,
  playBehavior: 'REPLACE_ALL' | 'ENQUEUE' | 'REPLACE_ENQUEUED',
  offsetMs = 0,
  expectedPreviousToken?: string | null
): Record<string, unknown> {
  const settings = getSettings(ctx.db);
  const ext = path.extname(track.file_path).toLowerCase();
  const isNative = NATIVE_EXTS.has(ext);

  let streamUrl = signMediaUrl(baseUrl, 'stream', String(track.id), settings.hmacSecret);
  let effectiveOffsetMs = Math.max(0, Math.trunc(offsetMs));

  if (!isNative && effectiveOffsetMs > 1000) {
    const startSec = Math.floor(effectiveOffsetMs / 1000);
    streamUrl += `&startSec=${startSec}`;
    effectiveOffsetMs = 0;
  }

  const stream: Record<string, unknown> = {
    url: streamUrl,
    token,
    offsetInMilliseconds: effectiveOffsetMs,
  };
  if (playBehavior === 'ENQUEUE' && expectedPreviousToken) {
    stream.expectedPreviousToken = expectedPreviousToken;
  }

  const metadata: Record<string, unknown> = {
    title: track.title,
    subtitle: track.album ? `${track.artist} — ${track.album}` : track.artist,
  };
  if (track.art_hash) {
    const artUrl = signMediaUrl(baseUrl, 'art', track.art_hash, settings.hmacSecret);
    metadata.art = {
      sources: [{ url: artUrl }],
    };
    metadata.backgroundImage = {
      sources: [{ url: artUrl }],
    };
  }

  return {
    type: 'AudioPlayer.Play',
    playBehavior,
    audioItem: {
      stream,
      metadata,
    },
  };
}

function playTrackList(
  ctx: AlexaHandlerContext,
  deviceId: string,
  tracks: TrackRecord[],
  introSpeech: string,
  options: { shuffle?: boolean } = {}
): AlexaResponseEnvelope {
  if (tracks.length === 0) {
    return speakResponse(
      "I couldn't find any matching music in your local library.",
      { endSession: true }
    );
  }

  const resolved = resolveStreamBaseUrl(ctx);
  if (!resolved.baseUrl) {
    return speakResponse(resolved.errorSpeech!, { endSession: true });
  }

  const started = ctx.playback.startQueue(
    deviceId,
    tracks.map((t) => t.id),
    options
  );
  if (!started) {
    return speakResponse('Unable to start playback for that selection.', {
      endSession: true,
    });
  }

  const directive = buildPlayDirective(
    ctx,
    resolved.baseUrl,
    started.track,
    started.token,
    'REPLACE_ALL',
    0
  );

  return speakResponse(introSpeech, {
    endSession: true,
    directives: [directive],
    cardTitle: `${started.track.title} — ${started.track.artist}`,
  });
}

function getAllTrackIds(db: DatabaseSync): TrackRecord[] {
  return db
    .prepare('SELECT * FROM tracks ORDER BY artist, album, track_number, title')
    .all() as unknown as TrackRecord[];
}

export async function handleAlexaRequest(
  envelope: AlexaEnvelope,
  ctx: AlexaHandlerContext
): Promise<AlexaResponseEnvelope> {
  const reqType = envelope.request?.type ?? '';
  const deviceId = getDeviceId(envelope);
  const settings = getSettings(ctx.db);

  if (reqType === 'LaunchRequest') {
    const countRow = ctx.db
      .prepare('SELECT COUNT(*) AS count FROM tracks')
      .get() as { count: number };
    const trackCount = countRow.count;
    const text =
      trackCount > 0
        ? `Welcome to ${settings.invocationName}. You have ${trackCount} tracks ready. Ask me to play a song, artist, album, playlist, or say shuffle my music.`
        : `Welcome to ${settings.invocationName}. Your library is currently empty. Add a music folder in your LocalTune web dashboard and run a scan.`;
    return speakResponse(text, {
      endSession: false,
      reprompt: 'Try saying, play my music, or play a song by your favorite artist.',
    });
  }

  if (reqType === 'SessionEndedRequest') {
    return emptyResponse();
  }

  if (reqType === 'System.ExceptionEncountered') {
    const errMsg = envelope.request.error?.message || 'Unknown Alexa system error';
    logActivity(ctx.db, 'warn', 'alexa', `System.ExceptionEncountered: ${errMsg}`);
    return emptyResponse();
  }

  // AudioPlayer lifecycle events
  if (reqType === 'AudioPlayer.PlaybackStarted') {
    const token = envelope.request.token;
    const offset = envelope.request.offsetInMilliseconds ?? 0;
    ctx.playback.syncStartedToken(deviceId, token, offset);
    return emptyResponse();
  }

  if (reqType === 'AudioPlayer.PlaybackStopped') {
    const token = envelope.request.token;
    const offset = envelope.request.offsetInMilliseconds ?? 0;
    ctx.playback.setOffsetAndStatus(deviceId, offset, 'PAUSED', token);
    return emptyResponse();
  }

  if (reqType === 'AudioPlayer.PlaybackFinished') {
    const token = envelope.request.token;
    ctx.playback.setOffsetAndStatus(deviceId, 0, 'IDLE', token);
    return emptyResponse();
  }

  if (reqType === 'AudioPlayer.PlaybackNearlyFinished') {
    const resolved = resolveStreamBaseUrl(ctx);
    if (!resolved.baseUrl) return emptyResponse();

    const currentToken = envelope.request.token;
    const next = ctx.playback.getNextTrack(deviceId, false, currentToken);
    if (!next) return emptyResponse();

    const directive = buildPlayDirective(
      ctx,
      resolved.baseUrl,
      next.track,
      next.token,
      'ENQUEUE',
      0,
      next.expectedPreviousToken
    );
    return emptyResponse([directive]);
  }

  if (reqType === 'AudioPlayer.PlaybackFailed') {
    const errMsg = envelope.request.error?.message || 'Playback failed on device';
    logActivity(ctx.db, 'error', 'alexa', `AudioPlayer.PlaybackFailed: ${errMsg}`);
    ctx.playback.setStatus(deviceId, 'STOPPED');
    return emptyResponse();
  }

  // PlaybackController hardware / app buttons
  if (reqType === 'PlaybackController.PlayCommandIssued') {
    const current = ctx.playback.getCurrent(deviceId);
    const resolved = resolveStreamBaseUrl(ctx);
    if (!current || !resolved.baseUrl) return emptyResponse();
    return emptyResponse([
      buildPlayDirective(
        ctx,
        resolved.baseUrl,
        current.track,
        current.token,
        'REPLACE_ALL',
        current.offsetMs
      ),
    ]);
  }

  if (reqType === 'PlaybackController.PauseCommandIssued') {
    ctx.playback.setStatus(deviceId, 'PAUSED');
    return emptyResponse([{ type: 'AudioPlayer.Stop' }]);
  }

  if (reqType === 'PlaybackController.NextCommandIssued') {
    const next = ctx.playback.getNextTrack(deviceId, true);
    const resolved = resolveStreamBaseUrl(ctx);
    if (!next || !resolved.baseUrl) return emptyResponse();
    return emptyResponse([
      buildPlayDirective(ctx, resolved.baseUrl, next.track, next.token, 'REPLACE_ALL', 0),
    ]);
  }

  if (reqType === 'PlaybackController.PreviousCommandIssued') {
    const prev = ctx.playback.getPreviousTrack(deviceId);
    const resolved = resolveStreamBaseUrl(ctx);
    if (!prev || !resolved.baseUrl) return emptyResponse();
    return emptyResponse([
      buildPlayDirective(ctx, resolved.baseUrl, prev.track, prev.token, 'REPLACE_ALL', 0),
    ]);
  }

  if (reqType !== 'IntentRequest') {
    return emptyResponse();
  }

  const intentName = envelope.request.intent?.name ?? '';
  logActivity(ctx.db, 'info', 'alexa', `Intent: ${intentName}`);

  switch (intentName) {
    case 'PlaySongIntent': {
      const song = getSlotValue(envelope, 'song');
      const artist = getSlotValue(envelope, 'artist');
      if (!song) {
        return speakResponse('Which song would you like me to play?', {
          endSession: false,
        });
      }
      const matches = searchSongs(ctx.db, song, artist || undefined);
      if (matches.length === 0) {
        return speakResponse(
          `I couldn't find ${song}${artist ? ` by ${artist}` : ''} in your library.`,
          { endSession: true }
        );
      }
      const first = matches[0];
      return playTrackList(
        ctx,
        deviceId,
        matches,
        `Playing ${first.title} by ${first.artist}.`
      );
    }

    case 'PlayArtistIntent': {
      const artist = getSlotValue(envelope, 'artist');
      if (!artist) {
        return speakResponse('Which artist would you like to listen to?', {
          endSession: false,
        });
      }
      const matches = searchByArtist(ctx.db, artist);
      if (matches.length === 0) {
        return speakResponse(`I couldn't find any tracks by ${artist}.`, {
          endSession: true,
        });
      }
      return playTrackList(
        ctx,
        deviceId,
        matches,
        `Playing ${matches[0].artist}.`
      );
    }

    case 'PlayAlbumIntent': {
      const album = getSlotValue(envelope, 'album');
      const artist = getSlotValue(envelope, 'artist');
      if (!album) {
        return speakResponse('Which album would you like to hear?', {
          endSession: false,
        });
      }
      const matches = searchByAlbum(ctx.db, album, artist || undefined);
      if (matches.length === 0) {
        return speakResponse(`I couldn't find the album ${album}.`, {
          endSession: true,
        });
      }
      return playTrackList(
        ctx,
        deviceId,
        matches,
        `Playing album ${matches[0].album} by ${matches[0].artist}.`
      );
    }

    case 'PlayPlaylistIntent': {
      const playlist = getSlotValue(envelope, 'playlist');
      if (!playlist) {
        return speakResponse('Which playlist would you like me to play?', {
          endSession: false,
        });
      }
      const found = searchPlaylist(ctx.db, playlist);
      if (!found || found.tracks.length === 0) {
        return speakResponse(`I couldn't find a playlist named ${playlist}.`, {
          endSession: true,
        });
      }
      return playTrackList(
        ctx,
        deviceId,
        found.tracks,
        `Playing playlist ${found.playlist.name}.`
      );
    }

    case 'PlayGenreIntent': {
      const genre = getSlotValue(envelope, 'genre');
      if (!genre) {
        return speakResponse('Which genre would you like to hear?', {
          endSession: false,
        });
      }
      const matches = searchByGenre(ctx.db, genre);
      if (matches.length === 0) {
        return speakResponse(`I couldn't find any ${genre} tracks in your library.`, {
          endSession: true,
        });
      }
      return playTrackList(
        ctx,
        deviceId,
        matches,
        `Shuffling ${matches[0].genre || genre} music.`,
        { shuffle: true }
      );
    }

    case 'PlayRandomIntent': {
      const all = getAllTrackIds(ctx.db);
      if (all.length === 0) {
        return speakResponse('Your local music library is empty.', {
          endSession: true,
        });
      }
      return playTrackList(ctx, deviceId, all, 'Shuffling your music library.', {
        shuffle: true,
      });
    }

    case 'WhatsPlayingIntent': {
      const current = ctx.playback.getCurrent(deviceId);
      if (!current) {
        return speakResponse('Nothing is currently queued.', { endSession: true });
      }
      return speakResponse(
        `Currently ${current.status === 'PAUSED' ? 'paused on' : 'playing'} ${current.track.title} by ${current.track.artist}, from the album ${current.track.album}.`,
        { endSession: true }
      );
    }

    case 'AMAZON.PauseIntent':
    case 'AMAZON.StopIntent':
    case 'AMAZON.CancelIntent': {
      const offset = envelope.context?.AudioPlayer?.offsetInMilliseconds;
      if (typeof offset === 'number') {
        ctx.playback.setOffsetAndStatus(
          deviceId,
          offset,
          intentName === 'AMAZON.PauseIntent' ? 'PAUSED' : 'STOPPED'
        );
      } else {
        ctx.playback.setStatus(
          deviceId,
          intentName === 'AMAZON.PauseIntent' ? 'PAUSED' : 'STOPPED'
        );
      }
      return emptyResponse([{ type: 'AudioPlayer.Stop' }]);
    }

    case 'AMAZON.ResumeIntent': {
      const current = ctx.playback.getCurrent(deviceId);
      if (!current) {
        return speakResponse("There's nothing paused to resume.", {
          endSession: true,
        });
      }
      const resolved = resolveStreamBaseUrl(ctx);
      if (!resolved.baseUrl) {
        return speakResponse(resolved.errorSpeech!, { endSession: true });
      }
      ctx.playback.setStatus(deviceId, 'PLAYING');
      return emptyResponse([
        buildPlayDirective(
          ctx,
          resolved.baseUrl,
          current.track,
          current.token,
          'REPLACE_ALL',
          current.offsetMs
        ),
      ]);
    }

    case 'AMAZON.NextIntent': {
      const next = ctx.playback.getNextTrack(deviceId, true);
      if (!next) {
        return speakResponse('You have reached the end of the queue.', {
          endSession: true,
          directives: [{ type: 'AudioPlayer.Stop' }],
        });
      }
      const resolved = resolveStreamBaseUrl(ctx);
      if (!resolved.baseUrl) {
        return speakResponse(resolved.errorSpeech!, { endSession: true });
      }
      return emptyResponse([
        buildPlayDirective(ctx, resolved.baseUrl, next.track, next.token, 'REPLACE_ALL', 0),
      ]);
    }

    case 'AMAZON.PreviousIntent': {
      const prev = ctx.playback.getPreviousTrack(deviceId);
      if (!prev) {
        return speakResponse('There is no previous track.', { endSession: true });
      }
      const resolved = resolveStreamBaseUrl(ctx);
      if (!resolved.baseUrl) {
        return speakResponse(resolved.errorSpeech!, { endSession: true });
      }
      return emptyResponse([
        buildPlayDirective(ctx, resolved.baseUrl, prev.track, prev.token, 'REPLACE_ALL', 0),
      ]);
    }

    case 'AMAZON.StartOverIntent': {
      const current = ctx.playback.getCurrent(deviceId);
      if (!current) {
        return speakResponse('Nothing is currently playing.', { endSession: true });
      }
      const resolved = resolveStreamBaseUrl(ctx);
      if (!resolved.baseUrl) {
        return speakResponse(resolved.errorSpeech!, { endSession: true });
      }
      ctx.playback.setOffsetAndStatus(deviceId, 0, 'PLAYING', current.token);
      return emptyResponse([
        buildPlayDirective(
          ctx,
          resolved.baseUrl,
          current.track,
          current.token,
          'REPLACE_ALL',
          0
        ),
      ]);
    }

    case 'AMAZON.ShuffleOnIntent': {
      ctx.playback.setShuffle(deviceId, true);
      return speakResponse('Shuffle is now on.', { endSession: true });
    }

    case 'AMAZON.ShuffleOffIntent': {
      ctx.playback.setShuffle(deviceId, false);
      return speakResponse('Shuffle is now off.', { endSession: true });
    }

    case 'AMAZON.LoopOnIntent': {
      ctx.playback.setLoopMode(deviceId, 'all');
      return speakResponse('Loop is now on.', { endSession: true });
    }

    case 'AMAZON.LoopOffIntent': {
      ctx.playback.setLoopMode(deviceId, 'off');
      return speakResponse('Loop is now off.', { endSession: true });
    }

    case 'AMAZON.HelpIntent': {
      return speakResponse(
        'You can say: play a song, play artist name, play album name, play playlist name, shuffle my music, next, pause, or what is playing.',
        {
          endSession: false,
          reprompt: 'What would you like to listen to?',
        }
      );
    }

    case 'AMAZON.FallbackIntent':
    default: {
      return speakResponse(
        "Sorry, I didn't catch that. Try asking me to play a song, artist, album, or playlist.",
        {
          endSession: false,
          reprompt: 'What would you like to play?',
        }
      );
    }
  }
}
