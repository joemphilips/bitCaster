# bitCaster brand assets

The bitCaster mark is a "b" inside a ring with two colors.

| File                                                                | Use                                               |
| ------------------------------------------------------------------- | ------------------------------------------------- |
| `mark-on-light.svg`, `mark-on-light-1024.png`                       | Mark on a transparent background, for light pages |
| `mark-on-dark.svg`, `mark-on-dark-1024.png`                         | Mark on a transparent background, for dark pages  |
| `avatar-light.svg`, `avatar-light-512.png`, `avatar-light-1024.png` | Square avatar with a white background             |
| `avatar-dark.svg`, `avatar-dark-512.png`, `avatar-dark-1024.png`    | Square avatar with a dark background              |
| `avatar-blue.svg`, `avatar-blue-512.png`, `avatar-blue-1024.png`    | Square avatar with a blue background              |
| `build.py`                                                          | Makes all the files above                         |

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

## Trademark

The Apache License 2.0 does not give trademark rights to the bitCaster name and logo (section 6).
