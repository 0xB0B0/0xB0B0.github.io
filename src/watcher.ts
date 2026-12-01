import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import chokidar, { type FSWatcher } from 'chokidar';
import type { AppPaths } from './db.js';
import { getSettings, logActivity } from './db.js';
import { appEvents } from './events.js';
import { importM3uPlaylist } from './playlists.js';
import {
  removeTrackByPath,
  SUPPORTED_AUDIO_EXTS,
  upsertSingleTrack,
} from './scanner.js';
import type { FolderRecord } from './types.js';

export class LibraryWatcher {
  private watcher: FSWatcher | null = null;
  private pending = new Map<string, { type: 'upsert' | 'remove'; folderId: number | null }>();
  private flushTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly db: DatabaseSync,
    private readonly paths: AppPaths
  ) {}

  async startOrReload(): Promise<void> {
    await this.stop();
    const settings = getSettings(this.db);
    if (settings.autoWatch !== 'true') return;

    const folders = this.db
      .prepare('SELECT id, path, enabled, added_at FROM folders WHERE enabled = 1')
      .all() as unknown as FolderRecord[];

    if (folders.length === 0) return;

    const folderPaths = folders.map((f) => path.resolve(f.path));
    this.watcher = chokidar.watch(folderPaths, {
      ignoreInitial: true,
      persistent: true,
      ignored: /(^|[/\\])\../,
      awaitWriteFinish: {
        stabilityThreshold: 1000,
        pollInterval: 200,
      },
    });

    const resolveFolderId = (filePath: string): number | null => {
      const resolved = path.resolve(filePath).toLowerCase();
      for (const f of folders) {
        const fp = path.resolve(f.path).toLowerCase();
        if (resolved === fp || resolved.startsWith(fp + path.sep)) {
          return f.id;
        }
      }
      return null;
    };

    const enqueue = (filePath: string, type: 'upsert' | 'remove') => {
      const ext = path.extname(filePath).toLowerCase();
      if (!SUPPORTED_AUDIO_EXTS.has(ext) && ext !== '.m3u' && ext !== '.m3u8') {
        return;
      }
      this.pending.set(path.resolve(filePath), {
        type,
        folderId: resolveFolderId(filePath),
      });
      if (this.flushTimer) clearTimeout(this.flushTimer);
      this.flushTimer = setTimeout(() => {
        void this.flush();
      }, 1500);
    };

    this.watcher.on('add', (p) => enqueue(p, 'upsert'));
    this.watcher.on('change', (p) => enqueue(p, 'upsert'));
    this.watcher.on('unlink', (p) => enqueue(p, 'remove'));
    this.watcher.on('error', (err) => {
      logActivity(this.db, 'warn', 'watcher', `File watcher error: ${String(err)}`);
    });
  }

  private async flush(): Promise<void> {
    const batch = Array.from(this.pending.entries());
    this.pending.clear();
    if (batch.length === 0) return;

    let changed = false;
    for (const [filePath, op] of batch) {
      const ext = path.extname(filePath).toLowerCase();
      if (ext === '.m3u' || ext === '.m3u8') {
        if (op.type === 'upsert') {
          importM3uPlaylist(this.db, filePath);
          changed = true;
        }
        continue;
      }

      if (op.type === 'upsert') {
        try {
          const res = await upsertSingleTrack(this.db, this.paths, filePath, op.folderId);
          if (res !== 'skipped') changed = true;
        } catch (err) {
          logActivity(
            this.db,
            'warn',
            'watcher',
            `Watcher failed indexing ${path.basename(filePath)}: ${(err as Error).message}`
          );
        }
      } else {
        if (removeTrackByPath(this.db, filePath)) {
          changed = true;
        }
      }
    }

    if (changed) {
      logActivity(this.db, 'info', 'watcher', `Synced ${batch.length} watched file change(s)`);
      appEvents.emit('library:updated');
    }
  }

  async stop(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.pending.clear();
    if (this.watcher) {
      await this.watcher.close();
      this.watcher = null;
    }
  }
}
