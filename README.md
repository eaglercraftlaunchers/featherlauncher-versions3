# featherlauncher-versions3
just another repo with game files

Used by [FeatherLauncher](https://eaglercraftlaunchers.github.io/featherlauncher/). Each folder is one game: `index.html` downloads the
`.bin` pieces next to it, joins them and starts the game. Made with `scripts/prepare-chromium-versions.py` and
`scripts/split-big-client-gz.py` in the featherlauncher repo.

| Folder | Game | Size |
|---|---|---|
| `chromium-26.2-rust` | Chromium 26.2 Rust, by the Chromium Client team | 88 MB |
| `chromium-26.2-live-mods` | Chromium 26.2 Live Mods, by the Chromium Client team | 69 MB |
| `1.18.2-wasm` | Eaglercraft 1.18.2 (WASM) | 191 MB |
| `1.18.2-js` | Eaglercraft 1.18.2 (JS) | 208 MB |

1.18.2 is prepared with `scripts/prepare-1-18-2.py` instead. It is also in Eaglercraft Nexus.
