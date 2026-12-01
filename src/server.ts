import type http from 'node:http';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import express, { type NextFunction, type Request, type Response } from 'express';
import { type AlexaEnvelope, handleAlexaRequest } from './alexa/handler.js';
import { verifyAlexaHttpRequest } from './alexa/verifier.js';
import { createApiRouter } from './api.js';
import { type AppPaths, getSettings, logActivity, openDatabase } from './db.js';
import { PlaybackEngine } from './playback.js';
import {
  handleArtRequest,
  handleStreamRequest,
  isDirectLocalRequest,
} from './streaming.js';
import { LibraryWatcher } from './watcher.js';

export interface ServerInstance {
  app: express.Express;
  db: DatabaseSync;
  paths: AppPaths;
  playback: PlaybackEngine;
  watcher: LibraryWatcher;
  listen: (port?: number, host?: string) => Promise<{ port: number; server: http.Server }>;
  close: () => Promise<void>;
}

export function requireLocalOnly(req: Request, res: Response, next: NextFunction): void {
  if (!isDirectLocalRequest(req)) {
    res.status(403).json({
      error: 'Forbidden: dashboard and management API are restricted to local loopback requests.',
    });
    return;
  }
  next();
}

export function createAppServer(options: { dataDir?: string } = {}): ServerInstance {
  const { db, paths } = openDatabase(options.dataDir);
  const playback = new PlaybackEngine(db);
  const watcher = new LibraryWatcher(db, paths);
  const app = express();
  app.disable('x-powered-by');

  let activePort = Number.parseInt(getSettings(db).port, 10) || 52050;
  let httpServer: http.Server | null = null;

  // Public health endpoint (usable via Cloudflare Tunnel to confirm tunnel reachability)
  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'localtune-alexa' });
  });

  // Public Alexa Skills Kit v2 webhook (raw body preserved for signature verification)
  app.post(
    '/alexa',
    express.raw({ type: 'application/json', limit: '2mb' }),
    async (req, res) => {
      const settings = getSettings(db);
      const rawBody = Buffer.isBuffer(req.body)
        ? req.body.toString('utf8')
        : typeof req.body === 'string'
        ? req.body
        : JSON.stringify(req.body ?? {});

      const verification = await verifyAlexaHttpRequest(rawBody, req.headers, {
        verifySignature: settings.verifyAlexaSignature === 'true',
        allowedSkillId: settings.allowedSkillId,
      });

      if (!verification.ok) {
        logActivity(db, 'warn', 'alexa', verification.error);
        res.status(verification.status).json({ error: verification.error });
        return;
      }

      try {
        const result = await handleAlexaRequest(
          verification.envelope as unknown as AlexaEnvelope,
          { db, playback }
        );
        res.status(200).json(result);
      } catch (err) {
        logActivity(
          db,
          'error',
          'alexa',
          `Alexa handler error: ${(err as Error).message}`
        );
        res.status(500).json({ error: 'Internal Alexa handler error' });
      }
    }
  );

  // Public HMAC-signed (or direct loopback) audio streaming & artwork endpoints
  app.head('/stream/:trackId', (req, res) => handleStreamRequest(db, req, res));
  app.get('/stream/:trackId', (req, res) => handleStreamRequest(db, req, res));
  app.get('/art/:hash', (req, res) => handleArtRequest(db, paths, req, res));

  // Local-only management API & dashboard UI (never exposed over Cloudflare Tunnel)
  app.use('/api', requireLocalOnly, express.json({ limit: '2mb' }), createApiRouter({
    db,
    paths,
    playback,
    watcher,
    getPort: () => activePort,
  }));

  const publicDir = path.resolve(process.cwd(), 'public');
  app.use('/', requireLocalOnly, express.static(publicDir));

  return {
    app,
    db,
    paths,
    playback,
    watcher,
    async listen(port?: number, host = '127.0.0.1') {
      const targetPort = port ?? activePort;
      await watcher.startOrReload();
      return new Promise((resolve, reject) => {
        const server = app.listen(targetPort, host, () => {
          const addr = server.address();
          if (addr && typeof addr === 'object') {
            activePort = addr.port;
          }
          httpServer = server;
          logActivity(
            db,
            'info',
            'server',
            `LocalTune listening on http://${host}:${activePort}`
          );
          resolve({ port: activePort, server });
        });
        server.on('error', reject);
      });
    },
    async close() {
      await watcher.stop();
      if (httpServer) {
        await new Promise<void>((resolve, reject) => {
          httpServer!.close((err) => (err ? reject(err) : resolve()));
        });
        httpServer = null;
      }
      db.close();
    },
  };
}

// Start directly when executed as main entry point
const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() ===
    path.resolve(fileURLToPath(import.meta.url)).toLowerCase();

if (isMain) {
  const instance = createAppServer();
  const settingsPort = Number.parseInt(getSettings(instance.db).port, 10) || 52050;
  const host = process.env.LOCALTUNE_HOST || '127.0.0.1';

  instance
    .listen(settingsPort, host)
    .then(({ port }) => {
      console.log(`LocalTune for Alexa running at http://${host}:${port}`);
    })
    .catch((err) => {
      console.error('Failed to start server:', err);
      process.exit(1);
    });

  const shutdown = () => {
    void instance.close().then(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('unhandledRejection', (reason) => {
    const msg = reason instanceof Error ? reason.message : String(reason);
    console.error('Unhandled promise rejection:', reason);
    try {
      logActivity(instance.db, 'error', 'server', `Unhandled rejection: ${msg}`);
    } catch {
      // Ignore if DB already closed
    }
  });
}
