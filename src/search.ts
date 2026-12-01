import type { DatabaseSync } from 'node:sqlite';
import type { PlaylistRecord, TrackRecord } from './types.js';

export function normalizeForSearch(input: string): string {
  return input
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) prev[j] = j;

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(curr[j - 1] + 1, prev[j] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[b.length];
}

export function similarityScore(a: string, b: string): number {
  const na = normalizeForSearch(a);
  const nb = normalizeForSearch(b);
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  const maxLen = Math.max(na.length, nb.length);
  const dist = levenshtein(na, nb);
  return Math.max(0, 1 - dist / maxLen);
}

function toFtsQuery(query: string): string | null {
  const tokens = normalizeForSearch(query)
    .split(' ')
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  return tokens.map((t) => `"${t}"*`).join(' AND ');
}

function rankBySimilarity<T>(
  items: T[],
  getText: (item: T) => string,
  normQuery: string
): T[] {
  return [...items]
    .map((item) => {
      const text = getText(item);
      let score = similarityScore(text, normQuery);
      if (text === normQuery) score += 1;
      else if (text.includes(normQuery)) score += 0.4;
      return { item, score };
    })
    .sort((a, b) => b.score - a.score)
    .map((entry) => entry.item);
}

export function searchSongs(
  db: DatabaseSync,
  query: string,
  artistQuery?: string,
  limit = 50
): TrackRecord[] {
  const normQ = normalizeForSearch(query);
  if (!normQ) return [];
  const normArtist = artistQuery ? normalizeForSearch(artistQuery) : '';

  // 1. Exact normalized match
  let rows = (
    normArtist
      ? db
          .prepare(
            `SELECT * FROM tracks
             WHERE norm_title = ? AND (norm_artist = ? OR norm_artist LIKE ?)
             ORDER BY track_number ASC, id ASC LIMIT ?`
          )
          .all(normQ, normArtist, `%${normArtist}%`, limit)
      : db
          .prepare(
            `SELECT * FROM tracks WHERE norm_title = ? ORDER BY track_number ASC, id ASC LIMIT ?`
          )
          .all(normQ, limit)
  ) as unknown as TrackRecord[];

  if (rows.length > 0) return rows;

  // 2. FTS5 search
  const fts = toFtsQuery(normArtist ? `${query} ${artistQuery}` : query);
  if (fts) {
    try {
      rows = db
        .prepare(
          `SELECT t.* FROM tracks_fts f
           JOIN tracks t ON t.id = f.rowid
           WHERE tracks_fts MATCH ?
           ORDER BY bm25(tracks_fts)
           LIMIT ?`
        )
        .all(fts, limit) as unknown as TrackRecord[];
      if (rows.length > 0) {
        return rankBySimilarity(
          rows,
          (t) => (normArtist ? `${t.norm_title} ${t.norm_artist}` : t.norm_title),
          normArtist ? `${normQ} ${normArtist}` : normQ
        );
      }
    } catch {
      // Fallback if FTS syntax rejects input
    }
  }

  // 3. Substring LIKE
  rows = (
    normArtist
      ? db
          .prepare(
            `SELECT * FROM tracks
             WHERE norm_title LIKE ? AND norm_artist LIKE ?
             LIMIT ?`
          )
          .all(`%${normQ}%`, `%${normArtist}%`, limit)
      : db
          .prepare(`SELECT * FROM tracks WHERE norm_title LIKE ? LIMIT ?`)
          .all(`%${normQ}%`, limit)
  ) as unknown as TrackRecord[];

  if (rows.length > 0) {
    return rankBySimilarity(rows, (t) => t.norm_title, normQ);
  }

  // 4. Fuzzy Levenshtein fallback across titles
  const candidates = db
    .prepare('SELECT * FROM tracks LIMIT 5000')
    .all() as unknown as TrackRecord[];
  const scored = candidates
    .map((track) => {
      const titleScore = similarityScore(track.norm_title, normQ);
      const artistScore = normArtist
        ? similarityScore(track.norm_artist, normArtist)
        : 1;
      const combined = normArtist ? titleScore * 0.7 + artistScore * 0.3 : titleScore;
      return { track, combined, titleScore };
    })
    .filter((entry) => entry.titleScore >= 0.55)
    .sort((a, b) => b.combined - a.combined)
    .slice(0, limit)
    .map((entry) => entry.track);

  return scored;
}

export function searchByArtist(db: DatabaseSync, artistQuery: string): TrackRecord[] {
  const normQ = normalizeForSearch(artistQuery);
  if (!normQ) return [];

  let rows = db
    .prepare(
      `SELECT * FROM tracks
       WHERE norm_artist = ?
       ORDER BY norm_album ASC, COALESCE(track_number, 9999) ASC, id ASC`
    )
    .all(normQ) as unknown as TrackRecord[];
  if (rows.length > 0) return rows;

  const artists = db
    .prepare(
      `SELECT DISTINCT norm_artist FROM tracks WHERE norm_artist != ''`
    )
    .all() as Array<{ norm_artist: string }>;

  let bestArtist: string | null = null;
  let bestScore = 0;

  for (const row of artists) {
    let score = similarityScore(row.norm_artist, normQ);
    if (row.norm_artist.includes(normQ) || normQ.includes(row.norm_artist)) {
      score = Math.max(score, 0.85);
    }
    if (score > bestScore) {
      bestScore = score;
      bestArtist = row.norm_artist;
    }
  }

  if (bestArtist && bestScore >= 0.55) {
    rows = db
      .prepare(
        `SELECT * FROM tracks
         WHERE norm_artist = ?
         ORDER BY norm_album ASC, COALESCE(track_number, 9999) ASC, id ASC`
      )
      .all(bestArtist) as unknown as TrackRecord[];
    return rows;
  }

  return [];
}

export function searchByAlbum(
  db: DatabaseSync,
  albumQuery: string,
  artistQuery?: string
): TrackRecord[] {
  const normAlbum = normalizeForSearch(albumQuery);
  if (!normAlbum) return [];
  const normArtist = artistQuery ? normalizeForSearch(artistQuery) : '';

  const albums = db
    .prepare(
      `SELECT DISTINCT norm_album, norm_artist FROM tracks WHERE norm_album != ''`
    )
    .all() as Array<{ norm_album: string; norm_artist: string }>;

  let best: { norm_album: string; norm_artist: string } | null = null;
  let bestScore = 0;

  for (const row of albums) {
    let score = similarityScore(row.norm_album, normAlbum);
    if (row.norm_album === normAlbum) score += 0.5;
    else if (row.norm_album.includes(normAlbum)) score = Math.max(score, 0.8);

    if (normArtist) {
      const aScore = similarityScore(row.norm_artist, normArtist);
      score = score * 0.7 + aScore * 0.3;
    }

    if (score > bestScore) {
      bestScore = score;
      best = row;
    }
  }

  if (!best || bestScore < 0.55) return [];

  if (normArtist) {
    return db
      .prepare(
        `SELECT * FROM tracks
         WHERE norm_album = ? AND norm_artist = ?
         ORDER BY COALESCE(track_number, 9999) ASC, id ASC`
      )
      .all(best.norm_album, best.norm_artist) as unknown as TrackRecord[];
  }

  return db
    .prepare(
      `SELECT * FROM tracks
       WHERE norm_album = ?
       ORDER BY COALESCE(track_number, 9999) ASC, id ASC`
    )
    .all(best.norm_album) as unknown as TrackRecord[];
}

export function searchByGenre(db: DatabaseSync, genreQuery: string): TrackRecord[] {
  const normGenre = normalizeForSearch(genreQuery);
  if (!normGenre) return [];

  const exact = db
    .prepare(`SELECT * FROM tracks WHERE norm_genre = ? ORDER BY artist, album, track_number`)
    .all(normGenre) as unknown as TrackRecord[];
  if (exact.length > 0) return exact;

  const genres = db
    .prepare(`SELECT DISTINCT norm_genre FROM tracks WHERE norm_genre != ''`)
    .all() as Array<{ norm_genre: string }>;

  let bestGenre: string | null = null;
  let bestScore = 0;
  for (const g of genres) {
    let score = similarityScore(g.norm_genre, normGenre);
    if (g.norm_genre.includes(normGenre)) score = Math.max(score, 0.85);
    if (score > bestScore) {
      bestScore = score;
      bestGenre = g.norm_genre;
    }
  }

  if (!bestGenre || bestScore < 0.55) return [];
  return db
    .prepare(`SELECT * FROM tracks WHERE norm_genre = ? ORDER BY artist, album, track_number`)
    .all(bestGenre) as unknown as TrackRecord[];
}

export function searchPlaylist(
  db: DatabaseSync,
  playlistQuery: string
): { playlist: PlaylistRecord; tracks: TrackRecord[] } | null {
  const normQ = normalizeForSearch(playlistQuery);
  if (!normQ) return null;

  const all = db
    .prepare('SELECT id, name, norm_name, source_type, source_path FROM playlists')
    .all() as unknown as PlaylistRecord[];

  let best: PlaylistRecord | null = null;
  let bestScore = 0;
  for (const pl of all) {
    let score = similarityScore(pl.norm_name, normQ);
    if (pl.norm_name === normQ) score += 0.5;
    else if (pl.norm_name.includes(normQ) || normQ.includes(pl.norm_name)) {
      score = Math.max(score, 0.85);
    }
    if (score > bestScore) {
      bestScore = score;
      best = pl;
    }
  }

  if (!best || bestScore < 0.55) return null;

  const tracks = db
    .prepare(
      `SELECT t.* FROM playlist_tracks pt
       JOIN tracks t ON t.id = pt.track_id
       WHERE pt.playlist_id = ?
       ORDER BY pt.position ASC`
    )
    .all(best.id) as unknown as TrackRecord[];

  return { playlist: best, tracks };
}

export interface LibraryFilterOptions {
  q?: string;
  artist?: string;
  album?: string;
  genre?: string;
}

function buildLibraryFilterWhere(options: LibraryFilterOptions): {
  whereSql: string;
  params: Array<string | number>;
} {
  const conditions: string[] = [];
  const params: Array<string | number> = [];

  if (options.q && options.q.trim()) {
    const normQ = normalizeForSearch(options.q);
    if (normQ) {
      conditions.push(
        '(t.norm_title LIKE ? OR t.norm_artist LIKE ? OR t.norm_album LIKE ? OR t.norm_genre LIKE ?)'
      );
      const pattern = `%${normQ}%`;
      params.push(pattern, pattern, pattern, pattern);
    }
  }

  if (options.artist && options.artist.trim()) {
    conditions.push('t.artist = ?');
    params.push(options.artist.trim());
  }
  if (options.album && options.album.trim()) {
    conditions.push('t.album = ?');
    params.push(options.album.trim());
  }
  if (options.genre && options.genre.trim()) {
    conditions.push('t.genre = ?');
    params.push(options.genre.trim());
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';
  return { whereSql, params };
}

export function searchLibraryTrackIds(
  db: DatabaseSync,
  options: LibraryFilterOptions
): number[] {
  const { whereSql, params } = buildLibraryFilterWhere(options);
  const rows = db
    .prepare(
      `SELECT t.id FROM tracks t ${whereSql}
       ORDER BY t.artist COLLATE NOCASE ASC, t.album COLLATE NOCASE ASC, COALESCE(t.track_number, 9999) ASC, t.title COLLATE NOCASE ASC`
    )
    .all(...params) as Array<{ id: number }>;
  return rows.map((r) => r.id);
}

export function searchLibrary(
  db: DatabaseSync,
  options: LibraryFilterOptions & {
    limit?: number;
    offset?: number;
  }
): { tracks: TrackRecord[]; total: number } {
  const { whereSql, params } = buildLibraryFilterWhere(options);
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 500);
  const offset = Math.max(options.offset ?? 0, 0);

  const countRow = db
    .prepare(`SELECT COUNT(*) AS count FROM tracks t ${whereSql}`)
    .get(...params) as { count: number };

  const tracks = db
    .prepare(
      `SELECT t.* FROM tracks t ${whereSql}
       ORDER BY t.artist COLLATE NOCASE ASC, t.album COLLATE NOCASE ASC, COALESCE(t.track_number, 9999) ASC, t.title COLLATE NOCASE ASC
       LIMIT ? OFFSET ?`
    )
    .all(...params, limit, offset) as unknown as TrackRecord[];

  return { tracks, total: countRow.count };
}
