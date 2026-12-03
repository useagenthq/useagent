# Desktop app icons

Application icon set for the useAgent desktop app. The source is `icon.svg`: the
brand orbit-knot mark (same path and blue gradient as
`frontend/components/foundations/brand/orbit-knot-mark.tsx`) on a dark rounded
square laid out on the macOS 1024 px icon grid (824 px shape, 100 px margin).
Everything else in this directory is generated from it.

| File | Use |
| --- | --- |
| `icon.svg` | Source of truth. Edit this, then regenerate. |
| `icon.png` | 1024 x 1024 render. |
| `icon.icns` | macOS icon (16 to 512 px plus @2x variants), built by `iconutil`. |
| `icon.ico` | Windows icon: 16, 32, 48, 64, 128 and 256 px, PNG encoded. |
| `icons/<size>x<size>.png` | 16, 32, 48, 64, 128, 256, 512 and 1024 px for Linux and Windows. |

## Regenerate

```sh
bun apps/desktop/build/make-icons.ts
```

Needs `rsvg-convert` (`brew install librsvg`, `apt install librsvg2-bin`) or
`magick` on PATH. `icon.icns` is produced only on macOS (`iconutil`); on other
platforms the script skips it and leaves the committed file in place. Output is
byte-identical across runs, so a regenerate with no `icon.svg` change produces
no diff. Sizes at 32 px and below are rendered with a heavier stroke so the
mark still reads in the Dock and taskbar.

## electron-builder

```json
{
  "directories": { "buildResources": "build" },
  "mac": { "icon": "build/icon.icns" },
  "win": { "icon": "build/icon.ico" },
  "linux": { "icon": "build/icons" }
}
```

`buildResources` is the default, so with the keys above unset electron-builder
also picks up `build/icon.icns`, `build/icon.ico` and `build/icons/` on its own.

## Desktop support information

The main process writes `main.log` in Electron's standard logs directory. On
macOS that is under `~/Library/Logs`; on Windows and Linux it is the `logs`
folder under the app's user data directory. The current file is capped at 5 MB
and the previous file is kept as `main.log.old`.

Use **Help > Open logs folder** or **Open logs folder** in the tray menu to find
the files. Log entries include a time and level. Authentication headers,
cookies, session tokens, runner tokens and token-like URL values are removed
before an entry is written.

`bun run build` injects the checkout's short Git commit as the build stamp. It
uses `dev` when a commit cannot be read. The About panel shows these exact
platform shapes:

- macOS: the application version is `app.getVersion()`, the parenthesized build
  field is the build stamp, and credits show `Runtime: Electron <version>`.
- Windows: the application version is `<version> (build <stamp>)`, and credits
  show `Runtime: Electron <version>`.
- Linux: the application version is `<version> (build <stamp>)`. Electron does
  not support credits in the Linux About panel, so the runtime is not shown.
