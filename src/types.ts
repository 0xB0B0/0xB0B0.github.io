export type LoopMode = 'off' | 'all' | 'one';
export type PlaybackStatus = 'IDLE' | 'PLAYING' | 'PAUSED' | 'STOPPED';
export type PlaylistSourceType = 'manual' | 'm3u' | 'itunes';

export interface AppSettings {
  port: string;
  publicBaseUrl: string;
  invocationName: string;
  allowedSkillId: string;
  verifyAlexaSignature: string;
  hmacSecret: string;
  autoWatch: string;
  itunesXmlPath: string;
  transcodeBitrate: string;
  theme: string;
  defaultShuffle: string;
  defaultLoopMode: string;
}

export interface FolderRecord {
  id: number;
  path: string;
  enabled: number;
  added_at: string;
}

export interface TrackRecord {
  id: number;
  file_path: string;
  folder_id: number | null;
  title: string;
  artist: string;
  album: string;
  album_artist: string;
  genre: string;
  year: number | null;
  track_number: number | null;
  duration_sec: number;
  bitrate: number | null;
  codec: string | null;
  mime_type: string | null;
  file_size: number;
  mtime_ms: number;
  art_hash: string | null;
  norm_title: string;
  norm_artist: string;
  norm_album: string;
  norm_genre: string;
  updated_at: string;
}

export interface PlaylistRecord {
  id: number;
  name: string;
  norm_name: string;
  source_type: PlaylistSourceType;
  source_path: string | null;
  track_count?: number;
}

export interface PlaybackStateRecord {
  device_id: string;
  queue_json: string;
  current_index: number;
  offset_ms: number;
  shuffle: number;
  loop_mode: LoopMode;
  status: PlaybackStatus;
  current_token: string | null;
  updated_at: string;
}

export interface ActivityLogRecord {
  id: number;
  level: 'info' | 'warn' | 'error';
  category: string;
  message: string;
  created_at: string;
}

export interface ScanProgress {
  scanning: boolean;
  processed: number;
  total: number;
  added: number;
  updated: number;
  removed: number;
  currentFile?: string;
}
