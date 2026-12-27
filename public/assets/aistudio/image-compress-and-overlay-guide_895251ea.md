# Compressing Images & Writing Text Overlays (ImageMagick)

## Compress an image: 4-6MB → ~150KB

Three moves, in this order — resize first, since file size scales with *area*, not just width:

```bash
convert input.jpg -resize 1000x1500 -strip -quality 80 output.jpg
```

- `-resize 1000x1500` → shrinks dimensions (biggest single win; halving width ≈ quartering file size)
- `-strip` → removes invisible EXIF/metadata baggage
- `-quality 80` → re-encodes as JPEG at a sweet spot: visually clean, dramatically smaller
- Keep PNG (skip this) for screenshots/logos/sharp text — JPEG mangles hard edges

## Write a text overlay on a photo

**Step 1 — build a dark gradient "scrim"** so text has contrast against anything:
```bash
convert -size 1000x1500 gradient:"rgba(0,0,0,0)-rgba(0,0,0,0.82)" scrim.png
```

**Step 2 — composite it onto the photo:**
```bash
convert photo.jpg scrim.png -gravity south -composite darkened.jpg
```

**Step 3 — write the text with `-annotate`:**
```bash
convert darkened.jpg \
  -gravity south -font DejaVu-Sans-Bold -pointsize 68 -fill white \
  -annotate +0+185 "RISKING YOUR" \
  -annotate +0+95 "DEPOSIT?" \
  -font DejaVu-Sans -pointsize 32 -fill '#E8E1D6' \
  -annotate +0+40 "no-drill wall mounts" \
  final.jpg
```

- `-gravity south` / `north` → anchors text to bottom or top (pick whichever side of the photo is visually "clean")
- `-annotate +0+Y "text"` → each line, stacked by adjusting the Y offset
- Smaller `-pointsize` + lighter `-fill` color on the last line → a subtle subtext under the bold headline

**All-in-one** (scrim + composite + text, single command):
```bash
convert photo.jpg scrim.png -gravity south -composite \
  -gravity south -font DejaVu-Sans-Bold -pointsize 68 -fill white \
  -annotate +0+185 "LINE ONE" -annotate +0+95 "LINE TWO" \
  final.jpg
```
