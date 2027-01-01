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
| `1.19.4-u1-wasm` | Eaglercraft 1.19.4 U1 (WASM), one plain page | 80 MB |
| `1.19.4-u1-js` | Eaglercraft 1.19.4 U1 (JS) | 58 MB |
| `26.4.1-wasm` | Eaglercraft 26.4.1 (WASM), by [q13x](https://eaglercraft.q13x.com/), a page with its files next to it, made with `scripts/prepare-26-4-1.py`. No music | 135 MB |
| `1.11.2-wasm`, `1.11.2-js` | Eaglercraft 1.11.2, by [q13x](https://eaglercraft.q13x.com/), made with `scripts/prepare-1-10-2.py` | 17 + 15 MB |
| `1.10.2-wasm`, `1.10.2-js` | Eaglercraft 1.10.2, by q13x, made the same way | 15 + 14 MB |
| `wispcraft-1.21.11-wasm` | Eaglercraft 1.21.11 with Wispcraft and HeroBot (WASM), one plain page, made with `scripts/prepare-1-21-11-wispcraft.py` | 49 MB |

1.18.2 is prepared with `scripts/prepare-1-18-2.py` instead, and 1.19.4 U1 with `scripts/prepare-1-19-4.py`. Both are also in Eaglercraft Nexus.
