// The picture shown when a link to the city is shared: 1200 by 630, the city's title and description over a still, and
// "Part of Living World" in small type unless the city file says "credit": false.
//   node tools/dev/social.mjs <still.png> [focus, as CSS object-position, default "50% 45%"]
// Writes cities/<id>/static/media/social.jpg for the city in use (CITY, boston when unset).
import { launch } from './browser.mjs'; import { readFileSync, mkdirSync } from 'node:fs';
const id = process.env.CITY || 'boston', city = JSON.parse(readFileSync(`cities/${id}/city.json`, 'utf8')), bg = process.argv[2], focus = process.argv[3] ?? '50% 45%';
if (!bg) { console.error('usage: node tools/dev/social.mjs <still.png> [focus]'); process.exit(1); }
const data = (f, type) => `data:${type};base64,` + readFileSync(f).toString('base64'), esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const serif = data('node_modules/@fontsource/newsreader/files/newsreader-latin-500-normal.woff2', 'font/woff2'), sans = data('node_modules/@fontsource-variable/instrument-sans/files/instrument-sans-latin-wght-normal.woff2', 'font/woff2');
const b = await launch(1200, 630), p = await b.newPage({ viewport: { width: 1200, height: 630 } });
await p.setContent(`<style>@font-face{font-family:N;src:url(${serif})}@font-face{font-family:I;src:url(${sans});font-weight:400 700}*{margin:0}body{width:1200px;height:630px;background:#14181d;color:#fffdf6;font-family:I;position:relative;overflow:hidden}
img{position:absolute;inset:0;width:100%;height:100%;object-fit:cover;object-position:${focus}}.g{position:absolute;inset:0;background:linear-gradient(8deg,#0b0f14eb 8%,#0b0f1400 60%)}.t{position:absolute;left:56px;right:56px;bottom:50px}
h1{font:500 84px/1 N;letter-spacing:-.018em;text-shadow:0 2px 30px #0009,0 0 4px #0006}p{font-size:29px;margin-top:14px;color:#fffdf6eb;text-shadow:0 1px 14px #000c,0 0 3px #0009}p.w{font-size:19px;margin-top:16px;color:#fffdf6b8}</style>
<img src="${data(bg, bg.endsWith('.png') ? 'image/png' : 'image/jpeg')}"><div class=g></div><div class=t><h1>${esc(city.title)}</h1><p>${esc(city.description)}</p>${city.credit !== false ? '<p class=w>Part of Living World · world.pja.fyi</p>' : ''}</div>`);
await p.evaluate(() => Promise.all([document.fonts.ready, ...[...document.images].map((i) => i.decode())])); await p.waitForTimeout(300);
mkdirSync(`cities/${id}/static/media`, { recursive: true }); const out = `cities/${id}/static/media/social.jpg`;
await p.screenshot({ path: out, type: 'jpeg', quality: 86 }); await b.close(); console.log(out);
