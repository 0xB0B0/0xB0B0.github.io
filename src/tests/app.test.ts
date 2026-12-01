import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { pathToFileURL } from 'node:url';
import { handleAlexaRequest } from '../alexa/handler.js';
import { getSettings, updateSettings } from '../db.js';
import { importItunesXml, listPlaylists } from '../playlists.js';
import { scanLibrary } from '../scanner.js';
import { searchByArtist, searchPlaylist, searchSongs } from '../search.js';
import { createAppServer, type ServerInstance } from '../server.js';
import { signMediaUrl } from '../streaming.js';

function runFfmpeg(args: string[]): void {
  execFileSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], {
    windowsHide: true,
  });
}

describe('LocalTune for Alexa end-to-end suite', () => {
  let tmpRoot: string;
  let musicDir: string;
  let dataDir: string;
  let mp3Path: string;
  let flacPath: string;
  let m3uPath: string;
  let itunesXmlPath: string;
  let serverInstance: ServerInstance;
  let baseUrl: string;

  before(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'localtune-test-'));
    musicDir = path.join(tmpRoot, 'music');
    dataDir = path.join(tmpRoot, 'data');
    fs.mkdirSync(musicDir, { recursive: true });

    mp3Path = path.join(musicDir, '01 - Test Track.mp3');
    flacPath = path.join(musicDir, '02 - Lossless Track.flac');

    runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=440:duration=2',
      '-c:a',
      'libmp3lame',
      '-b:a',
      '128k',
      '-metadata',
      'title=Neon Horizon',
      '-metadata',
      'artist=Synth Runner',
      '-metadata',
      'album=Midnight Drive',
      '-metadata',
      'genre=Electronic',
      '-metadata',
      'track=1',
      mp3Path,
    ]);

    runFfmpeg([
      '-f',
      'lavfi',
      '-i',
      'sine=frequency=660:duration=2',
      '-c:a',
      'flac',
      '-metadata',
      'title=Crystal Echo',
      '-metadata',
      'artist=Synth Runner',
      '-metadata',
      'album=Midnight Drive',
      '-metadata',
      'genre=Electronic',
      '-metadata',
      'track=2',
      flacPath,
    ]);

    m3uPath = path.join(musicDir, 'favorites.m3u');
    fs.writeFileSync(
      m3uPath,
      ['#EXTM3U', '01 - Test Track.mp3', '02 - Lossless Track.flac'].join('\n'),
      'utf8'
    );

    const mp3FileUri = pathToFileURL(mp3Path).href.replace('file:///', 'file://localhost/');
    itunesXmlPath = path.join(tmpRoot, 'iTunes Library.xml');
    fs.writeFileSync(
      itunesXmlPath,
      `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0">
<dict>
  <key>Tracks</key>
  <dict>
    <key>101</key>
    <dict>
      <key>Track ID</key><integer>101</integer>
      <key>Name</key><string>Neon Horizon</string>
      <key>Artist</key><string>Synth Runner</string>
      <key>Location</key><string>${mp3FileUri}</string>
    </dict>
  </dict>
  <key>Playlists</key>
  <array>
    <dict>
      <key>Name</key><string>Music</string>
      <key>Master</key><true/>
      <key>Playlist Items</key>
      <array><dict><key>Track ID</key><integer>101</integer></dict></array>
    </dict>
    <dict>
      <key>Name</key><string>Road Trip</string>
      <key>Playlist Items</key>
      <array><dict><key>Track ID</key><integer>101</integer></dict></array>
    </dict>
  </array>
</dict>
</plist>`,
      'utf8'
    );

    serverInstance = createAppServer({ dataDir });
    updateSettings(serverInstance.db, {
      publicBaseUrl: 'https://test-tunnel.example.com',
      autoWatch: 'false',
    });

    serverInstance.db
      .prepare('INSERT INTO folders (path, enabled, added_at) VALUES (?, 1, ?)')
      .run(musicDir, new Date().toISOString());

    const listening = await serverInstance.listen(0, '127.0.0.1');
    baseUrl = `http://127.0.0.1:${listening.port}`;
  });

  after(async () => {
    await serverInstance.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('indexes audio files, imports M3U & iTunes playlists, and supports voice fuzzy search', async () => {
    const scanResult = await scanLibrary(serverInstance.db, serverInstance.paths);
    assert.equal(scanResult.total, 2);
    assert.equal(scanResult.added, 2);

    const itunesRes = importItunesXml(serverInstance.db, itunesXmlPath);
    assert.equal(itunesRes.imported, 1);

    const playlists = listPlaylists(serverInstance.db);
    assert.ok(playlists.some((p) => p.name === 'favorites' && p.track_count === 2));
    assert.ok(playlists.some((p) => p.name === 'Road Trip' && p.track_count === 1));

    const songExact = searchSongs(serverInstance.db, 'Neon Horizon');
    assert.equal(songExact[0]?.title, 'Neon Horizon');

    const songFuzzy = searchSongs(serverInstance.db, 'Neon Horizn');
    assert.equal(songFuzzy[0]?.title, 'Neon Horizon');

    const artistTracks = searchByArtist(serverInstance.db, 'Synth Runer');
    assert.equal(artistTracks.length, 2);
    assert.equal(artistTracks[0].title, 'Neon Horizon');
    assert.equal(artistTracks[1].title, 'Crystal Echo');

    const plMatch = searchPlaylist(serverInstance.db, 'road trip');
    assert.equal(plMatch?.playlist.name, 'Road Trip');
    assert.equal(plMatch?.tracks.length, 1);
  });

  it('enforces local-only dashboard/API security boundary and serves /health', async () => {
    const healthRes = await fetch(`${baseUrl}/health`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as { ok: boolean };
    assert.equal(healthJson.ok, true);

    const localStatus = await fetch(`${baseUrl}/api/status`);
    assert.equal(localStatus.status, 200);

    const tunneledStatus = await fetch(`${baseUrl}/api/status`, {
      headers: { 'CF-Connecting-IP': '203.0.113.10' },
    });
    assert.equal(tunneledStatus.status, 403);

    const tunneledRoot = await fetch(`${baseUrl}/`, {
      headers: { 'CF-Ray': 'abc123' },
    });
    assert.equal(tunneledRoot.status, 403);
  });

  it('validates HMAC stream tokens, HTTP Range for MP3, and live FFmpeg transcoding for FLAC', async () => {
    const mp3Track = searchSongs(serverInstance.db, 'Neon Horizon')[0];
    const flacTrack = searchSongs(serverInstance.db, 'Crystal Echo')[0];
    assert.ok(mp3Track && flacTrack);

    const settings = getSettings(serverInstance.db);

    const badSig = await fetch(
      `${baseUrl}/stream/${mp3Track.id}?exp=9999999999&sig=deadbeef`,
      { headers: { 'CF-Connecting-IP': '203.0.113.10' } }
    );
    assert.equal(badSig.status, 403);

    const signedMp3Url = signMediaUrl(
      baseUrl,
      'stream',
      String(mp3Track.id),
      settings.hmacSecret
    );
    const rangeRes = await fetch(signedMp3Url, {
      headers: { Range: 'bytes=0-1023' },
    });
    assert.equal(rangeRes.status, 206);
    const rangeBuf = Buffer.from(await rangeRes.arrayBuffer());
    assert.equal(rangeBuf.length, 1024);

    const signedFlacUrl = signMediaUrl(
      baseUrl,
      'stream',
      String(flacTrack.id),
      settings.hmacSecret
    );
    const flacRes = await fetch(signedFlacUrl);
    assert.equal(flacRes.status, 200);
    assert.equal(flacRes.headers.get('content-type'), 'audio/mpeg');
    const mp3Bytes = Buffer.from(await flacRes.arrayBuffer());
    assert.ok(mp3Bytes.length > 500, 'Expected non-empty transcoded MP3 stream');
  });

  it('handles full Alexa Skills Kit v2 AudioPlayer lifecycle', async () => {
    const deviceId = 'amzn1.ask.device.TESTECHO';
    const ctx = { db: serverInstance.db, playback: serverInstance.playback };

    // 1. LaunchRequest
    const launchRes = await handleAlexaRequest(
      {
        context: { System: { device: { deviceId } } },
        request: { type: 'LaunchRequest' },
      },
      ctx
    );
    assert.equal(launchRes.response.shouldEndSession, false);
    assert.match(launchRes.response.outputSpeech?.text ?? '', /2 tracks ready/);

    // 2. PlayArtistIntent
    const playRes = await handleAlexaRequest(
      {
        context: { System: { device: { deviceId } } },
        request: {
          type: 'IntentRequest',
          intent: {
            name: 'PlayArtistIntent',
            slots: { artist: { name: 'artist', value: 'Synth Runner' } },
          },
        },
      },
      ctx
    );
    const playDir = playRes.response.directives?.[0] as {
      type: string;
      playBehavior: string;
      audioItem: {
        stream: { url: string; token: string; offsetInMilliseconds: number };
        metadata: { title: string; subtitle: string };
      };
    };
    assert.equal(playDir.type, 'AudioPlayer.Play');
    assert.equal(playDir.playBehavior, 'REPLACE_ALL');
    assert.ok(playDir.audioItem.stream.url.startsWith('https://test-tunnel.example.com/stream/'));
    assert.equal(playDir.audioItem.metadata.title, 'Neon Horizon');
    const firstToken = playDir.audioItem.stream.token;

    // 3. PlaybackNearlyFinished -> ENQUEUE 2nd track (Crystal Echo)
    const nearlyRes = await handleAlexaRequest(
      {
        context: { System: { device: { deviceId } } },
        request: { type: 'AudioPlayer.PlaybackNearlyFinished', token: firstToken },
      },
      ctx
    );
    const enqueueDir = nearlyRes.response.directives?.[0] as {
      type: string;
      playBehavior: string;
      audioItem: {
        stream: { expectedPreviousToken: string; token: string };
        metadata: { title: string };
      };
    };
    assert.equal(enqueueDir.type, 'AudioPlayer.Play');
    assert.equal(enqueueDir.playBehavior, 'ENQUEUE');
    assert.equal(enqueueDir.audioItem.stream.expectedPreviousToken, firstToken);
    assert.equal(enqueueDir.audioItem.metadata.title, 'Crystal Echo');

    // 4. PlaybackStopped saves offset, ResumeIntent restores exact offset
    await handleAlexaRequest(
      {
        context: { System: { device: { deviceId } } },
        request: {
          type: 'AudioPlayer.PlaybackStopped',
          token: firstToken,
          offsetInMilliseconds: 42500,
        },
      },
      ctx
    );

    const resumeRes = await handleAlexaRequest(
      {
        context: { System: { device: { deviceId } } },
        request: { type: 'IntentRequest', intent: { name: 'AMAZON.ResumeIntent' } },
      },
      ctx
    );
    const resumeDir = resumeRes.response.directives?.[0] as {
      type: string;
      audioItem: { stream: { offsetInMilliseconds: number } };
    };
    assert.equal(resumeDir.type, 'AudioPlayer.Play');
    assert.equal(resumeDir.audioItem.stream.offsetInMilliseconds, 42500);

    // 5. WhatsPlayingIntent & NextIntent & PauseIntent
    const whatsRes = await handleAlexaRequest(
      {
        context: { System: { device: { deviceId } } },
        request: { type: 'IntentRequest', intent: { name: 'WhatsPlayingIntent' } },
      },
      ctx
    );
    assert.match(whatsRes.response.outputSpeech?.text ?? '', /Neon Horizon/);

    const nextRes = await handleAlexaRequest(
      {
        context: { System: { device: { deviceId } } },
        request: { type: 'IntentRequest', intent: { name: 'AMAZON.NextIntent' } },
      },
      ctx
    );
    const nextDir = nextRes.response.directives?.[0] as {
      audioItem: { metadata: { title: string } };
    };
    assert.equal(nextDir.audioItem.metadata.title, 'Crystal Echo');

    const pauseRes = await handleAlexaRequest(
      {
        context: { System: { device: { deviceId } } },
        request: { type: 'IntentRequest', intent: { name: 'AMAZON.PauseIntent' } },
      },
      ctx
    );
    assert.equal(pauseRes.response.directives?.[0]?.type, 'AudioPlayer.Stop');
  });

  it('ships a valid Alexa interactionModel.json containing all custom intents', () => {
    const modelPath = path.resolve(process.cwd(), 'alexa', 'interactionModel.json');
    const model = JSON.parse(fs.readFileSync(modelPath, 'utf8')) as {
      interactionModel: {
        languageModel: {
          invocationName: string;
          intents: Array<{ name: string }>;
        };
      };
    };

    const intentNames = new Set(
      model.interactionModel.languageModel.intents.map((i) => i.name)
    );
    for (const required of [
      'PlaySongIntent',
      'PlayArtistIntent',
      'PlayAlbumIntent',
      'PlayPlaylistIntent',
      'PlayGenreIntent',
      'PlayRandomIntent',
      'WhatsPlayingIntent',
      'AMAZON.PauseIntent',
      'AMAZON.ResumeIntent',
      'AMAZON.NextIntent',
      'AMAZON.PreviousIntent',
      'AMAZON.ShuffleOnIntent',
      'AMAZON.LoopOnIntent',
    ]) {
      assert.ok(intentNames.has(required), `Missing intent ${required} in interactionModel.json`);
    }
  });

  it('starts via CLI entry point (node dist/server.js) even in a workspace path with spaces', async () => {
    const cliDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'localtune-cli-'));
    const cliPort = 52199;
    const serverEntry = path.resolve(process.cwd(), 'dist', 'server.js');

    const child = spawn(process.execPath, [serverEntry], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        LOCALTUNE_DATA_DIR: cliDataDir,
        PORT: String(cliPort),
      },
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    try {
      await new Promise<void>((resolve, reject) => {
        let output = '';
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for CLI server startup. Output: ${output}`));
        }, 5000);

        child.stdout.on('data', (chunk: Buffer) => {
          output += chunk.toString('utf8');
          if (output.includes('LocalTune for Alexa running at')) {
            clearTimeout(timer);
            resolve();
          }
        });

        child.stderr.on('data', (chunk: Buffer) => {
          output += chunk.toString('utf8');
        });

        child.once('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`CLI server exited prematurely with code ${code}. Output: ${output}`));
        });
      });

      const homeRes = await fetch(`http://127.0.0.1:${cliPort}/`);
      assert.equal(homeRes.status, 200);
      const html = await homeRes.text();
      assert.match(html, /<title>LocalTune for Alexa/);

      const healthRes = await fetch(`http://127.0.0.1:${cliPort}/health`);
      assert.equal(healthRes.status, 200);
    } finally {
      child.kill();
      await new Promise<void>((resolve) => {
        if (child.exitCode !== null) resolve();
        else child.once('exit', () => resolve());
      });
      fs.rmSync(cliDataDir, { recursive: true, force: true });
    }
  });

  it('supports creating playlists from library filters, selected trackIds, and bulk addTrackIds', async () => {
    const allTracksRes = await fetch(`${baseUrl}/api/tracks`);
    assert.equal(allTracksRes.status, 200);
    const { tracks } = (await allTracksRes.json()) as { tracks: Array<{ id: number; title: string }> };
    assert.equal(tracks.length, 2);

    // 1. Create playlist from filter
    const filterCreateRes = await fetch(`${baseUrl}/api/playlists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Filtered Electronic',
        filter: { genre: 'Electronic', q: 'Crystal' },
      }),
    });
    assert.equal(filterCreateRes.status, 201);
    const filterCreated = (await filterCreateRes.json()) as {
      playlist: { id: number; name: string; track_count: number };
    };
    assert.equal(filterCreated.playlist.name, 'Filtered Electronic');
    assert.equal(filterCreated.playlist.track_count, 1);

    // 2. Empty filter returns 400
    const emptyFilterRes = await fetch(`${baseUrl}/api/playlists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'No Match',
        filter: { q: 'nonexistent-xyz' },
      }),
    });
    assert.equal(emptyFilterRes.status, 400);

    // 3. Create playlist from selected trackIds, then bulk addTrackIds with deduplication
    const selectedRes = await fetch(`${baseUrl}/api/playlists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        name: 'Library Selection',
        trackIds: [tracks[0].id],
      }),
    });
    assert.equal(selectedRes.status, 201);
    const selectedJson = (await selectedRes.json()) as {
      playlist: { id: number; track_count: number };
    };
    assert.equal(selectedJson.playlist.track_count, 1);

    const bulkAddRes = await fetch(`${baseUrl}/api/playlists/${selectedJson.playlist.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        addTrackIds: [tracks[0].id, tracks[1].id, tracks[1].id],
      }),
    });
    assert.equal(bulkAddRes.status, 200);
    const bulkAddJson = (await bulkAddRes.json()) as {
      playlist: { track_count: number };
    };
    assert.equal(bulkAddJson.playlist.track_count, 2);

    // 4. Verify Music Library playlist controls are served in HTML
    const uiRes = await fetch(`${baseUrl}/`);
    assert.equal(uiRes.status, 200);
    const html = await uiRes.text();
    assert.match(html, /id="btn-create-playlist-from-filter"/);
    assert.match(html, /id="library-selection-bar"/);
    assert.match(html, /id="select-all-visible"/);
    assert.match(html, /id="library-pagination"/);
  });

  it('toggles Shuffle and Loop from /api/playback/options and applies defaults to new Echo devices', async () => {
    const updateAllRes = await fetch(`${baseUrl}/api/playback/options`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        deviceId: '__all__',
        shuffle: true,
        loopMode: 'all',
      }),
    });
    assert.equal(updateAllRes.status, 200);
    const updateAllJson = (await updateAllRes.json()) as {
      ok: boolean;
      settings: { defaultShuffle: string; defaultLoopMode: string };
    };
    assert.equal(updateAllJson.ok, true);
    assert.equal(updateAllJson.settings.defaultShuffle, 'true');
    assert.equal(updateAllJson.settings.defaultLoopMode, 'all');

    // Existing device queue from earlier test should now have shuffle=true & loopMode='all'
    const statusRes = await fetch(`${baseUrl}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusJson = (await statusRes.json()) as {
      playbackDevices: Array<{ deviceId: string; shuffle: boolean; loopMode: string }>;
    };
    const existingEcho = statusJson.playbackDevices.find(
      (d) => d.deviceId === 'amzn1.ask.device.TESTECHO'
    );
    assert.equal(existingEcho?.shuffle, true);
    assert.equal(existingEcho?.loopMode, 'all');

    // A brand-new Echo device inherits defaultShuffle & defaultLoopMode
    const newDeviceId = 'amzn1.ask.device.NEW_ECHO';
    await handleAlexaRequest(
      {
        context: { System: { device: { deviceId: newDeviceId } } },
        request: {
          type: 'IntentRequest',
          intent: {
            name: 'PlayArtistIntent',
            slots: { artist: { name: 'artist', value: 'Synth Runner' } },
          },
        },
      },
      { db: serverInstance.db, playback: serverInstance.playback }
    );
    const newSnap = serverInstance.playback.getSnapshot(newDeviceId);
    assert.equal(newSnap.shuffle, true);
    assert.equal(newSnap.loopMode, 'all');

    // Verify dashboard UI serves Shuffle & Loop controls
    const uiRes = await fetch(`${baseUrl}/`);
    const html = await uiRes.text();
    assert.match(html, /id="playback-device-select"/);
    assert.match(html, /id="btn-toggle-shuffle"/);
    assert.match(html, /id="btn-cycle-loop"/);

    // Reset defaults
    await fetch(`${baseUrl}/api/playback/options`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ deviceId: '__all__', shuffle: false, loopMode: 'off' }),
    });
  });
});
