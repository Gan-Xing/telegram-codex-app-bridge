# telegram-codex-app-bridge

Use Telegram to control a local AI coding engine. The same codebase now supports two single-engine deployment modes:

- `codex`: bridges to `codex app-server`
- `gemini`: bridges to `gemini -p --output-format stream-json`

The runtime model is fixed:

- one bot = one engine
- one instance = one `.env.*` file
- one topic = one bot
- no runtime engine switching inside a topic

## What works

- Private chat or topic-aware group control for one allowed Telegram user
- Separate Codex and Gemini instances on the same host
- Sticky chat/topic binding, queued follow-ups, staged attachments, and restart-safe recovery
- Guided plan flow for Codex bots with confirm-or-revise gating
- Native Codex Goal control from Telegram with `/goal`
- Provider-aware `/help`, `/status`, `/settings`, and slash-command registration
- User-service deployment for Linux (`systemd --user`), macOS (`launchd`), and Windows (`WinSW`)

## Engine differences

Both engines share the same Telegram shell, but the capabilities are intentionally not identical.

| Capability | Codex bot | Gemini bot |
| --- | --- | --- |
| Plain-text turns | Yes | Yes |
| Attachment staging | Yes | Yes |
| Queue and interrupt | Yes | Yes |
| `/threads` and `/open` | Yes | No |
| `/reveal` into local desktop host | Yes | No |
| Native `/goal` control | Yes | No |
| Guided plan mode | Full | No |
| Approval controls | Full | No |
| Rate-limit snapshot in `/status` | Yes | No |
| `/reconnect` | Yes | No |

The bridge does not try to fake missing Gemini features. Unsupported commands are hidden from Gemini slash menus and rejected with a clear reply if called directly.

## Requirements

- Linux, macOS, or Windows
- Node.js 24+
- One Telegram bot token per instance
- Your Telegram numeric user id
- For `codex` instances:
  - authenticated `codex` CLI
- For `gemini` instances:
  - authenticated `gemini` CLI

Windows services are installed through the bundled PowerShell scripts. The installer writes your current profile paths into the service environment so existing Codex or Gemini CLI auth can still resolve from the same Windows user profile. Foreground mode is still useful for first-run diagnostics, but production Windows deployments should use the service install flow.

## Instance layout

Recommended naming:

- `linux144-codex`
- `linux144-gemini`

Recommended bot topology in one Telegram group:

- `Linux144bot` -> Codex topic
- `Glinux144bot` -> Gemini topic

Each topic should belong to exactly one bot. Do not share a topic across bots.

## Quick start

Install dependencies once:

```bash
npm install
```

Create one env file per instance:

```bash
cp .env.example .env.codex
cp .env.example .env.gemini
```

Build and run a foreground instance:

```bash
ENV_FILE=.env.codex npm run build
ENV_FILE=.env.codex npm run doctor
ENV_FILE=.env.codex npm run serve
```

For Gemini:

```bash
ENV_FILE=.env.gemini npm run build
ENV_FILE=.env.gemini npm run doctor
ENV_FILE=.env.gemini npm run serve
```

Windows PowerShell foreground start:

```powershell
$env:ENV_FILE=".env.codex"
npm run build
$env:ENV_FILE=".env.codex"
npm run doctor
$env:ENV_FILE=".env.codex"
npm run serve
```

For Gemini on Windows:

```powershell
$env:ENV_FILE=".env.gemini"
npm run build
$env:ENV_FILE=".env.gemini"
npm run doctor
$env:ENV_FILE=".env.gemini"
npm run serve
```

If the Codex CLI was installed through the Microsoft Store and the default `codex` command is not directly executable from Node, set `CODEX_CLI_BIN` in your env file to a directly runnable `codex.exe` path.

## Example env files

Codex bot:

```dotenv
BRIDGE_ENGINE=codex
BRIDGE_INSTANCE_ID=linux144-codex
TG_BOT_TOKEN=123456:codex-token
TG_ALLOWED_USER_ID=123456789
TG_ALLOWED_CHAT_ID=-1001234567890
TG_ALLOWED_TOPIC_ID=101
DEFAULT_CWD=/home/ubuntu/dev
CODEX_CLI_BIN=/home/ubuntu/.local/bin/codex
CODEX_APP_AUTOLAUNCH=false
CODEX_APP_SYNC_ON_OPEN=true
CODEX_APP_SYNC_ON_TURN_COMPLETE=false
```

Gemini bot:

```dotenv
BRIDGE_ENGINE=gemini
BRIDGE_INSTANCE_ID=linux144-gemini
TG_BOT_TOKEN=123456:gemini-token
TG_ALLOWED_USER_ID=123456789
TG_ALLOWED_CHAT_ID=-1001234567890
TG_ALLOWED_TOPIC_ID=202
DEFAULT_CWD=/home/ubuntu/dev
GEMINI_CLI_BIN=/home/ubuntu/.local/bin/gemini
GEMINI_DEFAULT_MODEL=gemini-2.5-pro
GEMINI_MODEL_ALLOWLIST=gemini-2.5-pro,gemini-2.5-flash
GEMINI_HEADLESS_TIMEOUT_MS=300000
```

## Service install

Service install is supported on Linux, macOS, and Windows.

Linux user service:

```bash
ENV_FILE=.env.codex ./scripts/service/install.sh
ENV_FILE=.env.gemini ./scripts/service/install.sh
```

Useful service commands:

```bash
ENV_FILE=.env.codex ./scripts/service/status.sh
ENV_FILE=.env.codex ./scripts/service/logs.sh
ENV_FILE=.env.codex ./scripts/service/restart-safe.sh

ENV_FILE=.env.gemini ./scripts/service/status.sh
ENV_FILE=.env.gemini ./scripts/service/logs.sh
ENV_FILE=.env.gemini ./scripts/service/restart-safe.sh
```

`restart-safe.sh` and `restart-safe.ps1` are instance-aware. They build, restart only the targeted service, wait for `running=true` and `connected=true`, then send a Telegram callback back to the latest active scope.

macOS install uses the same `ENV_FILE` pattern:

```bash
ENV_FILE=.env.codex ./scripts/service/install.sh
```

Windows PowerShell service install:

```powershell
$env:ENV_FILE=".env.codex"
npm run build
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\service\install.ps1
```

Run the installer from an elevated PowerShell session.

Useful Windows service commands:

```powershell
$env:ENV_FILE=".env.codex"
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\service\status.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\service\logs.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\service\restart-safe.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\service\stop.ps1
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\service\uninstall.ps1
```

The Windows installer downloads `WinSW-x64.exe` from the official WinSW GitHub releases on first install. Set `WINDOWS_SERVICE_WRAPPER_PATH` to use a pre-downloaded wrapper binary instead, or `WINDOWS_SERVICE_WRAPPER_URL` to pin a specific release URL.

## Telegram setup

1. Create one bot token per engine with `@BotFather`.
2. Put each token into its own env file.
3. Set the same `TG_ALLOWED_USER_ID` for both instances if one operator controls both.
4. If you use a shared group:
   - set the same `TG_ALLOWED_CHAT_ID`
   - give each bot its own `TG_ALLOWED_TOPIC_ID`
5. Disable privacy mode and re-add the bot if natural-language group messages do not arrive.

## Commands

Shared commands:

- `/help`
- `/status`
- `/new`
- `/models`
- `/settings`
- `/queue`
- `/where`
- `/interrupt`
- `/restart`

Codex-only commands:

- `/threads`
- `/open`
- `/guide`
- `/permissions`
- `/mode`
- `/plan`
- `/goal`
- `/reconnect`
- `/reveal`
- `/tier`
- `/fast`
- `/effort`

### Codex settings and approvals

Tested with Codex app-server 0.180.0. Use `/models` to check the current model's options. `/effort <level>` accepts the levels advertised by that model, including `max`, `ultra` and `persistent` when available. Use `/effort default` to reset the override.

The bridge selects the user as the Codex approval reviewer. Command buttons reflect the decisions offered by the server. Separate permission requests can grant the displayed access for the current turn only. The bridge declines permission sets it cannot safely display, and does not forward secret input questions to Telegram.

## Guided plan flow

Codex bots can run a Telegram-adapted guided plan loop:

1. Draft a plan without executing.
2. Render one live plan card as the plan evolves.
3. Ask you to `Continue`, `Revise`, or `Cancel`.
4. After confirmation, continue execution and request focused structured input when needed.
5. Recover pending plans after restart. Codex approval and input cards belong to a live connection; stale requests are retired, not replayed.

Gemini bots do not expose this flow in v1.

## Codex Goal flow

Codex bots can manage the native Codex app-server goal for the current thread:

- `/goal` shows the current thread goal.
- `/goal <objective>` sets an active goal. If no thread is bound yet, the bridge starts a new thread first.
- `/goal edit <objective>` updates the existing objective without resuming a paused or completed goal.
- `/goal pause` stops further automatic turns. To stop the current turn too, send `/interrupt` after pausing. Interrupting alone does not pause the goal.
- `/goal resume` reactivates the goal. Pausing and resuming preserve the existing token budget.
- `/goal clear` removes the upstream goal and retires the card.

Activating a goal can start work immediately. If plan confirmation is enabled in plan mode, finish the plan flow or switch to `/mode default` first. Telegram tracks automatic turns for goals activated from the current connection. Viewing a goal does not take control of work started elsewhere.

Codex is the source of truth. The bridge caches the last rendered objective, status, usage, timestamps and card message ID per Telegram chat/topic, provider profile and thread. Objectives can contain up to 4000 characters. Only the card preview is shortened; for longer instructions put them in a file and reference its path.

## Attachments

Telegram attachments are staged first instead of being forced into the same turn immediately.

- Albums are merged into one saved batch.
- The bridge replies with saved paths and metadata.
- Your next plain-text message can consume that batch automatically.
- You can also trigger `Analyze now` or clear the batch.

This behavior is shared by Codex and Gemini.

## Topic rules

- One topic should contain one bot only.
- Keep Codex and Gemini in separate topics.
- Do not reuse one topic when you replace a bot unless you also update the env binding and restart that instance.
- If several bots share one group, prefer topic names that already show the engine, for example:
  - `linux144-codex`
  - `linux144-gemini`

## Smoke checklist

Per instance:

1. `/status` shows the correct engine and instance id.
2. `/help` exposes only the commands that engine supports.
3. Plain-text turn works.
4. `/interrupt` stops an active turn.
5. A follow-up message queues and resumes.
6. A Telegram image or file is staged and then consumed on the next message.
7. `/restart` restarts only that instance.

Extra Codex checks:

1. `/threads` and `/open` work.
2. `/mode` enters plan mode.
3. Guided plan confirmation, revise, and cancel all work.
4. `/goal <objective>`, `/goal pause`, `/goal resume`, and `/goal clear` work.
5. `/reconnect` refreshes the Codex session.

Extra Gemini checks:

1. Gemini topic responds only through the Gemini bot.
2. Codex-only commands are hidden from slash suggestions.
3. Calling a Codex-only command manually returns a clear unsupported message.

Shared-group checks:

1. Codex bot ignores the Gemini topic.
2. Gemini bot ignores the Codex topic.
3. Both services can run at the same time without sharing state files.

## Finding chat and topic ids

To discover `TG_ALLOWED_CHAT_ID` and `TG_ALLOWED_TOPIC_ID`:

1. Stop the target instance.
2. Send a message in the target group or topic.
3. Open:

```text
https://api.telegram.org/bot<YOUR_BOT_TOKEN>/getUpdates
```

4. Read:
   - `message.chat.id` -> `TG_ALLOWED_CHAT_ID`
   - `message.message_thread_id` -> `TG_ALLOWED_TOPIC_ID`

If the instance is still polling, it may consume the update before you inspect it.
