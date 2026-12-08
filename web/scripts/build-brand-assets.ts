/**
 * Builds the web-ready iSchoolie brand files from the supplied artwork (npm run assets:brand):
 *  - assets/brand/ischoolie-logo.svg      symbol + wordmark
 *  - assets/brand/ischoolie-app-icon.png  white symbol on a purple square
 *
 * Nothing is redrawn: the logo is only cropped to its ink, and the app icon only resized. The
 * purple symbol is too dark for dark surfaces, so that variant is all white.
 */
import sharp from "sharp";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const LOGO = "assets/brand/ischoolie-logo.svg";
const ICON = "assets/brand/ischoolie-app-icon.png";
const OUT = "public/brand";
/** The artwork's ink inside its 2172×724 canvas, with a small margin. */
const CROP = { x: 80, y: 180, width: 2018, height: 382 };

async function main() {
  mkdirSync(OUT, { recursive: true });
  const logo = readFileSync(LOGO, "utf8").replace(/width="2172" height="724" viewBox="0 0 2172 724"/, `width="${CROP.width}" height="${CROP.height}" viewBox="${CROP.x} ${CROP.y} ${CROP.width} ${CROP.height}"`);
  if (!logo.includes(`viewBox="${CROP.x} `)) throw new Error("The logo's canvas changed: update CROP.");
  writeFileSync(`${OUT}/ischoolie-logo.svg`, logo);
  writeFileSync(`${OUT}/ischoolie-logo-on-dark.svg`, logo.replace(/fill="#[0-9a-f]{6}"/gi, 'fill="#ffffff"'));

  const square = (size: number) => sharp(ICON).resize(size, size).flatten({ background: "#4409dd" }).png({ compressionLevel: 9 });
  /** Rounded corners for places that don't round icons themselves (browser tabs, inside the app). */
  const rounded = async (size: number) => {
    const r = Math.round(size * 0.22);
    const mask = Buffer.from(`<svg width="${size}" height="${size}"><rect width="${size}" height="${size}" rx="${r}"/></svg>`);
    return sharp(await square(size).toBuffer()).ensureAlpha().composite([{ input: mask, blend: "dest-in" }]).png({ compressionLevel: 9 }).toBuffer();
  };
  writeFileSync(`${OUT}/ischoolie-symbol.png`, await rounded(216));
  writeFileSync("src/app/icon.png", await rounded(512));
  // Phones round these themselves.
  await square(180).toFile("src/app/apple-icon.png");
  await square(192).toFile(`${OUT}/icon-192.png`);
  await square(512).toFile(`${OUT}/icon-512.png`);

  // Android shows only the middle 72/108 of an app icon's foreground, so the white symbol is shrunk
  // by that much: on the phone it then looks exactly like the app icon.
  const inner = Math.round((1024 * 72) / 108);
  const white = await sharp(ICON).flatten({ background: "#4409dd" }).resize(inner, inner).extractChannel("red").linear(255 / (255 - 0x44), (-0x44 * 255) / (255 - 0x44)).toBuffer();
  const pad = (1024 - inner) / 2;
  const symbol = await sharp({ create: { width: inner, height: inner, channels: 3, background: "#ffffff" } }).joinChannel(white).png().toBuffer();
  await sharp(symbol)
    .extend({ top: Math.floor(pad), left: Math.floor(pad), bottom: Math.ceil(pad), right: Math.ceil(pad), background: { r: 255, g: 255, b: 255, alpha: 0 } })
    .png({ compressionLevel: 9 })
    .toFile("../mobile/assets/android-icon.png");

  // favicon.ico: an ICO container holding 16/32/48 px PNGs.
  const sizes = [16, 32, 48];
  const pngs = await Promise.all(sizes.map(rounded));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(sizes.length, 4);
  const dir = Buffer.alloc(16 * sizes.length);
  let offset = header.length + dir.length;
  sizes.forEach((s, i) => {
    const e = i * 16;
    dir.writeUInt8(s, e);
    dir.writeUInt8(s, e + 1);
    dir.writeUInt16LE(1, e + 4); // color planes
    dir.writeUInt16LE(32, e + 6); // bits per pixel
    dir.writeUInt32LE(pngs[i].length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += pngs[i].length;
  });
  writeFileSync("src/app/favicon.ico", Buffer.concat([header, dir, ...pngs]));
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
