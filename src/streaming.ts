import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Request, Response } from 'express';
import type { DatabaseSync } from 'node:sqlite';
import type { AppPaths } from './db.js';
import { getSettings, logActivity } from './db.js';
import type { TrackRecord } from './types.js';

const NATIVE_ALEXA_EXTS = new Set(['.mp3', '.m4a', '.aac']);

export function isLoopbackAddress(remoteAddress?: string): boolean {
  if (!remoteAddress) return false;
  return (
    remoteAddress === '127.0.0.1' ||
    remoteAddress === '::1' ||
    remoteAddress === '::ffff:127.0.0.1'
  );
}

export function hasProxyForwardingHeaders(req: Request): boolean {
  const forwardingHeaders = [
    'cf-connecting-ip',
    'cf-ray',
    'x-forwarded-for',
    'x-real-ip',
    'forwarded',
  ];
  return forwardingHeaders.some((h) => req.headers[h] !== undefined);
}

export function isDirectLocalRequest(req: Request): boolean {
  return isLoopbackAddress(req.socket.remoteAddress) && !hasProxyForwardingHeaders(req);
}

export function signMediaUrl(
  baseUrl: string,
  type: 'stream' | 'art',
  id: string,
  secret: string,
  ttlSec = 14400
): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSec;
  const payload = `${type}:${id}:${exp}`;
  const sig = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const cleanBase = baseUrl.replace(/\/+$/, '');
  return `${cleanBase}/${type}/${encodeURIComponent(id)}?exp=${exp}&sig=${sig}`;
}

export function verifyMediaToken(
  type: 'stream' | 'art',
  id: string,
  expStr: unknown,
  sigStr: unknown,
  secret: string
): boolean {
  if (typeof expStr !== 'string' || typeof sigStr !== 'string' || !secret) {
    return false;
  }
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) {
    return false;
  }
  const payload = `${type}:${id}:${exp}`;
  const expected = crypto.createHmac('sha256', secret).update(payload).digest('hex');
  const a = Buffer.from(sigStr, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function checkFfmpegAvailable(): { available: boolean; version?: string } {
  try {
    const res = spawnSync('ffmpeg', ['-version'], {
      encoding: 'utf8',
      timeout: 3000,
      windowsHide: true,
    });
    if (res.status === 0 && res.stdout) {
      const firstLine = res.stdout.split(/\r?\n/)[0]?.trim();
      return { available: true, version: firstLine };
    }
    return { available: false };
  } catch {
    return { available: false };
  }
}

export function handleStreamRequest(db: DatabaseSync, req: Request, res: Response): void {
  const trackIdStr = String(req.params.trackId ?? '');
  const settings = getSettings(db);

  const authorized =
    isDirectLocalRequest(req) ||
    verifyMediaToken('stream', trackIdStr, req.query.exp, req.query.sig, settings.hmacSecret);

  if (!authorized) {
    res.status(403).json({ error: 'Invalid or expired stream signature' });
    return;
  }

  const trackId = Number.parseInt(trackIdStr, 10);
  if (!Number.isFinite(trackId)) {
    res.status(400).json({ error: 'Invalid track id' });
    return;
  }

  const track = db
    .prepare('SELECT * FROM tracks WHERE id = ?')
    .get(trackId) as unknown as TrackRecord | undefined;

  if (!track || !fs.existsSync(track.file_path)) {
    res.status(404).json({ error: 'Track not found' });
    return;
  }

  const ext = path.extname(track.file_path).toLowerCase();
  if (NATIVE_ALEXA_EXTS.has(ext)) {
    streamNativeFile(track, ext, req, res);
    return;
  }

  streamTranscodedMp3(db, track, settings.transcodeBitrate || '192k', req, res);
}

function streamNativeFile(
  track: TrackRecord,
  ext: string,
  req: Request,
  res: Response
): void {
  const stat = fs.statSync(track.file_path);
  const fileSize = stat.size;
  const contentType =
    ext === '.mp3'
      ? 'audio/mpeg'
      : ext === '.aac'
      ? 'audio/aac'
      : 'audio/mp4';

  res.setHeader('Content-Type', contentType);
  res.setHeader('Accept-Ranges', 'bytes');
  res.setHeader('Cache-Control', 'no-store');

  const rangeHeader = req.headers.range;
  if (req.method === 'HEAD') {
    res.setHeader('Content-Length', String(fileSize));
    res.status(200).end();
    return;
  }

  if (rangeHeader) {
    const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
    if (!match) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const start = match[1] ? Number.parseInt(match[1], 10) : 0;
    const end = match[2] ? Math.min(Number.parseInt(match[2], 10), fileSize - 1) : fileSize - 1;
    if (start >= fileSize || start > end || start < 0) {
      res.status(416).setHeader('Content-Range', `bytes */${fileSize}`).end();
      return;
    }
    const chunkSize = end - start + 1;
    res.status(206);
    res.setHeader('Content-Range', `bytes ${start}-${end}/${fileSize}`);
    res.setHeader('Content-Length', String(chunkSize));
    const stream = fs.createReadStream(track.file_path, { start, end });
    stream.on('error', () => {
      if (!res.headersSent) res.status(500).end();
      else res.end();
    });
    stream.pipe(res);
    return;
  }

  res.status(200);
  res.setHeader('Content-Length', String(fileSize));
  const stream = fs.createReadStream(track.file_path);
  stream.on('error', () => {
    if (!res.headersSent) res.status(500).end();
    else res.end();
  });
  stream.pipe(res);
}

function streamTranscodedMp3(
  db: DatabaseSync,
  track: TrackRecord,
  bitrate: string,
  req: Request,
  res: Response
): void {
  res.setHeader('Content-Type', 'audio/mpeg');
  res.setHeader('Accept-Ranges', 'none');
  res.setHeader('Cache-Control', 'no-store');

  if (req.method === 'HEAD') {
    res.status(200).end();
    return;
  }

  const startSecRaw = Number.parseFloat(String(req.query.startSec ?? '0'));
  const startSec = Number.isFinite(startSecRaw) && startSecRaw > 0 ? startSecRaw : 0;
  const safeBitrate = /^\d+k$/i.test(bitrate) ? bitrate : '192k';

  const args = [
    '-hide_banner',
    '-loglevel',
    'error',
    ...(startSec > 0 ? ['-ss', String(startSec)] : []),
    '-i',
    track.file_path,
    '-vn',
    '-c:a',
    'libmp3lame',
    '-b:a',
    safeBitrate,
    '-ar',
    '44100',
    '-ac',
    '2',
    '-f',
    'mp3',
    'pipe:1',
  ];

  res.status(200);
  const proc = spawn('ffmpeg', args, { windowsHide: true });

  let stderrBuf = '';
  proc.stderr.on('data', (chunk: Buffer) => {
    if (stderrBuf.length < 1024) stderrBuf += chunk.toString('utf8');
  });

  proc.stdout.pipe(res);

  proc.on('error', (err) => {
    logActivity(db, 'error', 'streaming', `FFmpeg error: ${err.message}`);
    if (!res.headersSent) {
      res.status(500).json({ error: 'FFmpeg transcode failed' });
    } else {
      res.end();
    }
  });

  proc.on('close', (code) => {
    if (code !== 0 && code !== null && stderrBuf.trim()) {
      logActivity(db, 'warn', 'streaming', `FFmpeg exited (${code}): ${stderrBuf.trim()}`);
    }
    if (!res.writableEnded) {
      res.end();
    }
  });

  res.on('close', () => {
    if (!proc.killed) {
      proc.kill('SIGKILL');
    }
  });
}

export function handleArtRequest(
  db: DatabaseSync,
  paths: AppPaths,
  req: Request,
  res: Response
): void {
  const hash = path.basename(String(req.params.hash ?? ''));
  const settings = getSettings(db);

  const authorized =
    isDirectLocalRequest(req) ||
    verifyMediaToken('art', hash, req.query.exp, req.query.sig, settings.hmacSecret);

  if (!authorized) {
    res.status(403).json({ error: 'Invalid or expired artwork signature' });
    return;
  }

  if (!/^[a-f0-9]+\.(jpg|png|webp|gif)$/i.test(hash)) {
    res.status(400).json({ error: 'Invalid artwork hash' });
    return;
  }

  const filePath = path.join(paths.artworkDir, hash);
  if (!fs.existsSync(filePath)) {
    res.status(404).json({ error: 'Artwork not found' });
    return;
  }

  res.setHeader('Cache-Control', 'public, max-age=86400');
  res.sendFile(filePath);
}
