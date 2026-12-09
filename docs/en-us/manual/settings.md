# Settings, Themes & Updates

Click the gear icon in the top-right title bar to configure appearance themes, in-game keybinds, global hotkeys, local web control, online incremental updates, and diagnostic privacy options.

## Appearance & 8 Accent Palettes

![Appearance settings: languages, themes, and 8 built-in accent colors](../../images/settings-appearance.png)

- **Language**: Choose `System`, `简体中文`, `繁體中文`, `English`, `日本語`, or `한국어`. Both Simplified Chinese and English cover the full desktop interface, system tray menu, Fishing Report, and all three planning workbenches (note that in-game OCR templates still target the Simplified Chinese game client).
- **Theme**: Switch between `System`, `Light`, and `Dark` modes (also accessible via the sun/moon button in the top-right bar). Rarity tags, Fishing Report calendar heatmaps, workbench chips, and active button foregrounds automatically adapt contrast to the active theme.
- **Accent Color**: Pick from **8 built-in accent presets**:
  - `Quece Sky` (default)
  - `Petit Planet`
  - `Lemi Starlight`
  - `Blossom Rose`
  - `Mailbox Coral`
  - `Wisteria Violet`
  - `Starry Indigo`
  - `Berry Crimson`
- **Custom Accents & Background**: Define custom hex palettes under **Custom Accents**, or set a custom **Background Image** with adjustable **Background Opacity**.

## Game Keybinds & Global Hotkeys

If you changed any default controls inside *Petit Planet*, keep them synced under **Settings -> Task Settings -> Game Keybinds & Dialogue Assist**:

| Option | Supported Values | Default |
| --- | --- | --- |
| **Auto-Dialogue Advance Key** (`GameKey_Skip`) | `F (Recommended)`, `Space`, `Left Mouse Button` | `F` |
| **Phone Key** (`GameKey_Phone`) | `ESC (Recommended)`, `TAB`, `P`, `F1` | `ESC` |
| **Map Key** (`GameKey_Map`) | `M`, `TAB`, `G` | `M` |
| **Backpack Key** (`GameKey_Backpack`) | `E (Recommended)`, `B`, `I`, `TAB` | `E` |
| **Interact Key** (`GameKey_Interact`) | `F`, `E` | `F` |

Configure client shortcuts under **Settings -> Hotkeys**:

| Action | Default Hotkey | Notes |
| --- | --- | --- |
| **Start Tasks Hotkey** | `F10` | Supports single keys or modifier combos (`Ctrl+F10`); `F5` and `F12` are reserved |
| **Stop Tasks Hotkey** | `F11` | Must differ from the Start Tasks hotkey |
| **Toggle Resident Assist** | `F9` | Global hotkey; also accepts modifier combos and `Mouse Side 1`, `Mouse Side 2`, or `Middle Click` |
| **Global hotkeys** | Off | When enabled, triggers **Start Tasks** even while MaaPetit is unfocused |

## General & Local Web Server (`12701`)

- **Startup & Tray** (`Settings -> General`): Configure **Minimize to tray on close**, **Launch at startup**, **Auto-execute on startup** (with optional **Also auto-execute on manual launch**), **Show Option Preview**, **Confirm delete actions**, **Clear Log Panel on Launch**, **Run Result Webhook**, **HDR Capture Compatibility (Windows)** (see [Connection, Display & HDR](connection.md)), and **Reset Window Layout**.
- **Web Server** (`Settings -> Web Server`): MaaPetit embeds a local HTTP and WebSocket server that is **disabled by default**. Enable it manually in Settings when needed; once enabled, it listens on port **`12701`** by default (stepping up to `12702+` if `12701` is busy) and binds to `127.0.0.1`. Turning on **Allow LAN Access** binds `0.0.0.0` (restart required) so you can view live logs, inspect fishing statistics, and start or stop tasks from a phone or another browser on your local network.

> [!CAUTION]
> The local Web Server is intended for trusted home networks only and does not add an external password layer. Keep **Allow LAN Access** disabled on public Wi-Fi and never expose port `12701` directly to the public internet.

## Online Incremental Updates & Proxy

Open **Settings → Update** to check for releases. Click the top-bar notification to review and download a stable release. **Automatically download beta updates** is off by default. Install a downloaded update manually after active tasks finish.

- **MirrorChyan CDN**: Enter an optional **MirrorChyan CDK** to download small incremental `.patch.zip` updates over MirrorChyan's accelerated CDN.
- **GitHub & Custom Mirrors**: Without a CDK, free updates automatically race built-in mirror routes against direct GitHub downloads and pick the fastest link. You can also list your own prefixes under **Custom GitHub Mirrors (Optional)** (and optionally enable **Skip speed test and use custom mirrors only**). Official SHA-256 hash verification applies to every download regardless of route.
- **Network Proxy**: Supports HTTP and SOCKS5 proxies (for example `http://127.0.0.1:7890`) for GitHub update checks when no MirrorChyan CDK is configured.

## Logs, Privacy & Optional Diagnostics

- **Export, Storage & Cache Cleanup** (`Settings -> Debug`): Click **Export Logs** to pack recent runtime logs and failure screenshots into a single `.zip` archive (capped at `24.5 MB`) ready to attach to a bug report. MaaPetit enables 7-day log retention, per-directory storage caps, and automatic startup cleanup of rebuildable WebView cache and orphaned update packages by default; you can inspect per-directory disk usage, adjust retention days, or clear logs and local caches with one click.
- **Telemetry & Privacy Boundaries** (`Settings -> General -> Help Improve the Software`):
  - Telemetry is automatically blocked in debug and development builds, configures Sentry with `send_default_pii(false)` and an anonymous hashed machine ID, and summarizes free-text inputs (such as launcher paths or webhook URLs) strictly as `'filled'` or `'empty'`.
  - When **Error & Runtime Diagnostics** or **Coastal & Weather Visual Sampling** (capped at 5 coastal frames per device per day) uploads a diagnostic frame, MaaPetit masks the bottom-right in-game UID block black before encoding the JPEG.
  - All four switches (**Error & Runtime Diagnostics**, **Route & Coordinate Tuning**, **Coastal & Weather Visual Sampling**, and **Eureka Statistics**) can be toggled off independently at any time.
