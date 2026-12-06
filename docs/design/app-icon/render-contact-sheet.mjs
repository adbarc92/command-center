// Renders every option SVG at 16/32/64/256 px and composes a contact sheet (light + dark rows).
// Needs @resvg/resvg-js (no browser, no window): run it from a scratch folder where `npm i @resvg/resvg-js@2` was done.
// Usage: node render-contact-sheet.mjs <svg dir> <out contact sheet png> [zoom sheet png]
import { Resvg } from '@resvg/resvg-js';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';

const [dir, out, zoomOut] = process.argv.slice(2);
const sizes = [16, 32, 64, 256];
const files = readdirSync(dir).filter((f) => f.endsWith('.svg')).sort();

const png = (svg, w) =>
  new Resvg(svg, { fitTo: { mode: 'width', value: w } }).render().asPng();
const uri = (buf) => `data:image/png;base64,${buf.toString('base64')}`;

const rendered = files.map((f) => {
  const svg = readFileSync(join(dir, f), 'utf8');
  return { name: basename(f, '.svg'), imgs: Object.fromEntries(sizes.map((s) => [s, png(svg, s)])) };
});

const pad = 24, labelW = 170, cellGap = 28, rowH = 256 + pad * 2;
const rowW = labelW + sizes.reduce((a, s) => a + s + cellGap, 0) + pad;
const bgs = [
  { name: 'light', fill: '#f3f3f3', ink: '#222' },
  { name: 'dark', fill: '#1b1b1b', ink: '#ddd' },
];
const W = rowW * 2, H = rowH * rendered.length + 40;
let body = '';
bgs.forEach((bg, bi) => {
  const x0 = bi * rowW;
  body += `<rect x="${x0}" y="0" width="${rowW}" height="${H}" fill="${bg.fill}"/>`;
  body += `<text x="${x0 + pad}" y="28" font-family="Segoe UI, Arial" font-size="16" fill="${bg.ink}">${bg.name} background · 16 / 32 / 64 / 256 px</text>`;
  rendered.forEach((r, ri) => {
    const y = 40 + ri * rowH;
    body += `<text x="${x0 + pad}" y="${y + rowH / 2}" font-family="Segoe UI, Arial" font-size="18" fill="${bg.ink}">${r.name}</text>`;
    let x = x0 + labelW;
    for (const s of sizes) {
      const iy = y + pad + (256 - s);
      body += `<image x="${x}" y="${iy}" width="${s}" height="${s}" href="${uri(r.imgs[s])}"/>`;
      x += s + cellGap;
    }
  });
});
const sheet = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${body}</svg>`;
writeFileSync(out, new Resvg(sheet, { font: { loadSystemFonts: true } }).render().asPng());

if (zoomOut) {
  // 16 and 32 px renders blown up 8x / 4x with nearest-neighbour, to judge small-size legibility.
  let z = '';
  const half = labelW + 2 * (128 + 24), zW = half * 2, zH = rendered.length * 152 + 56;
  bgs.forEach((bg, bi) => {
    const x0 = bi * half;
    z += `<rect x="${x0}" y="0" width="${half}" height="${zH}" fill="${bg.fill}"/>`;
    z += `<text x="${x0 + 24}" y="28" font-family="Segoe UI, Arial" font-size="16" fill="${bg.ink}">${bg.name} · 16 px ×8 and 32 px ×4, unsmoothed</text>`;
    rendered.forEach((r, ri) => {
      const y = 56 + ri * 152;
      z += `<text x="${x0 + 24}" y="${y + 70}" font-family="Segoe UI, Arial" font-size="18" fill="${bg.ink}">${r.name}</text>`;
      z += `<image x="${x0 + labelW}" y="${y}" width="128" height="128" image-rendering="optimizeSpeed" href="${uri(r.imgs[16])}"/>`;
      z += `<image x="${x0 + labelW + 152}" y="${y}" width="128" height="128" image-rendering="optimizeSpeed" href="${uri(r.imgs[32])}"/>`;
    });
  });
  const zsvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${zW}" height="${zH}">${z}</svg>`;
  writeFileSync(zoomOut, new Resvg(zsvg, { font: { loadSystemFonts: true } }).render().asPng());
}
console.log(`wrote ${out} (${W}x${H})`);
