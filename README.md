# Fanqie Library

A self-hosted downloader, reader and update checker for Fanqie (番茄小说) novels.
It runs as a single Bun + TypeScript process with SQLite storage and serves a
local web UI.

- Add books by ID or link, then download every chapter anonymously (no account)
- Get new chapters automatically on a schedule
- Read in the browser, including line comments (段评) and chapter comments
- Browse rankings and categories, and search
- Export to TXT or EPUB

![Library](screenshots/library.png)
![Discover](screenshots/discover.png)
![Book](screenshots/book.png)
![Reader](screenshots/reader.png)

## Setup

Requires [Bun](https://bun.sh) 1.3+.

```bash
git clone https://github.com/octo-kumo-bot/fanqie.git
cd fanqie
bun install
(cd web && bun install)
bun run web:build
bun run start
```

Open <http://127.0.0.1:38520/>.

### Run as a systemd user service (Linux)

```bash
./scripts/install-service.sh
loginctl enable-linger "$USER"   # optional: keep it running after logout
journalctl --user -u fanqie -f   # logs
```

Data is stored in `~/.local/share/fanqie/`.

### Configuration

Settings are read from environment variables. The systemd service also reads
them from `~/.config/fanqie/env`.

| Variable | Default |
|---|---|
| `FANQIE_HOST` | `127.0.0.1` |
| `FANQIE_PORT` | `38520` |
| `FANQIE_DATA_DIR` | `~/.local/share/fanqie` |
| `FANQIE_UPDATE_INTERVAL_MINUTES` | `360` |

`src/config.ts` lists the remaining settings, such as rate limits and timeouts.

## Development

```bash
bun run typecheck
bun test
cd web && bun run dev   # Vite dev server, proxies /api to 127.0.0.1:38521
```
