# MeetBot

A self-hosted meeting bot for one person: it joins Google Meet, Teams and Zoom calls, records them,
transcribes them with local speech models, knows speakers by voice, and gives agents an API and two MCP
servers. What the product is, screen by screen: `knowledge/index.html` (Product Knowledge; read it first).

This repository is the whole product (`github.com/Panth977/meetbot`, branch `main`). All paths below are relative
to its root. On the owner's Mac it sits at `MeetBot/devbox`.

## Where things are

| Path | What | Rule |
| --- | --- | --- |
| `gateway/` | Node service: calls, calendar, rooms/people/devices, archive, web app, MCP `/meeting/mcp` | |
| `transcriber/` | Node service: transcripts, speakers, meeting view, Drive archive, MCP `/meeting/t/mcp` | |
| `embedder/` | Python speech service (STT, TTS, voiceprints, denoise) | |
| `shared/` | `kit.mjs`, `google.mjs`, `ui.css`, `ui.js`, `qrcode.js`: edit these, never the copies | `prepare.sh` copies them into `gateway/` and `transcriber/`; the copies are git-ignored |
| `patches/attendee.sh` | the only way MeetBot changes Attendee | |
| `local/` | owner's private deployment notes and tools | git-ignored; read, never publish |
| `knowledge/` | Product Knowledge (HTML, one video per page) | |
| `attendee/` (next to `compose.yaml`) | upstream Attendee checkout (ELv2), its own git repo; on the server it is cloned into the compose folder, on the Mac it sits outside this repository at `../attendee` | never edit; change it only through `patches/attendee.sh` |

Outside this repository, in the `MeetBot/` folder around it: the first prototype (`meetbot`, `compose.yaml`,
`scripts/`, `README.md`, `recordings/`, `.env`), stopped. Never edit it, never run it.

## Build, run, test

```sh
sh prepare.sh                       # ALWAYS before a build: copies shared/ into both services
docker compose build [service]      # gateway, transcriber, embedder (the Attendee image is built from ./attendee)
docker compose up -d [service]
```

- Runtime: Node 24 in the images (`node:24-bookworm-slim`), no framework, `node:sqlite`; the gateway's only
  dependency is `ws`. Python 3.11 for the embedder. Front end: plain HTML + inline JS, no build step.
- Syntax check without Docker: `node --check gateway/server.mjs` (and every changed `.mjs`),
  `python3 -m py_compile embedder/server.py`.
- Local smoke run without Docker (Node ≥ 22.13; no bot can join, there is no Attendee): copy the repository to a
  scratch folder, run `sh prepare.sh` and `npm install` in `gateway/` there, then start `gateway/server.mjs` (PORT 8080)
  and `transcriber/server.mjs` (PORT 8081) with `ADMIN_USER`, `ADMIN_PASS`, `SESSION_SECRET`, `MEETBOT_TOKEN`, and
  `DB_PATH` / `ARCHIVE_DIR` pointing into the scratch folder. The pages expect the `/meeting/` and `/meeting/t/`
  prefixes (see `examples/Caddyfile`). Never point `DB_PATH` or `ARCHIVE_DIR` into the repository.
- Tests: there are no unit tests and no CI. New logic gets a `node:test` test under `tests/` that runs without Docker
  (`node --test tests/`). `tests/e2e-meet.mjs` (live Google Meet) and `tests/two-voices.sh` (speaker split) run only
  on the server, against the live stack.
- Deploy: `./deploy.sh [service…]` rsyncs to the devbox and rebuilds there. **Only the owner deploys.**

## Releases and shipping

- Versions are `0.N2.N3` (major 0). The baseline is tagged `v0.1.0`; the first release is `0.2.0`.
- The version sits in four places; a release bumps all of them together: `gateway/package.json`,
  `transcriber/package.json`, `const VERSION` in `gateway/server.mjs`, `const VERSION` in `transcriber/server.mjs`.
- A release is committed on `main`, tagged `v<version>`, and shipped by pushing the branch and the tag only:
  `git push origin main && git push origin v<version>`. Nothing else: no deploy, no publish, no other branch.

## Rules for agents

- Only the release lead commits, tags and pushes, as above. Other agents never commit, push or tag.
- Never deploy; never run `deploy.sh`, `bootstrap.sh`, `google-login.sh` or `speech-gpu/setup.sh`; never ssh to the devbox.
- Never read out, print or commit secrets: `.env` files, `data/` (Google service-account key, SSO certs), tokens.
- Never edit `attendee/`, the git-ignored copies made by `prepare.sh`, or the prototype outside this repository.
- Leave the untracked `gateway/oidc.mjs` and the `sso-oidc` branch alone unless the owner asks.
- Keep the code's style: single-file services, routing by `if (p === …)`, SQLite with `CREATE TABLE IF NOT EXISTS`
  plus `ALTER TABLE … ADD COLUMN` in try/catch for new columns (there is no migration tool), behaviour described in
  the comment at the top of each module, plain short English in comments, README and UI.
- A new setting goes into `.env.example` with a comment, and into the README if users set it.
- Recording people needs their consent; the bot always joins under a visible name. Attendee is ELv2: nothing may make
  MeetBot a hosted service for others.
