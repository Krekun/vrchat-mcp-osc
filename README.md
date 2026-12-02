# VRChat MCP OSC

`vrchat-mcp-osc` is a Model Context Protocol (MCP) server that bridges AI assistants (Claude Desktop, Claude Code, Codex, Google Antigravity, etc.) with a running VRChat client over OSC/UDP and OSCQuery. It runs as a single Node.js process and requires zero VRChat account credentials. It exposes **20 standard tools**, **1 opt-in raw OSC tool**, **6 JSON resources**, and **2 resource templates**. The bundled MCP App adds two tools and one HTML resource by default.

## Key Features

- **MCP App** with avatar, camera, chatbox, and OSC controls in supporting hosts. Run `open_vrchat_panel` to open it.
- **Avatar Control**: Inspect current avatar info, list parameters with live types/values/writability, set single or multiple parameters (Bool/Int/Float), trigger emotes, and switch avatars.
- **Movement & Input**: Move (`forward`/`backward`/`left`/`right`), look (`left`/`right`), set analog input axes (including `LookVertical` and the left-hand `UseAxisLeft`/`GrabAxisLeft`), tap/hold controller buttons (`Jump`, `Voice`, `QuickMenuToggleLeft`, etc.), or stop all active inputs immediately.
- **Chatbox**: Send messages or populate drafts with 144-character / 9-line validation, notification sound toggle, typing indicator, and leaky-bucket rate limiting.
- **User Camera & Camera Dolly**: Control camera mode, pose, capture/delayed capture, toggles (`GreenScreen`, `LookAtMe`, `Flying`, etc.), sliders (`Zoom`, `Aperture`, `Exposure`, etc.), and Dolly playback/import/export.
- **OSC Trackers, Eye & Face Tracking**: Send position and rotation data to VRChat trackers (`1`–`8` and `head`), eyelid closure and gaze through all six `/tracking/eye/*` endpoints, and Unified Expressions blobs to `/tracking/face/v1` (with `/avatar/avatarfullfacetracking` support reported per avatar).
- **VR System Poses**: Advertises `/tracking/vrsystem` over OSCQuery so VRChat sends head and wrist poses, exposed as `vrchat://tracking/vrsystem`.
- **Automatic Discovery & Live State**: Uses OSCQuery (mDNS + HTTP) to discover VRChat automatically and read live parameter metadata and `/avatar/name` without waiting for an avatar switch. `refresh_oscquery` re-runs discovery on demand.
- **Privacy-First Single Process**: single-profile local config loading, and redacted `stderr` logging.

---

## What's New in v2.0 (Upgrading from v0.1)

v2.0.0 is a ground-up rewrite designed for reliability, privacy, and modern MCP clients:

- **Single-Process Architecture (No WebSocket Relay)**: Removed the separate `relay-server` child process and WebSocket bridge (`--websocket-host`, `--websocket-port`, `--no-relay` are gone). This eliminates orphan background processes, port `8765` conflicts, and reconnect failures.
- **Modern MCP SDK v2 (`@modelcontextprotocol/server`)**: Supports both **stdio** (local) and **Streamable HTTP** (`/mcp` with Bearer token, `Origin`, and `Host` checks), plus structured JSON output (`structuredContent`), tool annotations, progress/cancellation, and MCP resources/templates.
- **OSCQuery Support & Latest VRChat OSC**: Automatically discovers VRChat via mDNS/HTTP, reads `/avatar/name` and slash-containing parameters (e.g. `FT/v2/EyeLeft`), sends explicit OSC type tags (`i`/`f`/`T`/`F`/`s`/`b`), and adds User Camera, Camera Dolly, OSC Trackers, input axes, and `/chatbox/typing`.
- **Bug Fixes**: Fixed `MoveLeft` casing (previously broken), fixed `look_avatar` duration scaling, added duration caps and guaranteed input release on abort/shutdown, and added proper `isError: true` tool error reporting.
- **Privacy & Leak Fixes**:
  - Removed the automatic `"OSC client connected"` chatbox message on startup.
  - Reads local avatar JSON from **at most one `usr_*` profile** at a time (never merges other accounts).
  - Logs go to `stderr` only by default (with chatbox text, Bearer tokens, and argument payloads redacted); file logging with 5 MiB rotation is opt-in via `--log-file`.
- **Packaging & Pure MIT License**: Consolidated into a single publishable npm package (`npx -y vrchat-mcp-osc`) requiring Node.js 22+, under a clean **MIT License**.

### v0.1 → v2.0 Migration Cheat Sheet

| v0.1 Name / Flag | v2.0 Replacement | Notes |
| --- | --- | --- |
| `get_avatar_name` | `get_current_avatar` | Also returns `id`, `source`, and `parameterCount` |
| `get_avatar_parameters` | `list_avatar_parameters` | Supports `search`, `writableOnly`, `limit`, `offset`, and typed values |
| `set_avatar_parameter` | `set_avatar_parameters` | Supports single or batch updates (`parameters: [{ name, value }]`) + echo confirmation |
| `set_emote_parameter` | `set_avatar_emote` | Accepts integer `emote` (`0`–`8`) |
| `get_avatar_list` | `list_local_avatars` | Scoped to the single active `usr_*` profile |
| `set_avatar` | `change_avatar` | Sends `/avatar/change` and waits for confirmation |
| `look_direction` | `look_avatar` | Fixed duration timing (`0.05`–`10` seconds) |
| `jump`, `menu`, `voice` | `trigger_input_button` | Unified button controller (`Jump`, `QuickMenuToggleLeft`, `Voice`, etc.) |
| `send_message` | `send_chatbox_message` | Adds `notification`, `truncate`, 144-char / 9-line validation, and rate limit |
| `--osc-send-ip` / `--osc-receive-ip` | `--osc-send-host` / `--osc-receive-host` | Renamed for clarity |
| `--websocket-port`, `--websocket-host`, `--no-relay` | *(removed)* | Use `--transport http` for shared/remote MCP access |

---

## Requirements & Setup

### Requirements

- **Node.js 22 or newer**
- **VRChat** with OSC enabled
- An **MCP client** (Claude Desktop, Claude Code, Codex, Google Antigravity, etc.)

### Step 1: Enable OSC in VRChat

1. Launch **VRChat**.
2. Open the **Action Menu** (Radial Menu — hold `R` on desktop or the menu button in VR).
3. Go to **Options** → **OSC** → toggle **Enabled** on.
4. *(Optional)* Toggle **OSC Debug** in the same menu to inspect incoming/outgoing OSC messages inside VRChat.

### Step 2: Connect Your MCP Client (Quick Start)

For a client running on the same machine as VRChat, let the MCP client launch `vrchat-mcp-osc` over `stdio`:

```sh
npx -y vrchat-mcp-osc
```

To verify the CLI version from a terminal, run `npx -y vrchat-mcp-osc --version`.

#### Claude Desktop and Google Antigravity

Add `vrchat-mcp-osc` under `mcpServers` in Claude Desktop's `claude_desktop_config.json` :

```json
{
  "mcpServers": {
    "vrchat-mcp-osc": {
      "command": "npx",
      "args": ["-y", "vrchat-mcp-osc"]
    }
  }
}
```

> **Windows note**: Some stdio MCP clients require an explicit executable rather than a `.cmd` shim. If `npx` fails to spawn on Windows, set `"command": "cmd.exe"` and `"args": ["/c", "npx", "-y", "vrchat-mcp-osc"]`.

#### Claude Code

```sh
claude mcp add --transport stdio vrchat-mcp-osc -- npx -y vrchat-mcp-osc
```

See [Claude Code MCP configuration](https://code.claude.com/docs/en/mcp).

#### Codex

```sh
codex mcp add vrchat-mcp-osc -- npx -y vrchat-mcp-osc
```

See [Codex MCP configuration](https://developers.openai.com/codex/mcp).

#### Running from a Local Checkout

If you cloned this repository locally instead of using `npx`:

```sh
pnpm install
pnpm run build
```

Then configure your MCP client to run `node` with the absolute path to `dist/cli.js`:

```json
{
  "mcpServers": {
    "vrchat-mcp-osc": {
      "command": "node",
      "args": ["C:/path/to/vrchat-mcp-osc/dist/cli.js"]
    }
  }
}
```

---

## Interactive Control Panel

Call `open_vrchat_panel` in an MCP Apps host to open the panel inline. Pass `tab` as `avatar`, `camera`, `chatbox`, or `status` to choose the opening view. The tool also returns a text summary for clients that display tool results as text. Fullscreen is available when the host advertises support. **Attach State** sends the panel's connection and avatar summary to the model when the host offers that capability.

- **Avatar & Params** provides local avatar switching at the top, current avatar info and quick emotes, and parameter search and paging. Editing requires confirmed write access.
- **Camera & Dolly** controls camera modes, captures, common settings, and dolly playback or local export.
- **Chatbox & Actions** defaults to Send immediately (or Draft when `--chatbox-draft-by-default` is enabled), validates message length and line count as you type, automatically toggles the VRChat typing indicator while typing (when direct server tool calls are supported), and offers single input taps.
- **Status & OSC** shows connection details and up to 50 recent OSC messages with chatbox values redacted.

**Refresh** reads cached state. **Live** refreshes approximately every two seconds while the panel is visible and pauses after ten minutes of inactivity. **Stop All Inputs** has a reserved request slot. Use `--no-mcp-app` or `VRCHAT_MCP_NO_MCP_APP=true` to opt out.

> **Host compatibility**: Verified working end-to-end in **Google Antigravity** (direct tool execution and live state refresh). **Claude Desktop** currently does not proxy `tools/call` (`serverTools`) from MCP App iframes, so the panel falls back to chat-relayed tool requests without live state refresh.

## OSC Port Configuration

VRChat uses two UDP ports for OSC by default:

- **Incoming to VRChat (default `9000`)**: VRChat listens here for commands. In `vrchat-mcp-osc`, this is `--osc-send-host` / `--osc-send-port`.
- **Outgoing from VRChat (default `9001`)**: VRChat sends `/avatar/change` and parameter updates here. In `vrchat-mcp-osc`, this is `--osc-receive-host` / `--osc-receive-port`.

### Automatic Mode (OSCQuery — Default)

With OSCQuery enabled (the default), you normally **do not need to configure ports manually**:

1. `vrchat-mcp-osc` browses mDNS (`_oscjson._tcp`) for `VRChat-Client-*` and automatically picks up VRChat's incoming OSC port (`OSC_PORT`) and current avatar tree.
2. It binds UDP port `9001` to receive VRChat updates. Because VRChat sometimes keeps sending output to `9001` even after OSCQuery discovery, binding `9001` ensures updates and write confirmations arrive reliably.
3. If port `9001` is already used by another app (such as VRCFaceTracking, VRCOSC, or a second MCP client), `vrchat-mcp-osc` automatically falls back to an OS-assigned ephemeral UDP port so startup does not fail. (Sending to VRChat still works; only incoming updates on `9001` may go to whichever process holds `9001`.)

### Custom / Static OSC Ports (Manual Mode)

If you use VRChat's `--osc=inPort:senderIP:outPort` launch option (for example `--osc=9000:127.0.0.1:9001` or custom ports like `9010:127.0.0.1:9011`), or if mDNS/OSCQuery is blocked on your network, pass custom ports and optionally `--no-oscquery`:

```json
{
  "mcpServers": {
    "vrchat-mcp-osc": {
      "command": "npx",
      "args": [
        "-y",
        "vrchat-mcp-osc",
        "--osc-send-host", "127.0.0.1",
        "--osc-send-port", "9000",
        "--osc-receive-host", "127.0.0.1",
        "--osc-receive-port", "9001",
        "--no-oscquery",
        "--debug"
      ]
    }
  }
}
```

> Note: When `--osc-receive-port` is explicitly set (or `--no-oscquery` is used), failing to bind that port stops startup instead of falling back to an ephemeral port.

---

## Streamable HTTP (Shared / Remote Clients)

Start one server process and point the MCP client at `http://127.0.0.1:3333/mcp` using its Streamable HTTP transport:

```sh
npx -y vrchat-mcp-osc --transport http
claude mcp add --transport http vrchat-mcp-osc http://127.0.0.1:3333/mcp
```

`POST`, `GET`, and `DELETE` on `/mcp` support MCP requests, streams, and session termination. `GET /health` returns `{"status":"ok"}` and reports HTTP process availability.

When `VRCHAT_MCP_HTTP_TOKEN` or `--http-token` is set, both routes require `Authorization: Bearer <token>`. A non-loopback bind requires a token. The listener serves plain HTTP, so use TLS termination for traffic crossing an untrusted network. Requests carrying `Origin` must match a loopback HTTP(S) origin on a loopback bind or an exact origin in `--allowed-origins`. Loopback listeners also check the `Host` header.

---

## CLI Options

CLI values take precedence over environment variables. Set port `0` for an OS-assigned listen port. OSC send and receive settings refer to the destination in VRChat and the server's own UDP listener, respectively. OSCQuery can discover and replace the configured send destination.

| Option | Environment variable | Default and behavior |
| --- | --- | --- |
| `--transport <stdio\|http>` | `VRCHAT_MCP_TRANSPORT` | `stdio` |
| `--http-host <host>` | `VRCHAT_MCP_HTTP_HOST` | `127.0.0.1` |
| `--http-port <port>` | `VRCHAT_MCP_HTTP_PORT` | `3333` |
| `--http-token <token>` | `VRCHAT_MCP_HTTP_TOKEN` | Unset. Required for non-loopback HTTP binds. |
| `--allowed-origins <csv>` | `VRCHAT_MCP_ALLOWED_ORIGINS` | No additional allowed origins. Use comma-separated HTTP(S) origins. |
| `--osc-send-host <host>` | `VRCHAT_MCP_OSC_SEND_HOST` | `127.0.0.1` |
| `--osc-send-port <port>` | `VRCHAT_MCP_OSC_SEND_PORT` | `9000` |
| `--osc-receive-host <host>` | `VRCHAT_MCP_OSC_RECEIVE_HOST` | `127.0.0.1` |
| `--osc-receive-port <port>` | `VRCHAT_MCP_OSC_RECEIVE_PORT` | `9001`. With OSCQuery enabled and no explicit value, an OS-assigned port is used if `9001` is unavailable. |
| `--no-oscquery` | `VRCHAT_MCP_NO_OSCQUERY` | `false`. Disable OSCQuery HTTP and mDNS discovery. |
| `--oscquery-http-port <port>` | `VRCHAT_MCP_OSCQUERY_HTTP_PORT` | `0`. Separate from the MCP HTTP port. |
| `--allow-lan-oscquery` | `VRCHAT_MCP_ALLOW_LAN_OSCQUERY` | `false`. Only IPv4 loopback OSCQuery peers are probed and only a loopback `OSC_IP` is accepted. When enabled, private LAN IPv4 peers (`10/8`, `172.16/12`, `192.168/16`, `100.64/10`) are also trusted, never public, link-local, multicast or broadcast addresses or DNS hostnames, and `OSC_IP` must equal the address that answered. In both modes, loopback is probed only when the mDNS packet's UDP source address is loopback or one of this machine's interface addresses (a best-effort check, not authentication). |
| `--vrc-user-id <usr_…>` | `VRCHAT_MCP_VRC_USER_ID` | Auto-select one local profile. Specify a user ID to pin the profile. |
| `--no-local-config` | `VRCHAT_MCP_NO_LOCAL_CONFIG` | `false`. Skip reading local avatar configuration. |
| `--osc-config-dir <path>` | `VRCHAT_MCP_OSC_CONFIG_DIR` | Search the Windows and Steam Proton OSC paths under the home directory. |
| `--no-mcp-app` | `VRCHAT_MCP_NO_MCP_APP` | `false`. Disable the MCP App tools and HTML resource. |
| `--app-html <path>` | `VRCHAT_MCP_APP_HTML` | Unset. Serve the specified HTML file and read it afresh on every resource request. |
| `--allow-raw-osc` | `VRCHAT_MCP_ALLOW_RAW_OSC` | `false`. Register `send_osc_message`. |
| `--raw-osc-prefixes <csv>` | `VRCHAT_MCP_RAW_OSC_PREFIXES` | `/avatar/parameters/`, `/input/`, `/chatbox/`, `/usercamera/`, `/dolly/`, `/tracking/`. |
| `--chatbox-draft-by-default` | `VRCHAT_MCP_CHATBOX_DRAFT_BY_DEFAULT` | `false`. Place chat in the draft field by default when enabled. |
| `--log-level <error\|warn\|info\|debug>` | `VRCHAT_MCP_LOG_LEVEL`, then `LOG_LEVEL` | `info`. |
| `--debug` | | Force `debug` log level. |
| `--log-file <path>` | `VRCHAT_MCP_LOG_FILE` | Unset. Also append logs to this file when set. |
| `-h`, `--help` | | Print usage and exit. |
| `-v`, `--version` | | Print the server version and exit. |

---

## MCP Tools

Successful calls return both text and structured JSON. For avatar writes, `sent` indicates UDP send completion. With `confirmTimeoutMs` set, a matching echo yields `confirmed` and no match by the deadline yields `unconfirmed`. An avatar change requires a matching `/avatar/change` event and reports a tool error on timeout.

| Tool | Purpose and main arguments |
| --- | --- |
| `get_connection_status` | OSC endpoints, OSCQuery discovery, active profile, and timestamp of the latest incoming OSC message. |
| `refresh_oscquery` | Re-run OSCQuery discovery and re-read the VRChat tree, then return `status` and `avatar`. |
| `get_current_avatar` | Current avatar ID, name, source, `fullFaceTracking` (native face tracking support, `null` until reported), and parameter count. |
| `list_avatar_parameters` | Filter and page current parameters with `search`, `writableOnly`, `limit`, and `offset`. |
| `set_avatar_parameters` | Set Bool, Int, or Float values using `parameters: [{name, value}]` and optional `confirmTimeoutMs`. Pass `expectedAvatarGeneration` to reject writes after an avatar reload. |
| `set_avatar_emote` | Write `VRCEmote` with an integer `emote` from 0 to 8. |
| `list_local_avatars` | List the selected profile's local avatars with optional `search` and `limit`. |
| `change_avatar` | Request `avatarId` and await confirmation for up to `timeoutMs` (default 5,000). |
| `move_avatar` | Hold `direction` (forward, backward, left, right) for `duration` (0.05–10 seconds). |
| `look_avatar` | Hold `direction` (left or right) for `duration` (0.05–10 seconds). |
| `set_input_axis` | Set an `axis` to a `value` from −1 to 1: `Vertical`, `Horizontal`, `LookHorizontal`, `LookVertical`, `UseAxisRight`, `GrabAxisRight`, `UseAxisLeft`, `GrabAxisLeft`, `MoveHoldFB`, `SpinHoldCwCcw`, `SpinHoldUD`, or `SpinHoldLR`. |
| `trigger_input_button` | Tap, press, or release a `button`, such as `Jump`, `Voice`, or `QuickMenuToggleLeft`. Taps use `durationMs` (50–1,000, default 100). |
| `stop_all_inputs` | Release tracked buttons and reset tracked axes to zero. |
| `send_chatbox_message` | Send or draft a `message` with `send_immediately`, `notification`, and optional `truncate`. The limit is 144 Unicode code points and 9 lines. |
| `set_chatbox_typing` | Show or hide the typing indicator with `typing`. |
| `control_user_camera` | Set `mode`, `pose`, `toggles`, or `sliders`, or request a capture or close `action`. |
| `control_camera_dolly` | `play`, `stop`, `play_delayed`, `import`, `export`, or `export_local` via `action`. Supply `delaySeconds` for delayed play and `filePath` for import. VRChat resolves file paths. |
| `set_osc_tracker` | Set `position` in meters and/or `rotation` in degrees for `target` 1–8 or `head`. |
| `set_osc_eye_tracking` | Set `eyesClosedAmount` (0–1, `/tracking/eye/EyesClosedAmount`) and/or `eyeLook` with `mode` `centerPitchYaw`, `centerPitchYawDist`, `centerVec`, `centerVecFull`, `leftRightPitchYaw`, or `leftRightVec` (the matching `/tracking/eye/*` endpoint). |
| `set_osc_face_tracking` | Send a Base64 Unified Expressions blob `data` (1–60,000 bytes decoded) to `/tracking/face/v1`. |

With `--allow-raw-osc`, `send_osc_message` sends an `address` and typed `args`. The address must start with an allowed prefix. Argument tags are `i` (int32), `f` (float32), `s` (string), `b` (base64 blob), and `T`/`F` (booleans).

With the MCP App enabled, `open_vrchat_panel` returns the initial view and a text summary. `ui_get_panel_state` is marked for App visibility and reads cached state, except when explicitly asked to reload local avatars.

---

## MCP Resources

| URI or template | Content |
| --- | --- |
| `vrchat://status` | OSC connection and active profile status |
| `vrchat://avatar/current` | Current avatar identity, source, and native face tracking support |
| `vrchat://avatar/parameters` | Current avatar parameters |
| `vrchat://camera/state` | Latest observed camera and dolly values |
| `vrchat://tracking/vrsystem` | Latest `/tracking/vrsystem/*` head and wrist poses (`[x, y, z, pitch, yaw, roll]`), up to 64 addresses |
| `vrchat://osc/recent` | Up to 200 incoming OSC messages, with chatbox values redacted |
| `vrchat://avatar/parameters/{name}` | One parameter. Encode slashes in the name, for example `FT%2Fv2%2FEyeLeft`. |
| `vrchat://avatars/{avatarId}` | Local avatar configuration from the selected profile |
| `ui://vrchat-mcp-osc/control-panel.html` | Self-contained control panel with MIME type `text/html;profile=mcp-app` |

---

## Local Profile and Privacy

- Startup sends zero chatbox messages. Chatbox sends and drafts share a five-message burst allowance that refills at one slot per second.
- Local JSON is loaded from exactly one `usr_*` profile at a time. If the current avatar has a matching JSON file in exactly one profile, that profile is used. Otherwise the server selects the profile with the most recently modified avatar file, with directory time as a fallback. `--vrc-user-id` pins a profile and `--no-local-config` disables the lookup.
- Structured logs go to `stderr`. An explicit `--log-file` also writes a rotating file (5 MiB limit). Logs redact chat text, Bearer tokens, and argument payloads. The `stdio` server reserves `stdout` for MCP frames.

---

## Troubleshooting

1. **VRChat does not respond to commands**
   - Verify OSC is turned on in VRChat (`Action Menu → Options → OSC → Enabled`).
   - Run `get_connection_status` to check `oscqueryConnected`, `vrcOscPort`, and `listenPort`.
   - Check VRChat's **OSC Debug** screen in the Action Menu to see if packets arrive.
   - If using custom VRChat launch flags (`--osc=...`), pass matching `--osc-send-port` / `--osc-receive-port` flags (and `--no-oscquery` if needed).
2. **Avatar parameters or confirmations are missing while another OSC app is running**
   - Another app (such as VRCFaceTracking or VRCOSC) may already hold UDP port `9001`. `vrchat-mcp-osc` automatically falls back to an OS-assigned port so it can still send commands, and reads OSCQuery snapshots for avatar state.
3. **MCP server fails to start on Windows**
   - Ensure **Node.js 22+** is installed (`node -v`).
   - If `npx` fails inside a GUI client on Windows, use `"command": "cmd.exe"` and `"args": ["/c", "npx", "-y", "vrchat-mcp-osc"]`.
   - Add `--debug` (or `--log-file <path>`) and check `stderr` logs.


---

## Development

With dependencies installed (`pnpm install`), run the build before the tests so the smoke tests can start the bundled CLI:

```sh
pnpm run lint
pnpm run typecheck
pnpm run build
pnpm run test
npm pack --dry-run
```

`pnpm run build` builds the server first and then inlines the UI into `dist/ui/control-panel.html`. Use `pnpm run build:server` for the server alone or `pnpm run build:ui` to rebuild the panel. To iterate in an MCP host, launch the server with `--app-html <absolute-path-to-control-panel.html>`, rebuild that file with `pnpm run build:ui`, and reopen the panel so the host requests the updated HTML. `pnpm run dev:ui` also starts the Vite server for inspecting the page shell. Tool calls require an MCP Apps host.

---

## License

This project is released under the [MIT License](LICENSE). Copyright © 2025–2026 Krekun and vrchat-mcp-osc contributors.
