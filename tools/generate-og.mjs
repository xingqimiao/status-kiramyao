/**
 * Generate `static/og.png` — the social card for status.kiramyao.com.
 *
 *   node tools/generate-og.mjs
 *
 * Run from the repo root. There is deliberately no `sharp` in this repo's
 * `package.json`: the service deploys with no install step and no `node_modules`,
 * and a build-time dependency would put one on the box. So the generator borrows the
 * `sharp` the tracker has already installed, from `SHARP_FROM`
 * (default `E:/HRT/node_modules/sharp`), and the card it writes is a committed file
 * that ships like any other icon. `static/` is the source of truth; re-run this only
 * when the card's composition changes.
 *
 * Composition: black field, the site's icon on the left, "KiraMyao Status" in Google
 * Sans on the right, vertically centred as one unit. The icon is the exact 512px
 * favicon, resized rather than redrawn, so the card and the tab cannot drift.
 *
 * Two things about this card are measured rather than assumed, because both bit the
 * first attempt:
 *
 *   - **The icon is composited as a resized PNG, never as a second SVG layer.**
 *     librsvg decides a nested `<image>`'s size from the SVG's own `width`/`height`
 *     and ignores the x/y/width/height on the element, so asking for a 288px icon at
 *     x=96 drew a 450px tool icon at x=75 with its top cut off at the canvas edge.
 *     Resizing first also clears the 512px source's 72 dpi density, which is what
 *     made it 450 rather than 288.
 *   - **The title's width is read off the render, not estimated from a per-character
 *     advance.** See `textEnd` — an estimate said 88px fitted and the render ran the
 *     string off the right edge.
 *
 * The icon's own field is #131311 against a #000 card, which shows as a grey
 * rectangle, so it is forced to the card's black before compositing. `flatten()` and
 * `removeAlpha()` do **not** do this: the source is opaque RGB with no alpha, so
 * flatten has nothing to flatten and removeAlpha only drops a channel it never had.
 * Neither does `threshold()` — that runs in linear light, where the pink artwork reads
 * well below the cutoff and the whole icon comes back as one white blob. What works
 * is a plain sRGB byte cutoff over the raw pixels: the field measures 15..19, the
 * artwork starts far above it, and 22% of the icon is field.
 */
import { writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const sharp = require(process.env.SHARP_FROM ?? 'E:/HRT/node_modules/sharp');

// 1200x630 is what `lib/view.mjs` declares to crawlers and what every timeline
// renders at 1.91:1 without cropping.
const W = 1200;
const H = 630;

const BACKGROUND = '#000000';
const ICON = 288;
// Everything at or below this sRGB channel value becomes black. Above the field's own
// 19 and its 8-bit rounding noise, far below the darkest artwork.
const ICON_FIELD_CUTOFF = 40;
/**
 * How much of the icon the cutoff is expected to consume. The field is a solid
 * background slab, so this is stable for a given icon; a large move means the cutoff
 * has started eating artwork, which is the one way this can go wrong quietly.
 */
const ICON_FIELD_SHARE = 22;
const ICON_X = Math.round(W * 0.08);
const GAP = 56;
const TEXT_X = ICON_X + ICON + GAP;
const RIGHT_MARGIN = 48;

const TITLE = 'KiraMyao Status';
// Google Sans first and unrestrained: librsvg selects the family by name rather than
// measuring and substituting glyph by glyph, and the owner asked for it by name. The
// rest of the stack is what a machine without it lands on.
const FONT_STACK = "'Google Sans', 'Product Sans', 'Google Sans Text', "
  + "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, 'Helvetica Neue', Arial, sans-serif";

// Sized to the space the icon actually leaves. At 84 the string measures 608px into
// a 616px gap, which is 1.3% of slack — tight, but the gap is the card's composition
// and the string is fixed, so it is a measured fit rather than a hopeful one. The
// assertion below is what keeps that true if the title is ever re-worded.
const TITLE_FS = 84;
const TITLE_WEIGHT = 500;

/** The layer the text is drawn on. Also the canvas `measureWidth` renders against. */
const textSvg = (fontSize) => `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">
  <rect width="${W}" height="${H}" fill="${BACKGROUND}"/>
  <text x="${TEXT_X}" y="${Math.round(H / 2)}" dominant-baseline="central"
        font-family="${FONT_STACK}"
        font-size="${fontSize}" font-weight="${TITLE_WEIGHT}" letter-spacing="-1.5"
        fill="#FFFFFF">${TITLE}</text>
</svg>`;

const svgText = (fontSize) => Buffer.from(textSvg(fontSize));

/**
 * The right-hand edge of the drawn string, in pixels, by rendering it and reading the
 * last lit column. Greyscale and raw so the scan is over one byte per pixel.
 */
async function textEdges(fontSize) {
  const { data, info } = await sharp(svgText(fontSize))
    .greyscale().raw().toBuffer({ resolveWithObject: true });
  let last = -1;
  for (let x = 0; x < info.width; x += 1) {
    for (let y = 0; y < info.height; y += 1) {
      // The threshold is well above the #000 field and below any antialiased stem.
      if (data[y * info.width + x] > 40) {
        last = x;
        break;
      }
    }
  }
  return last + 1;
}

// Ink starts a few pixels right of TEXT_X — 'K' carries that much left sidebearing —
// and it scales with the font size, so the guard is on the ink landing in the right
// place rather than on TEXT_X itself. A large gap here means the font stack resolved
// to a face that does not set this string the way the card was measured for. The
// position is otherwise unconstrained: the string is drawn from TEXT_X and a
// substitution changes only how far right it reaches.
const textEnd = await textEdges(TITLE_FS);
const textStart = Math.round(TITLE_FS * 0.072);
if (textStart > 24) throw new Error(`the title's ink starts ${textStart}px in; expected ~6`);

const slack = W - RIGHT_MARGIN - textEnd;
if (slack < 0) {
  // Not a style preference: a title past the right edge is cropped in every timeline
  // that renders this card, and nothing downstream would ever show it.
  const fits = [];
  for (let fs = TITLE_FS - 2; fs >= 48; fs -= 2) {
    if (await textEdges(fs) <= W - RIGHT_MARGIN) {
      fits.push(fs);
      break;
    }
  }
  throw new Error(
    `"${TITLE}" overruns the card by ${-slack}px at ${TITLE_FS}px`
    + (fits.length ? `; ${fits[0]}px fits` : ' and does not fit at any size down to 48px'),
  );
}

/**
 * The icon, its field forced to black and scaled to the slot it occupies.
 *
 * The cutoff is a plain comparison over raw sRGB bytes, applied before the resize: it
 * is a per-pixel test on the source, and resizing first would blend field pixels with
 * artwork pixels and hand the result intermediate values the cutoff then decides
 * differently. The source is square, so resizing afterwards cannot distort it.
 */
const { data: iconSrc, info: iconSrcInfo } = await sharp('static/icon-512.png')
  .raw().toBuffer({ resolveWithObject: true });
let blackPixels = 0;
for (let i = 0; i < iconSrc.length; i += iconSrcInfo.channels) {
  if (Math.max(iconSrc[i], iconSrc[i + 1], iconSrc[i + 2]) <= ICON_FIELD_CUTOFF) {
    iconSrc[i] = 0;
    iconSrc[i + 1] = 0;
    iconSrc[i + 2] = 0;
    blackPixels += 1;
  }
}
const blackShare = (100 * blackPixels) / (iconSrcInfo.width * iconSrcInfo.height);
if (Math.abs(blackShare - ICON_FIELD_SHARE) > 6) {
  throw new Error(
    `the cutoff blacked out ${blackShare.toFixed(1)}% of the icon, expected about `
    + `${ICON_FIELD_SHARE}% — it is eating artwork or missing the field`,
  );
}

const icon = await sharp(iconSrc, {
  raw: { width: iconSrcInfo.width, height: iconSrcInfo.height, channels: iconSrcInfo.channels },
})
  .resize(ICON, ICON)
  .png()
  .toBuffer();

const png = await sharp(Buffer.from(textSvg(TITLE_FS)))
  .composite([{ input: icon, left: ICON_X, top: Math.round((H - ICON) / 2) }])
  .png({ compressionLevel: 9 })
  .toBuffer();

writeFileSync('static/og.png', png);
process.stdout.write(
  `static/og.png written: ${W}x${H}\n`
  + `  icon  ${ICON}px at x=${ICON_X}, y=${Math.round((H - ICON) / 2)}\n`
  + `  title "${TITLE}" ${TITLE_FS}px, ink ends at ${textEnd}, ${slack}px to the margin\n`,
);
