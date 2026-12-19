# WattCheck

**WattCheck** is a local-first desktop app for measuring real appliance energy usage and costs with compatible Shelly Gen2+ smart plugs (tested on **Shelly Plug US Gen4**).

No cloud account. No static router IP reservations required. Everything stays on your computer.

> **Windows SmartScreen Note:** The prebuilt `.exe` on [GitHub Releases](https://github.com/kbs-cloud/wattcheck/releases) is currently **unsigned** (open-source projects need established community adoption before qualifying for free code signing), so Windows SmartScreen may show *"Windows protected your PC"* on first launch. If you downloaded it directly from GitHub Releases, click **More info → Run anyway** — or inspect and run the app directly from source (`npm install && npm start`).

## Screenshots

![WattCheck live monitoring dashboard](docs/screenshots/dashboard.png)

![Live What Every Number Means decoder](docs/screenshots/decoder.png)

![Typical appliance benchmarks table](docs/screenshots/benchmarks.png)

## Features

- **Zero-config plug discovery:** Click **Find Plugs** to scan your local Wi-Fi using mDNS (`_shelly._tcp.local`) and `.local` hostnames.
- **Automatic IP-change recovery & device ID verification:** WattCheck pins each plug by its unique Shelly device ID (`src`). If your router assigns a new IP address—or gives your old plug's IP to a different plug—WattCheck discards mismatched readings, relocates your plug automatically, and keeps your history intact.
- **Zero-overlap appliance switching:** When you click **Save Reading & Switch to Next**, WattCheck saves the finished run and waits in **Ready to Move** mode instead of immediately starting the next baseline. Unplug the Shelly, plug it into the next appliance, and recording starts automatically from `0 Wh` once it reconnects (without wiping the plug's physical counter).
- **Virtual sessions ("trip odometer" model):** Tracks session energy as `current meter − starting baseline` so readings survive app restarts and never require destructive hardware resets.
- **Honest cost projections & coverage labels:** Displays `Preliminary`, `Limited sample`, `Partial day`, `Full-day coverage`, or `Weekly coverage` alongside monthly cost estimates.
- **Backup power & outage planner:** Rank appliances by average draw and estimate generator load and battery runtime.
- **Live number decoder & typical benchmarks:** Explains every plug reading in plain English and compares against typical healthy appliance ranges.

## Electricity Rate Disclaimer

WattCheck starts with a neutral example rate of **$0.15/kWh**. Every household's rate is different—**check your electric bill or call your electric company** to enter your actual `$/kWh` rate (and optional demand charge `$/kW`) for accurate cost estimates.

## Download (Windows)

For everyday use (no Node.js required), grab the latest installer from the **[Releases page](https://github.com/kbs-cloud/wattcheck/releases)**:
- **`WattCheck-Setup-*-x64.exe`** — standard Windows installer with Desktop and Start Menu shortcuts.
- **`WattCheck-*-x64-portable.exe`** — standalone version you can run without installing.

> **Note:** Because the installer isn't code-signed yet, Windows SmartScreen may show *"Windows protected your PC"* on first launch. Click **More info → Run anyway** if you downloaded it directly from GitHub Releases.

## Getting Started (From Source)

```bash
npm install
npm start
```

1. Click **Find Plugs** and select your Shelly plug (or expand **Advanced** to enter an IP / `.local` hostname manually if you use VLANs or guest Wi-Fi).
2. Add or choose the appliance plugged in right now.
3. Enter your household's electricity rate (`$/kWh`) from your electric bill.
4. Let it run (24+ hours recommended for cycling appliances like fridges, freezers, and dehumidifiers).
5. Click **Save Reading & Switch to Next** when you're ready to move the plug to another appliance.

### Running in a browser (optional)

```bash
npm run server
```

Then open `http://127.0.0.1:3456`.

### Building the Windows installer locally

```bash
npm run dist
```

Installers are written to `dist/`. Pushing a version tag (e.g. `v1.0.0`) also triggers GitHub Actions to build and publish a release automatically.

## Tests

```bash
npm test
```

The test suite verifies host validation, IP-swap / wrong-`src` rejection, virtual session energy math, zero-overlap `waiting_for_move` auto-start on reconnect, and unexpected counter-drop detection.

## Where Data Is Stored

- **Desktop app (Electron):** stored in your OS `userData` directory so updates never overwrite your history.
- **Standalone server (`npm run server`):** stored in `data.json` in the repo root (or `WATTCHECK_DATA_DIR` if set). `data.json` is `.gitignore`d and never committed.

## License

MIT
