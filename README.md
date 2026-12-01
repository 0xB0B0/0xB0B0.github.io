# LocalTune for Alexa

A 100% clean-room, self-hosted, **zero-subscription** local music server and Amazon Alexa `AudioPlayer` skill written in Node.js + TypeScript. Stream your personal music library (`.mp3`, `.m4a`, `.aac`, `.flac`, `.ogg`, `.opus`, `.wav`, `.wma`) and `.m3u` / `.m3u8` / iTunes `Library.xml` playlists directly to your Amazon Echo devices at **\$0/month**.

---

## Features

- **Zero Subscriptions & No Cloud Intermediaries**: You host both the media server and your own private Alexa skill in Development/Testing mode on your Amazon account.
- **Full Library Indexer & Watcher**:
  - Parses ID3/Vorbis/MP4 metadata and deduplicates embedded album artwork via `music-metadata`.
  - Built-in SQLite + FTS5 full-text & fuzzy Levenshtein voice search (`node:sqlite`, zero native compilation).
  - Automatic real-time folder watching (`chokidar`).
  - Imports `.m3u` / `.m3u8` playlists and Apple iTunes `Library.xml` playlists.
- **On-the-Fly FFmpeg Transcoding & HTTP Range Streaming**:
  - Native Alexa formats (`.mp3`, `.m4a`, `.aac`) stream directly with byte-range (`206 Partial Content`) support.
  - Lossless/other formats (`.flac`, `.ogg`, `.opus`, `.wav`, `.wma`) transcode cleanly to MP3 via `ffmpeg`.
- **Official Alexa Skills Kit (ASK) v2 `AudioPlayer`**:
  - Supports `PlaySongIntent`, `PlayArtistIntent`, `PlayAlbumIntent`, `PlayPlaylistIntent`, `PlayGenreIntent`, `PlayRandomIntent`, `WhatsPlayingIntent`.
  - Supports `Pause`, `Resume` (with saved playback offset), `Stop`, `Next`, `Previous`, `StartOver`, `ShuffleOn/Off`, `LoopOn/Off`, `PlaybackNearlyFinished` gapless track enqueuing, and `PlaybackController` hardware/app buttons.
  - Verifies Amazon's official request signatures & timestamps (`ask-sdk-express-adapter`) and signs all stream/artwork URLs with expiring HMAC-SHA256 tokens.
- **Locked-Down Local Dashboard**:
  - The web UI (`/`) and management API (`/api/*`) strictly allow **only direct loopback requests** and reject any request carrying tunnel/proxy forwarding headers (`CF-Connecting-IP`, `CF-Ray`, `X-Forwarded-For`, etc.), so exposing `http://127.0.0.1:52050` via Cloudflare Tunnel never exposes your admin UI to the internet.

---

## 1. Prerequisites

- **Node.js 22+** (Node 26 already installed)
- **FFmpeg** on `PATH` (already installed; required for FLAC/OGG/WAV transcoding)
- **Cloudflare Tunnel (`cloudflared`)** for a free HTTPS endpoint:
  ```powershell
  winget install Cloudflare.cloudflared
  ```

---

## 2. Build & Start LocalTune

```powershell
npm install
npm run build
npm start
```

Open the local web dashboard in your browser:
`http://127.0.0.1:52050`

1. Go to **Folders** and add one or more music directories (e.g., `D:\Music`).
2. Click **Scan Library** to index tracks, artwork, and `.m3u`/`.m3u8` playlists.
3. Use the **Library** tab or **Alexa Setup & Simulator** tab to test voice queries and audio playback right in your browser.

---

## 3. Expose a Free HTTPS Endpoint with Cloudflare Tunnel

Amazon Alexa requires an `https://` endpoint with a valid TLS certificate.

### Option A: Quick Free Test Tunnel (no Cloudflare account required)
```powershell
cloudflared tunnel --url http://127.0.0.1:52050
```
Copy the `https://*.trycloudflare.com` URL printed in the terminal (note: quick tunnel URLs change when restarted).

### Option B: Permanent Free Named Tunnel (recommended)
If you have a domain on Cloudflare's free plan:
```powershell
cloudflared tunnel login
cloudflared tunnel create localtune
cloudflared tunnel route dns localtune alexa-music.yourdomain.com
cloudflared tunnel run --url http://127.0.0.1:52050 localtune
```

Then open **Settings** in the LocalTune dashboard (`http://127.0.0.1:52050`) and set **Public Base URL** to your `https://...` URL (without a trailing slash), then click **Save Settings**.

Verify the tunnel from any browser by visiting `https://<your-tunnel-domain>/health` — it should return `{"ok":true,"service":"localtune-alexa"}`. (Visiting `https://<your-tunnel-domain>/` will return `403 Forbidden` by design.)

---

## 4. Create Your Free Personal Alexa Skill

1. Sign in to the [Amazon Developer Console](https://developer.amazon.com/alexa/console/ask) using the **same Amazon account** linked to your Echo devices. (A standard developer account is free.)
2. Click **Create Skill**:
   - Name: `LocalTune`
   - Primary locale: `English (US)` (or your preferred English locale)
   - Choose **Custom** model and **Provision your own** backend.
3. Enable the **Audio Player** interface:
   - In the left sidebar, open **Build → Interfaces** and toggle **Audio Player** ON, then click **Save Interfaces**.
4. Import the Interaction Model:
   - Open **Build → Interaction Model → JSON Editor**.
   - Copy the JSON from the **Alexa Setup & Simulator** tab in your LocalTune dashboard (or from `alexa/interactionModel.json`).
   - Paste it into the JSON Editor, click **Save Model**, then click **Build Model**.
5. Configure the HTTPS Endpoint:
   - Open **Build → Endpoint**, select **HTTPS**.
   - Set **Default Region** to `https://<your-tunnel-domain>/alexa`.
   - Choose SSL certificate type: **My development endpoint is a sub-domain of a domain that has a wildcard certificate from a certificate authority** (valid for both `*.trycloudflare.com` and Cloudflare-proxied custom domains).
   - Click **Save Endpoints**.
6. Enable Testing on Your Echo Devices (Permanent \$0/month Personal Use):
   - Open the **Test** tab at the top of the Alexa Developer Console.
   - Change **Skill testing is enabled in:** from *Off* to **Development**.
   - Do **not** submit the skill for public certification — keeping a custom skill in **Development** mode keeps it permanently active on all Echo devices registered to your Amazon account at zero cost!
   - *(Optional security hardening)* Copy your **Skill ID** (`amzn1.ask.skill....`) from the Developer Console and paste it into **Allowed Skill ID** in LocalTune Settings.

---

## 5. Voice Command Examples

Assuming your invocation name is `local tune`:
- *"Alexa, open local tune"*
- *"Alexa, ask local tune to play Bohemian Rhapsody"*
- *"Alexa, ask local tune to play artist Daft Punk"*
- *"Alexa, ask local tune to play album Discovery"*
- *"Alexa, ask local tune to play playlist Road Trip"*
- *"Alexa, ask local tune to play electronic music"*
- *"Alexa, ask local tune to shuffle my music"*
- *"Alexa, next"* / *"Alexa, previous"* / *"Alexa, pause"* / *"Alexa, resume"* / *"Alexa, stop"*
- *"Alexa, shuffle on"* / *"Alexa, loop on"*
- *"Alexa, ask local tune what's playing"*

---

## 6. Auto-Start on Windows Login

To run LocalTune automatically in the background whenever you sign in to Windows:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-startup.ps1 -Action install
```

Or include a named Cloudflare Tunnel:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-startup.ps1 -Action install -TunnelName localtune
```

To remove the scheduled tasks:

```powershell
powershell -ExecutionPolicy Bypass -File .\scripts\install-startup.ps1 -Action remove
```
