# Roon Web Interface

A self-hosted web frontend for Roon, built on FastAPI + WebSockets and the public
[`roonapi`](https://github.com/pavoni/pyroon) Python library. The UI is editorial-dark,
album-art-forward, and intended to feel like a stripped-down, web-native take on the
desktop client for daily use.

## Honest scope note

The public Roon API exposes everything you need to **listen** to your library, but
not everything the desktop client does. Here's what is and isn't covered:

**Covered**
- Browse the library (Albums, Artists, Composers, Genres, Playlists, Tags, Internet Radio)
- Search across the library
- Tidal / Qobuz playback (once those services are configured in Roon proper)
- Multi-zone playback control: play / pause / next / previous / seek / shuffle / repeat
- Per-output volume and mute, including grouped outputs
- Output grouping and ungrouping
- Zone transfer ("send what I'm playing here over to the kitchen")
- The Roon queue, with click-to-jump
- Real-time state push over WebSockets (no polling)
- Album / artist artwork (proxied through the server, with cache headers)

**Not covered (private API only)**
- DSP engine: parametric EQ, convolution, headroom, crossfeed, room correction
- Audio device setup (exclusive mode, sample-rate matching, integer mode)
- Streaming-service account configuration (Tidal/Qobuz must be set up in Roon proper)
- Library import paths, watched folders, file scanning settings
- Backup / restore
- Roon ARC (mobile remote)

If you need any of those, use the Roon desktop client. This web app is for the
listen-and-browse loop, which is ~95% of normal Roon use.

## Setup

You need [Python](https://www.python.org/downloads/) 3.11 or newer, and a Roon
Core on the same network. Run every command below from the repository folder.

### macOS

In Terminal:

```bash
python3 --version                  # should be 3.11 or newer
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
uvicorn app:app --host 0.0.0.0 --port 8000
```

If `python3` is missing or too old, install a current version from python.org or
with `brew install python`, then open a new Terminal window. The same commands
work on Linux.

### Windows

In PowerShell:

```powershell
python --version                   # should be 3.11 or newer
python -m venv .venv
.\.venv\Scripts\Activate.ps1
pip install -r requirements.txt
uvicorn app:app --host 0.0.0.0 --port 8000
```

- **`source` is not recognized:** that is the macOS and Linux command. Use the
  `Activate.ps1` line above.
- **Running scripts is disabled on this system:** run this, then activate again.
  It only affects the current window.

  ```powershell
  Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
  ```

- **`python` is not found, or opens the Microsoft Store:** install Python from
  python.org and open a new PowerShell window. If it is still not found, use `py`
  in place of `python`.
- **Windows Firewall asks about Python:** allow it on private networks, so that
  other devices can open the player.

In Command Prompt, activate with `.venv\Scripts\activate.bat` instead.

### Open the player

Your prompt starts with `(.venv)` while the environment is active. Once the server
is running, open http://localhost:8000 on the same computer, or
`http://<computer-ip>:8000` from another device on your network. Press Ctrl+C to
stop it.

Next time, you only need to activate the environment and run the `uvicorn` line.

### If the Core isn't found

Discovery can fail on a VPN or with several network interfaces. Enter the Core's
IP address in the setup window, or set it before you start the app:

```bash
# macOS
export ROON_CORE_HOST=192.168.1.50
```

```powershell
# Windows
$env:ROON_CORE_HOST = "192.168.1.50"
```

The port defaults to 9100. Set `ROON_CORE_PORT` the same way if yours differs.

### First-time pairing

The first time you connect to a Roon Core:

1. The web app will discover your Core (or you can enter the IP manually).
2. Click Connect. It'll appear to hang for ~30 seconds — this is normal.
3. **In the Roon desktop client, go to Settings → Extensions.** You'll see
   "Roon Web Interface" listed as a pending extension. Click **Enable**.
4. The web app will finish connecting and save its auth token.

The token is persisted to `roon_token.txt` in the working directory, so this is a
one-time step. The Core's address is saved to `roon_core.json`.

Both files are ignored by git. The token is a credential, so never commit it. If
it leaks, or you delete it, remove the extension in Roon under Settings →
Extensions, delete `roon_token.txt`, restart the app and pair again. The app
writes a new token.

To keep the files outside the checkout (or to mount a config directory in a
container), create a directory and point `ROON_WEB_DATA` at it.

macOS:

```bash
mkdir -p ~/.config/roon-web && chmod 700 ~/.config/roon-web
export ROON_WEB_DATA=~/.config/roon-web
uvicorn app:app --host 0.0.0.0 --port 8000
```

Windows:

```powershell
mkdir -Force "$HOME\.config\roon-web"
$env:ROON_WEB_DATA = "$HOME\.config\roon-web"
uvicorn app:app --host 0.0.0.0 --port 8000
```

The variable lasts until you close the window, so set it again in each new one.

## Architecture

```
roon-web/
├── app.py                 # FastAPI app — REST endpoints, image proxy, WebSocket
├── roon_manager.py        # Singleton Roon connection + serializers + bridge
│                            from roonapi's threaded callbacks to asyncio
├── requirements.txt
├── templates/
│   └── index.html         # Single-page app shell
└── static/
    ├── styles.css         # Editorial-dark theme (Fraunces + Manrope)
    └── app.js             # Browse state machine, player, queue, setup
```

The interesting bits:

- **Browse state machine.** Roon's browse API is session-based: you call
  `browse_browse({pop_all: true, hierarchy: 'albums'})` to start, then
  `browse_load()` to page items, then `browse_browse({item_key})` to drill in or
  trigger an action. The frontend in `app.js` (`navigateRoot`, `selectItem`,
  `navigateBack`, `loadCurrent`) implements this with a per-tab session key.

- **Threaded → async bridge.** `roonapi` invokes its `state_callback` and
  `queue_callback` on its own worker thread. `RoonManager` captures the FastAPI
  event loop at startup and uses `asyncio.run_coroutine_threadsafe` to push
  payloads to the WebSocket broadcaster from those callbacks safely.

- **Image proxy.** `roon.get_image()` returns a URL on the Roon Core (which
  isn't necessarily reachable from the browser if you're proxying this app).
  `/api/image/{key}` fetches and re-serves with a 1-day cache header.

## Running it as a service (Linux)

If you want this running 24/7, drop a systemd unit at
`/etc/systemd/system/roon-web.service`:

```ini
[Unit]
Description=Roon Web Interface
After=network-online.target

[Service]
Type=simple
WorkingDirectory=/srv/roon-web
Environment=ROON_WEB_DATA=/srv/roon-web
ExecStart=/srv/roon-web/.venv/bin/uvicorn app:app --host 0.0.0.0 --port 8000
Restart=on-failure
User=roon

[Install]
WantedBy=multi-user.target
```

`systemctl enable --now roon-web` and you're set.

## Known rough edges

- **Repeat modes:** the repeat button cycles `off → all → one → off`. Roon
  occasionally rejects the `loop_one` setting on grouped outputs depending on
  the source — the button will appear to revert if that happens.
- **Action menus:** when you select an item in the browse view, Roon may return
  an action_list (Play Now / Add Next / Add to Queue / Start Radio). The current
  code just executes the default action returned by the server. Implementing the
  full menu is a TODO — wire it up by reading `r.action === 'list'` with the
  `list.hint === 'action_list'` and showing the `action-sheet` element that's
  already in the HTML.
- **Queue jump:** clicking a queue item is currently a no-op. The public roonapi
  doesn't expose a `play_from_queue` primitive; jumping to an arbitrary queue
  position requires the private API.
- **Headers:** if you proxy this behind nginx, make sure to enable WebSocket
  upgrades on `/ws`.
