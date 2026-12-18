# Tutorial-Grapher
A pure-ref equivalent where media is treated as nodes. You can split/annotate/crop/still-frame videos.

Turn downloaded video tutorials into a playable knowledge graph. Scan a tutorial folder onto an
infinite canvas (subfolders → chapter frames, videos → nodes), mark frame ranges as colour-coded
strips with crops and rich-text notes, capture cropped stills, and arrange the resulting looping
clips into a linked graph.

Built with Tauri 2 (Rust) and a vanilla TypeScript frontend. ffmpeg is bundled as a sidecar.

## Build

Prerequisites: Node 20+, Rust (stable, MSVC toolchain), WebView2 (preinstalled on Windows 10/11).

```sh
npm install
node scripts/fetch-ffmpeg.mjs   # downloads a static ffmpeg into src-tauri/binaries (not committed)
npm run tauri dev               # run in development
npm run tauri build             # NSIS installer in src-tauri/target/release/bundle/nsis
```

Rust tests (pass `TG_SAMPLE` pointing at a folder of sample videos to exercise scanning and rendering):

```sh
cargo test --manifest-path src-tauri/Cargo.toml
```

## Data

Shelves, rendered clips, stills and pasted images live in `%APPDATA%\com.tutorialgrapher.app\projects\<id>`.
Original videos are never modified.

## License

GPL-3.0 — see [LICENSE](LICENSE). The bundled ffmpeg build is also GPL.
