<div align="center">

<img src="build/icon.png" alt="Trawler logo" width="128" height="128">

# Trawler

**Cast a URL. Haul back the whole template.**

![License: MIT](https://img.shields.io/badge/license-MIT-green)
![Platform: Windows | Linux](https://img.shields.io/badge/platform-Windows%20%7C%20Linux-blue)
![Electron + TypeScript](https://img.shields.io/badge/built%20with-Electron%20%2B%20TypeScript-f0955a)

</div>

Trawler is a desktop app that mirrors a website template, static or built by JavaScript, into a folder on your disk. It keeps the server's folder structure, so the copy works offline and opens the same way as the original.

## Features

- **Detects the architecture for you.** Static HTML, server-rendered, or built by JavaScript: Trawler scores the page and picks the right mode (you can force Static or JS).
- **Analyze first.** A dry run counts pages, assets and external hosts, and recommends settings before anything is written.
- **Checks its own work.** After a download every page is verified for missing files, and the result opens in a local preview.
- **Polite to servers.** Adjustable parallelism and delay, `Retry-After` backoff on rate limits, `robots.txt` respected by default.
- **Keeps your network private.** A public site cannot make Trawler reach your computer, router or other local addresses (local start URLs still work).
- **Handles bot-protection pages** that a normal browser can pass, using a hidden browser window in the same session.
- **Retry and resume.** After errors, *Retry failed* requests only what is missing. After Cancel, a crash or a power cut, *Resume* continues without downloading finished files again. Files you changed are never overwritten.
- **Recent list and repeat.** Run a past job again with the same settings, open its folder or preview it.
- **Everything is a setting.** Depth, page limit, timeouts, user agent, excludes and more, each with a safe default.
- **Headless mode** for scripts, with JSON progress events and exit codes.

## Download

Get the latest build from the [Releases](../../releases) page:

| File | What it is |
| --- | --- |
| `Trawler-Setup-x.y.z.exe` | Installer. Per-user by default, you choose the folder. |
| `Trawler-x.y.z-portable.exe` | No install. Keeps its data in a `TrawlerData` folder next to it. |
| `trawler_x.y.z_amd64.deb` | Ubuntu and Debian. Install with `sudo apt install ./trawler_x.y.z_amd64.deb`. Recommended on Linux. |
| `Trawler-x.y.z.AppImage` | Other Linux distributions, no install. Make it executable, then run it. |

> **The builds are not code-signed.** Windows SmartScreen shows a warning the first time: click *More info*, then *Run anyway*.

> **Prefer the `.deb` on Ubuntu 24.04 and newer.** Those systems block the browser sandbox for unpackaged apps, so the AppImage starts without it there. The sandbox protects you from harmful pages, and the `.deb` keeps it on.

## How to use it

1. Paste the template's demo URL, for example its `index.html`.
2. Press **Analyze** to see what Trawler would download, and adjust the settings.
3. Choose an output folder and press **Download**.
4. Open the folder, or press **Preview** to run the copy in your browser.

## Legal

> Use Trawler only on templates you hold a license for, free or open templates, and your own sites. Mirroring a paid template's demo without a license infringes the author's copyright. Respect each site's terms of use. You are responsible for what you download.

## Command line

```
npm start -- --trawler-cli --url https://example.com/template/ --out ./mirror
npm start -- --trawler-cli --kind analyze --url https://example.com/template/
```

Options: `--kind download|analyze`, `--mode auto|static|js`, `--policy overwrite|merge|fail`, `--settings '<json>'`. `--resume --out <folder>` continues an unfinished download or retries its failed files. Progress goes to stderr as JSON lines; the result is one line starting with `TRAWLER_RESULT `. Exit codes: `0` done, `1` failed, `2` cancelled, `64` bad arguments. More in [docs/BUILDING.md](docs/BUILDING.md).

## Development

```
npm install
npm test                # unit + Node integration
npm run typecheck
npm start               # build the main process and launch the app
npm run test:electron   # real Electron tests
npm run test:e2e        # UI end-to-end tests
npm run dist            # packages for this system in release/
```

Built with Electron, TypeScript, React and Vite. Building, packaging and headless details are in [docs/BUILDING.md](docs/BUILDING.md). The design is in [docs/development/design.md](docs/development/design.md).

## License

[MIT](LICENSE) &copy; 2026 RKEUS
