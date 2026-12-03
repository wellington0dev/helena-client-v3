# Helena desktop icons

Single brand mark in Helena purple `#6D4BD6`: two friendly eyes with a clipboard, white artwork.

- `helena-icon.svg`: editable vector source.
- `helena-icon.png`: 512×512 PNG for Linux and the Electron window.
- `helena-icon.ico`: multi-resolution Windows icon.
- `helena-icon.icns`: macOS icon.

`package.json` points electron-builder to each platform asset and includes this directory in packaged files.
The same SVG source is adapted into the Web favicon/PWA assets and Android adaptive launcher resources in `helena-web-v3`.
