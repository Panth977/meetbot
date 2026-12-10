# MeetBot

A self-hosted meeting bot for one person. It joins Google Meet, Microsoft Teams and Zoom calls from a link
(or from its own Google Calendar, after you approve the invite), records everything the call produces, and
turns it into transcripts with known speakers. It can also talk, chat, show images and share a web page in the
call. One web app for you, a REST + websocket API and two MCP servers for your agents.

Everything runs on your own server with `docker compose`, including speech-to-text, text-to-speech and speaker
recognition (local open-source models, no per-minute fees).

- **Calendar**: the bot's Google Calendar as a week view. Anyone can invite the bot; it joins only the meetings
  you approve (one meeting, or every meeting of a recurring series), one minute before start.
- **Live calls**: send the bot into any call with a link, watch it, make it speak or chat.
- **Meeting view**: the recording with captions, a timeline of chat, screen shares, joins/leaves and your labels,
  and a sidebar with the transcript (chat style, editable text and speaker per line), events, labels and
  Markdown notes with links to moments and areas of the video.
- **Speakers**: voiceprints that carry across meetings. Several people on one account (a room microphone) are
  told apart by voice.
- **Archive**: every call lives on disk; finished meetings can also be copied to the bot's Google Drive.
- **Rooms**: microphones, cameras and screens in a real meeting room record a meeting into the same pipeline;
  any device or the app starts it, the others follow. A QR code turns any phone into a device.
- **MCP**: `join_call`, `speak`, `send_chat`, `get_frame`, `list_calendar`, `decide_meeting`, `get_transcript`,
  `set_notes`, `add_label` and more, so an AI assistant can attend, take notes and act.

> **Licences.** MeetBot's own code is Apache-2.0. It drives [Attendee](https://github.com/attendee-labs/attendee)
> (the meeting-bot engine), which is **Elastic License 2.0**: you may run and modify it, but you may not offer it
> to others as a hosted or managed service. MeetBot does not include Attendee's code; `setup` below clones it and
> applies small patches (`patches/attendee.sh`). See [Third-party software](#third-party-software).

## How it fits together

```
                    reverse proxy (TLS)  ──  /meeting/*   ─▶ gateway      (Node: calendar, calls, API, MCP, web app)
                                         ──  /meeting/t/* ─▶ transcriber  (Node: transcripts, speakers, meeting view, MCP)
                                         ──  /bot_sso/*   ─▶ Attendee     (Google Meet bot sign-in only)
private network:
  Attendee app / worker / scheduler / streamer   headless Chrome bots that join the calls (ELv2, cloned at setup)
  Postgres, Redis, SeaweedFS (S3)                Attendee's state and recordings
  embedder                                       speech service: Whisper, IndicConformer, Kokoro TTS, ECAPA voiceprints
```

| Folder | What |
| --- | --- |
| `gateway/` | bot service: join / subscribe / emit / msg API, websocket streams, calendar sync and auto-join, rooms and their devices (`rooms.mjs`, `public/device/`), the call archive, MCP at `/meeting/mcp`, the calendar and live-calls pages |
| `transcriber/` | watches the archive, transcribes each utterance, assigns speakers, meeting data (timeline, captions, labels, notes), optional Google Drive archive, MCP at `/meeting/t/mcp` |
| `embedder/` | the local speech service (Python, CPU): voiceprints, the hybrid speech-to-text, text-to-speech |
| `speech-gpu/` | `setup.sh`: Gemma 4 on an NVIDIA GPU through llama.cpp, as a systemd user service (optional) |
| `bench/` | the speech-to-text benchmark behind the hybrid, to rerun on your own audio |
| `shared/` | login + bearer auth + a minimal MCP server (`kit.mjs`), Google service-account client (`google.mjs`), the design system (`ui.css`, `ui.js`); `prepare.sh` copies them into both services |
| `patches/attendee.sh` | the patches MeetBot needs in Attendee (re-run after every Attendee update) |
| `prepare.sh` | copies `shared/` into the services before a build |
| `bootstrap.sh` | one-time: Attendee database, user, project, API key, S3 bucket |
| `google-login.sh` | registers a Google Workspace user as the Meet bot's account (SAML SSO) |
| `examples/Caddyfile` | reverse-proxy routes |
| `tests/` | `e2e-meet.mjs` (live Google Meet test, needs a Chrome signed in as the host) and `two-voices.sh` (speaker split) |

## Requirements

- A Linux x86-64 server with Docker and Compose v2. About 1–1.5 GB of RAM per bot in a call, plus up to 5 GB
  for the speech models while they transcribe (they load on demand and unload when idle). 4+ cores recommended.
- A reverse proxy with TLS on a public host name (Caddy example included; a Cloudflare Tunnel in front works).
  Attendee's bots and Google's sign-in need to reach `/bot_sso/*` on that host.
- Optional: a Google Workspace user for the bot (signed-in bot, calendar, Drive), a Microsoft 365 user for
  Teams meetings that block guests, a Zoom Marketplace app for Zoom.

## Setup

```sh
git clone https://github.com/Panth977/meetbot && cd meetbot
git clone https://github.com/attendee-labs/attendee attendee        # the engine (ELv2)
sh patches/attendee.sh
docker build -t meetbot-attendee:local attendee
cp .env.example .env && chmod 600 .env && $EDITOR .env                # fill in the secrets
docker network create edge                                            # shared with your reverse proxy
sh prepare.sh                                                         # shared modules into both services
docker compose up -d --build
sh bootstrap.sh                                                       # Attendee user, API key, S3 bucket
```

Then add the routes from `examples/Caddyfile` to your proxy and open `https://<PUBLIC_HOST>/meeting/`. Sign in
with `ADMIN_USER` / `ADMIN_PASS`. Programs and MCP clients send `Authorization: Bearer <MEETBOT_TOKEN>`
(websocket clients that cannot set headers may add `?token=`).

To run it on a remote server from your laptop instead: keep the checkout locally and use
`DEPLOY_HOST=myserver DEPLOY_DIR=srv/meetbot ./deploy.sh [service…]` (rsync + build + up; `.env`, `data/`,
`archive/` and `attendee/` stay on the server).

Update Attendee: `cd attendee && git pull && cd .. && sh patches/attendee.sh && docker build -t meetbot-attendee:local attendee && docker compose up -d`.

### A signed-in Google Meet bot (recommended for Meet)

As a guest the bot shows up as "`BOT_NAME`" and the host must admit it every time; meetings that only allow
signed-in users refuse it. A Workspace user fixes both and gives the bot a calendar and a Drive:

1. In your Google Workspace, create a normal user for the bot (not a super admin: Google never lets super
   admins sign in through third-party SSO). Put it in its own organisational unit.
2. On the server: `sh google-login.sh bot@example.com`. It makes an SSO certificate in `data/sso/` and registers
   the account with Attendee.
3. Admin console › Security › SSO with third-party IdP: add a Legacy SSO profile with sign-in page
   `https://<PUBLIC_HOST>/bot_sso/google_meet_sign_in`, sign-out page `…/bot_sso/google_meet_sign_out`
   (the script prints both) and the certificate `data/sso/cert.pem`; assign the profile to the bot's
   organisational unit.

### Calendar and Drive (optional)

1. In a Google Cloud project, enable the Calendar and Drive APIs and create a service account with a JSON key.
   Put the key at `data/google/sa.json` (it is mounted read-only; never commit it).
2. Admin console › Security › API controls › Domain-wide delegation: add the service account's client ID with
   scopes `https://www.googleapis.com/auth/calendar` and `https://www.googleapis.com/auth/drive`.
3. Set `GOOGLE_BOT_EMAIL` (the bot user) and, if you want the archive shared with you, `DRIVE_SHARE_WITH`.

The calendar syncs every minute (and whenever you open it). Approving a meeting RSVPs "yes" for the bot;
approved meetings with a Meet, Teams or Zoom link are joined one minute before start. Finished meetings go to
the bot's Drive under `MeetBot/<date time> · <title> (<call id>)/` every 5 minutes.

**Follow your own calendars** so you don't have to invite the bot: share a calendar with the bot account
(Google Calendar › Settings › your calendar › Share with specific people › the bot · *See all event details*), then
Calendar › *Follow calendars* › the account's email. Per calendar: **Auto-join** (every meeting with a link you
haven't declined) or **Ask me** (they wait for your approval like an invite). A meeting that is on several of these
calendars is joined once. Work accounts may only allow free/busy sharing outside the company; then meeting links
are hidden and the bot can't join. API: `GET|POST /api/calendar/sources {id, mode: auto|ask}` ·
`PATCH|DELETE /api/calendar/sources/:id`; MCP `follow_calendar`.

## Bot service API (`/meeting/api`)

| Verb | Call | Notes |
| --- | --- | --- |
| join | `POST /api/join {url, name?, view?: gallery\|speaker, share?: bool, video?: bool, record?: bool}` | Only the link; logins live in `.env`. Returns `{id: "call_…", state}`. `share` reserves a browser for screen share; `video` streams per-person video frames to subscribers. |
| subscribe | `WS /api/calls/:id/subscribe?events=…` or `WS /api/subscribe` (all calls) | events: `state chat participant speech screenshare utterance emit recording` (default) plus `audio.mixed audio.participant video` or `*`. Send `{type:"audio", pcm:<base64 16-bit mono>, sample_rate:16000}` to talk back in real time, `{type:"msg", text}`, `{type:"emit", …}`. |
| emit | `POST /api/calls/:id/emit {type, …}` | `speak {text, lang: en\|hi, voice?}` · `audio {data\|url}` · `image {data\|url}` (camera) · `video {url}` · `screenshare {url}` / `page {url}` (needs `share` at join) · `stop_page` |
| msg | `POST /api/calls/:id/msg {text, to_user_uuid?}` | meeting chat |
| other | `GET /api/calls` · `GET /api/calls/:id` · `POST /api/calls/:id/leave` · `POST …/admit` · `GET …/file?path=recording.mp4` · `GET /api/calendar` · `POST /api/calendar/:id/decision` | |

Archive per call (`archive/<date>-<call id>/`, written live): `call.json`, `events.jsonl`, `chat.jsonl`,
`participants.json`, `audio/<participant>/<start-ms>.wav` + `utterances.jsonl` (one file per spoken sentence per
person), `recording.mp4`.

Empty stretches are cut from `recording.mp4` when the call ends: the wait before anyone joins, any break where
everyone left, and the tail after the last person left — whenever nobody but the bot was in the meeting for more
than `TRIM_EMPTY_S` seconds (default 10; `TRIM_PAD_S`, default 2, is kept next to people). Cuts are on keyframes
with stream copy (no re-encode: an hour trims in seconds). `trim.json` lists the kept pieces against the meeting's
real clock, so the transcript, captions and timeline stay in step. If nobody joined at all, the recording is not
kept. `TRIM_EMPTY=off` turns it off; `TRIM_IGNORE_NAMES` (comma list of name fragments, e.g. `notetaker,otter`)
makes other bots not count as people.

## Rooms

Meetings in a physical room, recorded by **devices** instead of a bot: microphones, cameras, a screen, a phone on
the table. A room has any number of devices; each one sends what it is set up for (audio, camera, screen, or a
mix) while the room's **session** runs. A session is a call like any other (`platform: "room"`, id `call_…`): it
writes the same archive folder, so transcripts, speakers, the meeting view, notes, labels, Drive and MCP work on it
unchanged, and it shows up in the calendar and in Transcripts.

- **Rooms tab** (`/meeting/rooms.html`): rooms, their devices (online, input level, what each is sending), start /
  stop, "say something in the room", room settings, and every session with its recording.
- **Any device can start or stop** the room's session; so can the web app or an agent. Every other device of the
  room learns about it at once (websocket) or on its next long poll, and starts or stops sending.
- **Two mics, one voice.** In "keep loudest" mode (default) a sentence heard by several mics is kept once, from
  the mic that heard it loudest (overlap ≥ 40 %); "keep all" keeps every copy.
- **The recording** is put together when the session ends: screen large with cameras beside it (or a camera grid),
  plus the room audio, aligned on the server clock. One MP4 like a bot's.
- **Stop** keeps taking the devices' last chunks for 10 s (MediaRecorder flushes on stop), then builds the recording; a
  session's recording can be rebuilt from the Rooms tab.
- **Noise and echo.** Each device card shows how far speech stands above the room's noise (dB, last 30 s) and
  flags noisy mics. The recording's sound is cleaned per room: *Noise* ([DeepFilterNet 3](https://github.com/Rikorose/DeepFilterNet),
  default) or *Noise + echo* (WPE dereverberation first, [nara_wpe](https://github.com/fgnt/nara_wpe)), or *Off*.
  Transcripts use `STT_DENOISE` (chosen by benchmark, see `bench/README.md`).
- **Auto-stop** after N minutes without data from any device (default 10, 0 = never).
- **Example device**: `/meeting/device/` turns any phone, tablet or laptop browser into a device. Each device in
  the Rooms tab has a QR code (`/meeting/device/#server=…&token=…`, static until you rotate the token): scan it,
  allow the mic / camera once, and the page follows the room's sessions by itself; it can also start / stop them,
  share the screen (desktop browsers), play speech and show messages it is sent. It doubles as the reference
  client for the API below (one HTML file, no build).

### People

The same engine for devices a **person** wears or carries — a collar mic, a camera, a GoPro, a phone — in its own
**People** tab (`/meeting/people.html`; ids `person_…`, the same API as rooms under `/api/people`).

- **One session per person per day** (time zone `MEETBOT_TZ`, default `TZ` or Asia/Kolkata). Devices that are
  **switched on** (the switch on each device card; rooms have it too) send whenever they are connected — no start /
  stop. The day is finished and its recording put together after midnight.
- **The recording keeps what matters**: video wherever a camera sent, and from microphones only the stretches with
  speech; gaps over `TRIM_EMPTY_S` (10 s) are left out and `trim.json` keeps the transcript in step.
- Agents: `list_people`, `get_room` (works on people too), `send_device_command`.

### Recordings made earlier (rooms and people)

A device that recorded offline (a GoPro, a phone without network, a recorder in a docking station) uploads its
files later, and so can you: drag files onto a room or person in the web app, or let the bot watch a **Drive
folder** (share it with the bot account; new audio / video files are imported every `DRIVE_IMPORT_MS`, 5 min).

- Each file is placed by **when it was recorded**: `t0` from the sender, else the file's own creation time
  (`creation_time` tag: cameras and phones write it), else its modified time minus its length.
- A person's file goes into **that day**; a room's into the session it overlaps, or a new (finished) session.
- Its sound is cut into sentences and transcribed like live audio (as "<device> · upload", the person, or
  "Upload"); the session's recording is rebuilt once nothing new has come in for 90 s, and re-uploaded to Drive.
- The example device page has **Record offline, sync later**: it records into the browser (IndexedDB) and uploads
  when it is online again.
- The device page is an installable app (**Recorder**: manifest + service worker; Chrome › *Install app* or the
  page's own *Install* button). It opens without network, so it can record offline. On a person's phone it has a
  big **Start / Stop recording** and the Mic / Camera / Screen choice; the web app has the same per device (tap a
  chip to choose what it records, *Start all* / *Stop all* on a person). Devices can do it too: `POST /api/dev/enable {on, caps}`.

Upload in pieces (edge proxies cap one request near 100 MB): `POST …/upload?uid=<file id>&seq=0,1,2…&last=1&name=&mime=&t0=&last_modified=`
with the bytes as the body (≤ 64 MB per piece). The same `uid` again resumes, or returns the finished import.

### Device API (`/meeting/api/dev`)

Authenticate with the device's token: `Authorization: Bearer mbd_…` (or `?token=` where headers are impossible).
CORS is open, so a device page may live anywhere.

| Verb | Call | Notes |
| --- | --- | --- |
| state | `GET /api/dev/me` | `{server_time, device {id, name, caps}, room, session {id, started_at, started_by} \| null, record, want {audio, cam, screen}, audio {rate:16000, format:"s16le"}, commands []}` |
| long poll | `GET /api/dev/poll?wait=25&session=<id\|none>&after=<seq>` | returns at once when the session differs from `session` or a command is waiting, otherwise after `wait` s. For devices without websockets. |
| push | `WS /api/dev/ws` | the same state object whenever it changes; send `{type:"ack", seq, result}`, `{type:"hb", …}`, `{type:"start"}`, `{type:"stop"}` |
| start / stop | `POST /api/dev/start` · `POST /api/dev/stop` | start (or join) / stop the room's session |
| heartbeat | `POST /api/dev/hb {level 0–1, streaming {audio,cam,screen}, battery, rssi, firmware, note}` | shown in the Rooms tab; polling counts as a heartbeat too |
| audio | `WS /api/dev/audio?session=<id>&rate=16000` | binary frames of 16-bit little-endian mono PCM at 16 kHz (100 ms frames work well). Send a text frame `{"type":"clock","t":<server-clock ms of the next sample>,"n":<samples sent so far>}` first and every few seconds: samples are then placed by the device's clock, so network stalls don't shift the audio. |
| audio | `POST /api/dev/audio?session=<id>&t=<server ms of the first sample>` | the same as one chunk per request (simple microcontrollers) |
| media | `POST /api/dev/media?session=<id>&track=cam\|screen\|av\|audio&seg=<id>&seq=<n>&t0=<server ms>&t1=<server ms>&mime=video/webm` | body = the next MediaRecorder chunk (WebM or MP4). Chunks of one `seg` are appended in `seq` order: a resend is ignored, a gap gets `409 {next_seq}`. `t1` = when the chunk's end was recorded (a device that was offline sends late). `av` / `audio` tracks are also decoded and transcribed live, and the recording takes its sound from them (mic and camera in one `av` file never drift apart). |
| media end | `POST /api/dev/media/end?session=<id>&track=…&seg=…` | a segment is finished (e.g. screen share stopped) |
| ack | `POST /api/dev/ack {seq, result}` | a command was carried out |
| blob | `GET /api/dev/blob/<name>.wav` | files commands point at (speech) |
| upload | `POST /api/dev/upload?uid=&seq=&last=1&name=&mime=&t0=` | a file recorded earlier, in pieces (see above) |
| on / off | `POST /api/dev/enable {on, caps?}` | the device starts / stops itself and may say what to send |

Use the device clock offset from `server_time` (e.g. `server_time - (sent + received) / 2`) for `t0` / `t`.
Send audio one way per device (raw PCM *or* an `av` / `audio` track), not both.

**Commands** reach devices through the same state: built in are `play {url}` (speech from `speak`), `message
{text}`, `show {url}`, `start`, `stop`; any other `type` with your own fields is passed through as-is (an LED, a
display, a relay…). Devices acknowledge with `ack`.

### Rooms API (signed in / `MEETBOT_TOKEN`)

`GET /api/rooms` · `POST /api/rooms {name}` · `GET|PATCH|DELETE /api/rooms/:id {name, mic_mode: loudest|all, idle_stop_min}` ·
(people: `/api/people`, same calls) · `POST /api/rooms/:id/upload?…` (a file, in pieces) · `POST /api/rooms/:id/drive {folder}` (watch a Drive folder; empty = stop) ·
`PATCH /api/devices/:id {enabled}` (switch a device on / off) ·
`POST /api/rooms/:id/devices {name, caps {audio, cam, screen}}` (returns `token` + `page_url`) ·
`POST /api/rooms/:id/start|stop` · `POST /api/rooms/:id/commands {type, …, to?: online|audio|cam|screen}` ·
`GET|PATCH|DELETE /api/devices/:id` · `POST /api/devices/:id/rotate` (new token; old QR codes stop working) ·
`POST /api/devices/:id/commands {type, …}`. A live session also accepts the call verbs: `emit speak` (devices play
it), `msg` (a message on the devices), `leave` (stop). Subscribers of `/api/calls/:id/subscribe` get its
`utterance`, `participant` and `state` events like any call.

MCP (`/meeting/mcp`): `list_rooms`, `get_room`, `start_room_session`, `stop_room_session`, `send_device_command`.

## Transcripts and speakers

Every utterance is transcribed locally by a **hybrid** of open models, chosen by benchmark on real Gujarati +
English meetings ([`bench/README.md`](bench/README.md)):

1. [Silero VAD](https://github.com/snakers4/silero-vad) cuts the audio at pauses into pieces of at most 25 s.
2. [SpeechBrain VoxLingua107](https://huggingface.co/speechbrain/lang-id-voxlingua107-ecapa) tells English from
   Indian languages.
3. English → [faster-whisper](https://github.com/SYSTRAN/faster-whisper) `small`. Indian languages → AI4Bharat
   [IndicConformer](https://huggingface.co/ai4bharat/indic-conformer-600m-multilingual) (22 languages; RNNT, CTC
   when RNNT returns nothing; `STT_INDIC_DEFAULT`, e.g. `gu`).
4. When IndicConformer's text is too thin for the length of the piece (English-heavy, code-mixed or far
   speech), [Gemma 4 E2B](https://huggingface.co/google/gemma-4-E2B-it) transcribes it instead. Gemma runs in
   llama.cpp's `llama-server` on an NVIDIA GPU (`sh speech-gpu/setup.sh`, a 4 GB card is enough), or any
   OpenAI-compatible server with audio input; set `GEMMA_URL`. Without it, steps 1–3 still run on the CPU.

On the benchmark's real meetings this cut the error score from 64 to 40 and empty lines from 44 % to 0, with the
same accuracy on clean Gujarati. `STT_PIPELINE=indic|gemma|whisper` picks a single engine instead. By default the
CPU models wait until no meeting bot is in a call (`STT_DURING_CALLS=true` to change); `STT_ENGINE=sarvam` uses
the paid Sarvam API instead.

Each line's voice is embedded (SpeechBrain ECAPA) and assigned to a **speaker**, a person known across meetings:
platform name match (checked against the voice), else a voice match ≥ `VOICE_MATCH` (0.72), else a new speaker.
Corrections teach the voiceprint. Several people on one account are split by voice: same voice
(≥ `VOICE_SAME` 0.5) → same speaker, clearly different (< `VOICE_SPLIT` 0.3) → "<name> · voice N" (rename it once).
Every edit is kept in a history.

Speech for `speak` comes from [Kokoro](https://github.com/thewh1teagle/kokoro-onnx) (English, Hindi).

## Limits

- **Google Meet**: a guest bot must be admitted by the host. A signed-in bot from the same organisation as the
  meeting joins directly; from outside, the host admits it once per meeting.
- **Teams** meetings that block anonymous users need `TEAMS_LOGIN=true` and a bot Microsoft 365 login.
- **Zoom** needs a Zoom Marketplace app (Meeting SDK) and an on-behalf-of token: the bot can only stay while
  its owner is in the call (Zoom's rule since March 2026).
- Speaker splitting on one shared microphone works well on clean audio; real rooms are harder.
- Rooms: phones cannot share their screen from a browser (use a desktop browser or your own device); the
  example page must stay open (it keeps the screen awake where the browser allows).
- Recording people may require their consent where you live. The bot announces itself by name; tell people.

## Third-party software

| Component | Licence | How it is used |
| --- | --- | --- |
| [Attendee](https://github.com/attendee-labs/attendee) | Elastic License 2.0 | cloned at setup, patched by `patches/attendee.sh`, never redistributed here |
| [faster-whisper](https://github.com/SYSTRAN/faster-whisper) + Whisper weights | MIT | speech-to-text (English, language detection) |
| [IndicConformer 600M](https://huggingface.co/ai4bharat/indic-conformer-600m-multilingual) (AI4Bharat) | MIT | speech-to-text (Indian languages); `IC_MODEL` points at a public copy of the gated repo by default |
| [SpeechBrain](https://github.com/speechbrain/speechbrain) + `spkrec-ecapa-voxceleb` | Apache-2.0 | speaker embeddings |
| [Gemma 4 E2B](https://huggingface.co/google/gemma-4-E2B-it) via [llama.cpp](https://github.com/ggml-org/llama.cpp) | Apache-2.0 / MIT | speech-to-text for code-mixed and English-heavy speech (optional, GPU) |
| [Silero VAD](https://github.com/snakers4/silero-vad) | MIT | cutting speech at pauses |
| [DeepFilterNet 3](https://github.com/Rikorose/DeepFilterNet) | MIT / Apache-2.0 | removing background noise |
| [nara_wpe](https://github.com/fgnt/nara_wpe) | MIT | removing room echo (dereverberation) |
| [noisereduce](https://github.com/timsainb/noisereduce) | MIT | spectral gating (alternative clean-up) |
| [SpeechBrain VoxLingua107 ECAPA](https://huggingface.co/speechbrain/lang-id-voxlingua107-ecapa) | Apache-2.0 | language identification |
| [Kokoro](https://huggingface.co/hexgrad/Kokoro-82M) via [kokoro-onnx](https://github.com/thewh1teagle/kokoro-onnx) | Apache-2.0 / MIT | text-to-speech |
| [SeaweedFS](https://github.com/seaweedfs/seaweedfs) | Apache-2.0 | S3 storage for recordings |
| PostgreSQL, Redis (official images) | their own licences | Attendee's database and queue |
| [ws](https://github.com/websockets/ws) | MIT | websockets in the gateway |
| [QR Code Generator](https://github.com/kazuhikoarase/qrcode-generator) (Kazuhiko Arase) | MIT | QR codes for room devices (`shared/qrcode.js`) |

Models are downloaded on first use into `data/models/` and are not part of this repository.

## License

Apache-2.0 for the code in this repository (see `LICENSE`). Attendee and the models keep their own licences.
