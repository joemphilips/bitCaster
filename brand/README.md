# bitCaster brand assets

The bitCaster mark is a "b" inside a ring with two colors.

| File                                                                | Use                                               |
| ------------------------------------------------------------------- | ------------------------------------------------- |
| `mark-on-light.svg`, `mark-on-light-1024.png`                       | Mark on a transparent background, for light pages |
| `mark-on-dark.svg`, `mark-on-dark-1024.png`                         | Mark on a transparent background, for dark pages  |
| `avatar-light.svg`, `avatar-light-512.png`, `avatar-light-1024.png` | Square avatar with a white background             |
| `avatar-dark.svg`, `avatar-dark-512.png`, `avatar-dark-1024.png`    | Square avatar with a dark background              |
| `avatar-blue.svg`, `avatar-blue-512.png`, `avatar-blue-1024.png`    | Square avatar with a blue background              |
| `icon-dark.svg`                                                     | Mark on a dark disc, for app icons                |
| `favicon.svg`                                                       | Mark whose b follows the browser color scheme     |
| `lockup-on-light.svg`, `lockup-on-dark.svg`                         | Mark and wordmark, for light and dark pages       |
| `wordmark.svg`                                                      | The wordmark as outlines of Inter Bold            |
| `build.py`                                                          | Makes all the files above, except `wordmark.svg`  |
| `wordmark.mjs`                                                      | Makes `wordmark.svg`                              |

An avatar fills the full square. The mark uses 74% of the avatar width, so a circular crop keeps a margin.

## Colors

- Blue `#2563eb`: 64% of the ring.
- Orange `#f7931a`: 36% of the ring.

In `avatar-blue`, the blue part of the ring is white.

## Rebuild

Change `build.py`, not the generated files. Then run this command from any directory:

```bash
python3 brand/build.py
```

The script needs Python 3 and `rsvg-convert` from librsvg. It writes the SVG and PNG files next to itself.
It also writes the copies that the app and the docs site serve:

- `bitCaster-app/public/`: `favicon.svg`, `favicon.ico`, `apple-touch-icon.png`, `pwa-192x192.png`, `pwa-512x512.png`, `pwa-maskable-512x512.png`.
- `bitCaster-app/src/components/shell/bitCasterLockup.ts`: the lockup geometry for the app header.
- `bitCaster-doc/public/`: `favicon.svg`, and the mark alone as `logo.svg` (dark pages) and `logo-light.svg`. The docs header shows the site title beside it.

The wordmark is "bitCaster" in Inter Bold, converted to outlines. Make it again only when the wordmark changes. Run `npm ci` in `bitCaster-doc` first, because the script uses a font parser from the docs site dependencies:

```bash
node brand/wordmark.mjs <Inter Bold font file, .woff or .ttf>
```

Then run `build.py`.

## Trademark

The Apache License 2.0 does not give trademark rights to the bitCaster name and logo (section 6).
