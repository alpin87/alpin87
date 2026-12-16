import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import sharp from "sharp";
import * as simpleIcons from "simple-icons";
import subsetFont from "subset-font";

const here = new URL("./", import.meta.url);
const read = (path, enc) => readFile(new URL(path, here), enc);
const config = JSON.parse(await read("config.json", "utf8"));
const real = await read("data/github.json", "utf8").then(JSON.parse, () => null);
const data = real ?? sampleData();

const THEMES = {
  light: { card: "#FBF3EC", border: "#EAD3CC", text: "#1E0B0C", dim: "#7A5E5A", sq: ["#F1E2DD", "#F7C6BF", "#F08A80", "#E1141A", "#9A0B10"] },
  dark: { card: "#140A0B", border: "#2E1A1C", text: "#FBF3EC", dim: "#A98F8B", sq: ["#24100F", "#5A0D12", "#9A1218", "#E1141A", "#FF5A5E"] },
};
/** GitHub 테마와 관계없이 다크 카드만 쓴다. "light"를 더하면 테마를 따라 바뀐다. */
const MODES = ["dark"];
const ACCENT = { light: "#E1141A", dark: "#FF5A5E" };

// ---------------------------------------------------------------- 공통 도구

const r1 = n => Math.round(n * 10) / 10;
const esc = s => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const isWide = ch => /[ᄀ-ᇿ　-鿿가-힯＀-｠]/.test(ch);
const textWidth = (s, size) => [...s].reduce((w, ch) => w + (isWide(ch) ? 1 : 0.6), 0) * size;
const num = n => n.toLocaleString("en-US");

/** 실행할 때마다 같은 그림이 나와야 바뀐 것이 있을 때만 커밋된다. */
function rng(seed) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function wrap(text, size, max) {
  const lines = [""];
  for (const word of text.split(" ")) {
    const next = lines.at(-1) ? `${lines.at(-1)} ${word}` : word;
    if (textWidth(next, size) > max && lines.at(-1)) lines.push(word);
    else lines[lines.length - 1] = next;
  }
  return lines;
}

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map(i => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}
/** 카드 배경에 묻히는 브랜드 색은 글자색으로 바꾼다. */
function readable(hex, theme) {
  const [hi, lo] = [luminance(hex), luminance(theme.card)].sort((a, b) => b - a);
  return (hi + 0.05) / (lo + 0.05) < 2.2 ? theme.text : hex;
}

function mix(a, b, t) {
  const at = (hex, i) => parseInt(hex.slice(i, i + 2), 16);
  return "#" + [1, 3, 5].map(i => Math.round(at(a, i) + (at(b, i) - at(a, i)) * t).toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------- 폰트

const FONTS = {
  J400: { file: "JetBrainsMono.ttf", axes: { wght: 400 } },
  J700: { file: "JetBrainsMono.ttf", axes: { wght: 700 } },
  N400: { file: "NanumGothicCoding-Regular.ttf" },
  N700: { file: "NanumGothicCoding-Bold.ttf" },
};
for (const f of Object.values(FONTS)) f.buffer = await read(`fonts/${f.file}`);

async function fontFaces(chars) {
  let css = "";
  for (const weight of [400, 700]) {
    const all = [...chars[weight]];
    for (const [family, letters] of [["J", all.filter(c => !isWide(c))], ["N", all.filter(isWide)]]) {
      if (!letters.length) continue;
      const font = FONTS[family + weight];
      const out = await subsetFont(font.buffer, letters.join(""), { targetFormat: "woff2", variationAxes: font.axes });
      css += `@font-face{font-family:${family};font-weight:${weight};src:url(data:font/woff2;base64,${out.toString("base64")}) format("woff2")}`;
    }
  }
  return css;
}

// ---------------------------------------------------------------- 카드

const LOOP = 13;
const CLEAR = 12;

const MOVES = {
  pop: { from: "opacity:0;transform:scale(.2)", to: "opacity:1;transform:none", time: 0.3 },
  fade: { from: "opacity:0", to: "opacity:1", time: 0.4 },
  drop: { from: "opacity:0;transform:translateY(-60px)", to: "opacity:1;transform:none", time: 0.35 },
  flip: { from: "opacity:0;transform:scaleX(0)", to: "opacity:1;transform:none", time: 0.45 },
  slide: { from: "opacity:0;transform:translateX(-14px)", to: "opacity:1;transform:none", time: 0.4 },
};

class Card {
  constructor(w, h, mode, label) {
    Object.assign(this, { w, h, mode, label, theme: THEMES[mode], accent: ACCENT[mode] });
    this.body = [];
    this.defs = "";
    this.css = "";
    this.keyframes = new Map();
    this.chars = { 400: new Set(), 700: new Set() };
  }

  add(...parts) {
    this.body.push(...parts);
    return this;
  }

  /**
   * 한 바퀴 안에서 at초에 나타나 CLEAR초 무렵 사라지는 클래스를 만든다.
   * animation-delay를 쓰면 사라지는 시점이 다음 바퀴로 밀리므로 시점마다 keyframes를 둔다.
   */
  at(move, at) {
    const tick = Math.round(at * 10);
    const name = `${move}${tick}`;
    if (!this.keyframes.has(name)) {
      const { from, to, time } = MOVES[move];
      const pct = s => `${r1((s / LOOP) * 100)}%`;
      const start = tick / 10;
      const clear = CLEAR + Math.min(start, 5) * 0.1;
      this.keyframes.set(
        name,
        `@keyframes ${name}{0%,${pct(start)}{${from}}${pct(start + time)},${pct(clear)}{${to}}${pct(clear + 0.4)},100%{${from}}}.${name}{animation-name:${name}}`,
      );
    }
    return `a ${name}`;
  }

  text(x, y, value, { size = 16, weight = 400, fill = this.theme.text, anchor, cls } = {}) {
    for (const ch of String(value)) this.chars[weight].add(ch);
    return `<text x="${r1(x)}" y="${r1(y)}" font-size="${size}"${weight === 700 ? ' font-weight="700"' : ""} fill="${fill}"${anchor ? ` text-anchor="${anchor}"` : ""}${cls ? ` class="${cls}"` : ""}>${esc(value)}</text>`;
  }

  square(x, y, s, fill, cls, extra = "") {
    return `<rect x="${r1(x)}" y="${r1(y)}" width="${r1(s)}" height="${r1(s)}" rx="${r1(s * 0.18)}" fill="${fill}"${cls ? ` class="${cls}"` : ""}${extra}/>`;
  }

  heading(title, command, { x = 40, y = 46 } = {}) {
    this.add(
      this.square(x, y - 12, 12, this.accent),
      this.text(x + 22, y, title, { size: 19, weight: 700 }),
      this.text(x + 22 + textWidth(title, 19) + 14, y, command, { size: 15, fill: this.theme.dim }),
    );
    return this;
  }

  /** 실제 데이터가 없을 때만 붙는다. */
  sampleLabel() {
    if (!real) this.add(this.text(this.w - 30, 46, "Sample data", { size: 14, fill: this.theme.dim, anchor: "end" }));
    return this;
  }

  async save(name) {
    const { w, h, theme } = this;
    const style =
      (await fontFaces(this.chars)) +
      `text{font-family:J,N,monospace;white-space:pre}` +
      `.a{animation-duration:${LOOP}s;animation-iteration-count:infinite;animation-timing-function:ease-out;transform-box:fill-box;transform-origin:center}` +
      [...this.keyframes.values()].join("") +
      this.css +
      `@media(prefers-reduced-motion:reduce){*{animation:none!important}}`;
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" role="img" aria-label="${esc(this.label)}">` +
      `<title>${esc(this.label)}</title><style>${style}</style>${this.defs ? `<defs>${this.defs}</defs>` : ""}` +
      `<rect x=".75" y=".75" width="${w - 1.5}" height="${h - 1.5}" rx="18" fill="${theme.card}" stroke="${theme.border}" stroke-width="1.5"/>` +
      `${this.body.join("")}</svg>\n`;
    await writeFile(new URL(`cards/${name}-${this.mode}.svg`, here), svg);
  }
}

const LINE_ICONS = {
  cloud: "M7 18.5h10a4.5 4.5 0 0 0 .6-8.96A6 6 0 0 0 6.1 10.6 4 4 0 0 0 7 18.5Z",
  database: "M4 6c0-1.7 3.6-3 8-3s8 1.3 8 3-3.6 3-8 3-8-1.3-8-3Zm0 0v12c0 1.7 3.6 3 8 3s8-1.3 8-3V6M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3",
  globe: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18ZM3 12h18M12 3c5 5 5 13 0 18M12 3c-5 5-5 13 0 18",
  mail: "M3 5.5h18v13H3zM3 6.5l9 7 9-7",
};

function icon(card, id, x, y, size) {
  const place = `transform="translate(${r1(x)} ${r1(y)}) scale(${r1((size / 24) * 100) / 100})"`;
  if (id.startsWith("line:")) {
    return `<path ${place} d="${LINE_ICONS[id.slice(5)]}" fill="none" stroke="${card.accent}" stroke-width="1.7" stroke-linejoin="round" stroke-linecap="round"/>`;
  }
  const logo = simpleIcons[id];
  if (!logo) throw new Error(`simple-icons에 ${id}가 없습니다. config.json에서 line: 아이콘을 쓰세요.`);
  return `<path ${place} d="${logo.path}" fill="${readable(`#${logo.hex}`, card.theme)}"/>`;
}

// ---------------------------------------------------------------- 1. 헤더

// 5x7 픽셀 글꼴. 한 줄이 한 행이고 1이 켜진 칸이다.
const GLYPHS = Object.fromEntries(
  Object.entries({
    A: "01110 10001 10001 11111 10001 10001 10001", B: "11110 10001 10001 11110 10001 10001 11110",
    C: "01111 10000 10000 10000 10000 10000 01111", D: "11110 10001 10001 10001 10001 10001 11110",
    E: "11111 10000 10000 11110 10000 10000 11111", F: "11111 10000 10000 11110 10000 10000 10000",
    G: "01111 10000 10000 10011 10001 10001 01111", H: "10001 10001 10001 11111 10001 10001 10001",
    I: "11111 00100 00100 00100 00100 00100 11111", J: "00111 00001 00001 00001 00001 10001 01110",
    K: "10001 10010 10100 11000 10100 10010 10001", L: "10000 10000 10000 10000 10000 10000 11111",
    M: "10001 11011 10101 10101 10001 10001 10001", N: "10001 11001 10101 10011 10001 10001 10001",
    O: "01110 10001 10001 10001 10001 10001 01110", P: "11110 10001 10001 11110 10000 10000 10000",
    Q: "01110 10001 10001 10001 10101 10010 01101", R: "11110 10001 10001 11110 10100 10010 10001",
    S: "01111 10000 10000 01110 00001 00001 11110", T: "11111 00100 00100 00100 00100 00100 00100",
    U: "10001 10001 10001 10001 10001 10001 01110", V: "10001 10001 10001 10001 10001 01010 00100",
    W: "10001 10001 10001 10101 10101 11011 10001", X: "10001 10001 01010 00100 01010 10001 10001",
    Y: "10001 10001 01010 00100 00100 00100 00100", Z: "11111 00001 00010 00100 01000 10000 11111",
    0: "01110 10001 10011 10101 11001 10001 01110", 1: "00100 01100 00100 00100 00100 00100 01110",
    2: "01110 10001 00001 00110 01000 10000 11111", 3: "11110 00001 00001 01110 00001 00001 11110",
    4: "00010 00110 01010 10010 11111 00010 00010", 5: "11111 10000 11110 00001 00001 10001 01110",
    6: "01110 10000 10000 11110 10001 10001 01110", 7: "11111 00001 00010 00100 01000 01000 01000",
    8: "01110 10001 10001 01110 10001 10001 01110", 9: "01110 10001 10001 01111 00001 00001 01110",
  }).map(([ch, rows]) => [ch, rows.split(" ")]),
);

const FACE = 40;

/** 사진을 40x40으로 줄여 칸마다 밝기 0(어두움)~1(밝음), 배경은 null로 돌려준다. 배경이 밝고 단순해야 한다. */
async function readPhoto({ file, crop }) {
  const input = sharp(await read(file)).rotate();
  const { width, height } = await input.metadata();
  const size = crop?.size ?? Math.min(width, height);
  const { data: px, info } = await input
    .extract({ left: crop?.left ?? Math.round((width - size) / 2), top: crop?.top ?? 0, width: size, height: size })
    .resize(FACE, FACE)
    .removeAlpha()
    .toColourspace("srgb")
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = i => [...px.subarray(i * info.channels, i * info.channels + 3)];
  const corner = at(0).map((v, c) => (v + at(FACE - 1)[c]) / 2);
  const light = Array.from({ length: FACE * FACE }, (_, i) => {
    const rgb = at(i);
    return Math.hypot(...rgb.map((v, c) => v - corner[c])) > 45 ? 0.299 * rgb[0] + 0.587 * rgb[1] + 0.114 * rgb[2] : null;
  });
  const seen = light.filter(v => v !== null);
  const [lo, hi] = [Math.min(...seen), Math.max(...seen)];
  return { tones: light.map(v => (v === null ? null : (v - lo) / (hi - lo || 1))) };
}

/** 사진 위에 좌표로 딴 윤곽을 40x40 도트로 옮긴다. 뒤에 적은 도형이 앞의 도형을 덮는다. */
async function readArt({ art }) {
  const { view, shapes, lines, cigarette } = JSON.parse(await read(art, "utf8"));
  const step = view.size / FACE;
  const inside = (points, x, y) => {
    let hit = false;
    for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
      const [xi, yi] = points[i];
      const [xj, yj] = points[j];
      if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) hit = !hit;
    }
    return hit;
  };
  const tones = Array.from({ length: FACE * FACE }, (_, i) => {
    const x = view.left + ((i % FACE) + 0.5) * step;
    const y = view.top + (Math.floor(i / FACE) + 0.5) * step;
    return shapes.findLast(s => inside(s.points, x, y))?.tone ?? null;
  });
  const toCell = ([x, y]) => [Math.floor((x - view.left) / step), Math.floor((y - view.top) / step)];
  const trace = (from, to) => {
    const [[x0, y0], [x1, y1]] = [toCell(from), toCell(to)];
    const n = Math.max(Math.abs(x1 - x0), Math.abs(y1 - y0));
    return Array.from({ length: n + 1 }, (_, i) => [Math.round(x0 + ((x1 - x0) * i) / n), Math.round(y0 + ((y1 - y0) * i) / n)]);
  };
  for (const line of lines) for (const [x, y] of trace(line.from, line.to)) tones[y * FACE + x] = line.tone;
  return { tones, cigarette: cigarette && trace(cigarette.from, cigarette.to) };
}
const face = await (config.avatar.art ? readArt : readPhoto)(config.avatar);

/** 담배는 위아래 두 칸 두께로 필터, 종이, 재, 불씨 순서로 그리고 불씨 위로 연기를 올린다. */
function smoke(card, cells, square) {
  const { theme, accent, mode } = card;
  const paper = mode === "dark" ? ["#FBF3EC", "#C9B5AF"] : ["#FFFFFF", "#A98F8B"];
  const last = cells.length - 1;
  let body = "";
  cells.forEach(([x, y], i) => {
    const [upper, lower] = i < 3 ? ["#F2A65A", "#C97A2B"] : i < last - 1 ? paper : [theme.dim, theme.dim];
    if (i < last) body += square(x, y, upper) + square(x, y + 1, lower);
  });
  const [ex, ey] = cells[last];
  card.css +=
    `.ember{animation:ember 1.6s ease-in-out infinite}@keyframes ember{50%{opacity:.45}}` +
    `.puff{animation:puff 5.2s linear infinite backwards}@keyframes puff{0%,100%{opacity:0}25%{opacity:.75}60%{opacity:.3}}`;
  const ember = square(ex, ey, accent) + square(ex, ey + 1, accent);
  card.add(`<g class="${card.at("fade", 1.6)}">${body}<g class="ember">${ember}</g></g>`);
  let puffs = "";
  for (let i = 0; i < ey - 4; i++) {
    const x = ex + Math.round(Math.sin(i * 0.42) * (1 + i * 0.09));
    const wide = i > 7 && i % 3 !== 0;
    puffs += `<g class="puff" opacity="${r1(Math.max(0.15, 0.7 - i * 0.025))}" style="animation-delay:${r1(i * 0.14)}s">${square(x, ey - 2 - i, theme.dim)}${wide ? square(x + 1, ey - 2 - i, theme.dim) : ""}</g>`;
  }
  card.add(`<g class="${card.at("fade", 2)}">${puffs}</g>`);
}

function header(mode) {
  const card = new Card(1280, 420, mode, `${config.name}: ${config.role}`);
  const { theme, accent } = card;
  const random = rng(7);

  const shades = Array.from({ length: 7 }, (_, i) => {
    const t = 0.6 + (i / 6) * 3.4;
    return mix(theme.sq[Math.floor(t)], theme.sq[Math.min(4, Math.floor(t) + 1)], t % 1);
  });
  const groups = new Map();
  const cell = 8.6;
  const square = (col, row, fill) => card.square(46 + col * cell, 38 + row * cell, cell - 1.4, fill);
  face.tones.forEach((v, i) => {
    const [col, row] = [i % FACE, Math.floor(i / FACE)];
    card.add(square(col, row, theme.sq[0]));
    if (v === null) return;
    const step = Math.min(6, Math.floor((mode === "dark" ? v : 1 - v) * 7));
    const tick = Math.round((col + (FACE - row)) * 0.28 + random() * 5);
    groups.set(tick, (groups.get(tick) ?? "") + square(col, row, shades[step]));
  });
  for (const [tick, squares] of groups) card.add(`<g class="${card.at("fade", tick / 10)}">${squares}</g>`);
  if (face.cigarette) smoke(card, face.cigarette, square);

  const letters = [...config.name.toUpperCase()];
  if (letters.length > 8) throw new Error("config.name은 8자까지 쓸 수 있습니다.");
  const cols = letters.length * 6 + 1;
  const rows = 9;
  const [left, width] = [446, 788];
  const size = Math.min(width / cols, 24);
  const top = 190 - (rows * size) / 2 - 22;
  const lit = new Set();
  letters.forEach((ch, n) => {
    const glyph = GLYPHS[ch];
    if (!glyph) throw new Error(`픽셀 글꼴에 '${ch}'가 없습니다.`);
    glyph.forEach((line, y) => [...line].forEach((on, x) => on === "1" && lit.add(`${1 + n * 6 + x},${1 + y}`)));
  });

  let clip = "";
  for (let x = 0; x < cols; x++) {
    for (let y = 0; y < rows; y++) {
      const [px, py, s] = [left + x * size, top + y * size, size - 2];
      card.add(card.square(px, py, s, theme.sq[0]));
      const noise = random();
      if (noise > 0.45) {
        const start = r1(random() * 0.8);
        const end = r1(1.8 + (x / cols) * 1.6);
        const key = `n${start * 10}_${Math.round(end * 10)}`;
        const pct = s2 => `${r1((s2 / LOOP) * 100)}%`;
        card.keyframes.set(
          key,
          `@keyframes ${key}{0%,${pct(start)}{opacity:0}${pct(start + 0.2)},${pct(end)}{opacity:1}${pct(end + 0.3)},100%{opacity:0}}.${key}{animation-name:${key}}`,
        );
        card.add(card.square(px, py, s, theme.sq[1 + Math.floor(random() * 4)], `a ${key}`, ' opacity="0"'));
      }
      if (lit.has(`${x},${y}`)) {
        card.add(card.square(px, py, s, accent, card.at("pop", 1.9 + (x / cols) * 1.6)));
        clip += card.square(px, py, s, "#fff");
      }
    }
  }
  card.defs =
    `<clipPath id="name">${clip}</clipPath>` +
    `<linearGradient id="sweep"><stop offset="0" stop-color="#fff" stop-opacity="0"/><stop offset=".5" stop-color="#fff" stop-opacity=".75"/><stop offset="1" stop-color="#fff" stop-opacity="0"/></linearGradient>`;
  card.css +=
    `.sweep{animation:sweep ${LOOP}s linear infinite}` +
    `@keyframes sweep{0%,29%{transform:none;opacity:1}42%,100%{transform:translateX(${width + 220}px);opacity:1}}`;
  card.add(`<g clip-path="url(#name)"><rect class="sweep" x="${left - 200}" y="${r1(top)}" width="180" height="${r1(rows * size)}" fill="url(#sweep)"/></g>`);

  const textY = top + rows * size + 52;
  card.add(
    card.text(left, textY, config.role, { size: 24, weight: 700, cls: card.at("slide", 3.4) }),
    `<g class="${card.at("slide", 3.7)}">${card.square(left, textY + 27, 11, accent)}${card.text(left + 21, textY + 38, config.location, { size: 17, fill: theme.dim })}</g>`,
  );
  return card;
}

// ---------------------------------------------------------------- 2. 소개

function about(mode) {
  const rowH = 46;
  const items = config.about;
  const card = new Card(1280, 104 + items.length * rowH, mode, `소개: ${items.map(i => i.message).join(", ")}`);
  const { theme, accent } = card;
  card.heading("about", "git log --graph");
  const y = i => 100 + i * rowH;
  items.slice(1).forEach((_, i) => {
    card.add(`<rect x="55" y="${y(i) + 8}" width="3" height="${rowH - 14}" fill="${accent}" class="${card.at("grow", 0.55 + i * 0.4)}"/>`);
  });
  items.forEach(({ message, date }, i) => {
    const hash = createHash("sha1").update(message).digest("hex").slice(0, 7);
    const head = i === 0 ? "(HEAD -> main) " : "";
    const t = 0.3 + i * 0.4;
    card.add(
      `<rect x="49" y="${y(i) - 7.5}" width="15" height="15" rx="3" fill="${i ? accent : theme.card}" stroke="${accent}" stroke-width="2.5" class="${card.at("pop", t)}"/>`,
      `<g class="${card.at("slide", t + 0.1)}">` +
        card.text(90, y(i) + 6, hash, { size: 17, fill: theme.dim }) +
        (head && card.text(172, y(i) + 6, head, { size: 17, weight: 700, fill: accent })) +
        card.text(172 + textWidth(head, 17), y(i) + 6, message, { size: 17, weight: 700 }) +
        card.text(1238, y(i) + 6, date, { size: 15, fill: theme.dim, anchor: "end" }) +
        `</g>`,
    );
  });
  return card;
}
MOVES.grow = { from: "transform:scaleY(0)", to: "transform:none", time: 0.4 };

// ---------------------------------------------------------------- 3. 기술 스택

function stack(mode) {
  const size = 132;
  const gap = 14;
  const perRow = 8;
  const left = (1280 - perRow * size - (perRow - 1) * gap) / 2;
  const rows = Math.ceil(config.stack.length / perRow);
  const card = new Card(1280, 76 + rows * (size + gap) + 18, mode, `기술 스택: ${config.stack.map(s => s.name).join(", ")}`);
  card.heading("stack", `ls ~/stack | wc -l  ${config.stack.length}`);
  config.stack.forEach((tool, i) => {
    const x = left + (i % perRow) * (size + gap);
    const y = 76 + Math.floor(i / perRow) * (size + gap);
    card.add(
      `<g class="${card.at("flip", 0.3 + i * 0.14)}">` +
        `<rect x="${x}" y="${y}" width="${size}" height="${size}" rx="14" fill="${mix(card.theme.card, card.theme.sq[0], 0.6)}" stroke="${card.theme.border}" stroke-width="1.5"/>` +
        icon(card, tool.icon, x + (size - 46) / 2, y + 26, 46) +
        card.text(x + size / 2, y + 107, tool.name, { size: 15, weight: 700, anchor: "middle" }) +
        `</g>`,
    );
  });
  return card;
}

// ---------------------------------------------------------------- 4. 통계

function stats(mode) {
  const items = [["commits", data.commits], ["PRs", data.prs], ["issues", data.issues], ["stars", data.stars], ["repos", data.repos]];
  const card = new Card(630, 400, mode, `GitHub 통계: ${items.map(([k, v]) => `${k} ${num(v)}`).join(", ")}`);
  const { theme, accent } = card;
  card.heading("stats", "gh api user", { x: 30 }).sampleLabel();
  const most = Math.log10(Math.max(...items.map(([, v]) => v), 9) + 1);
  const [block, gap, maxBlocks, floor] = [20, 3, 11, 346];
  items.forEach(([name, value], i) => {
    const cx = 80 + i * 117;
    const blocks = value ? Math.max(1, Math.round((Math.log10(value + 1) / most) * maxBlocks)) : 0;
    const width = 72;
    const t = n => 0.3 + i * 0.25 + n * 0.1;
    card.add(`<rect x="${cx - width / 2}" y="${floor}" width="${width}" height="3" rx="1.5" fill="${theme.border}"/>`);
    for (let n = 0; n < blocks; n++) {
      for (let k = 0; k < 3; k++) {
        const shade = theme.sq[Math.min(4, 1 + Math.floor((n / maxBlocks) * 4))];
        card.add(card.square(cx - width / 2 + 1.5 + k * 24, floor - (n + 1) * (block + gap), block + 1, shade, card.at("drop", t(n))));
      }
    }
    card.add(
      card.text(cx, floor - blocks * (block + gap) - 10, num(value), { size: 20, weight: 700, anchor: "middle", fill: value ? theme.text : theme.dim, cls: card.at("fade", t(blocks) + 0.2) }),
      card.text(cx, floor + 27, name, { size: 15, fill: theme.dim, anchor: "middle" }),
    );
  });
  return card;
}

// ---------------------------------------------------------------- 5. 언어

/** 합이 정확히 100칸이 되도록 나머지가 큰 순서로 한 칸씩 더한다. */
function languageShares() {
  // extra는 공개 API로 셀 수 없는 비공개 저장소에서 직접 잰 본인 코드의 바이트 수다.
  const { exclude, extra } = config.languages;
  const sizes = new Map(data.languages.filter(l => !exclude.includes(l.name)).map(l => [l.name, l.size]));
  if (real) for (const { name, size } of extra) sizes.set(name, (sizes.get(name) ?? 0) + size);
  const all = [...sizes].map(([name, size]) => ({ name, size })).sort((a, b) => b.size - a.size);
  const total = all.reduce((s, l) => s + l.size, 0);
  if (!total) return [];
  const top = all.slice(0, 6);
  const rest = all.slice(6).reduce((s, l) => s + l.size, 0);
  if (rest) top.push({ name: "Other", size: rest });
  const shares = top.map(l => ({ ...l, exact: (l.size / total) * 100, cells: Math.floor((l.size / total) * 100) }));
  const left = 100 - shares.reduce((s, l) => s + l.cells, 0);
  [...shares].sort((a, b) => (b.exact % 1) - (a.exact % 1)).slice(0, left).forEach(l => l.cells++);
  return shares.filter(l => l.cells);
}

function languages(mode) {
  const shares = languageShares();
  const card = new Card(630, 400, mode, `언어 비율: ${shares.map(l => `${l.name} ${l.cells}%`).join(", ")}`);
  const { theme } = card;
  card.heading("languages", config.languages.note, { x: 30 }).sampleLabel();
  const palette = [theme.sq[3], theme.sq[4], theme.sq[2], theme.sq[1], theme.text, theme.dim, theme.border];
  const fills = shares.flatMap((l, i) => Array(l.cells).fill(palette[i]));
  const size = 29;
  for (let i = 0; i < 100; i++) {
    const [x, y] = [30 + (i % 10) * size, 78 + Math.floor(i / 10) * size];
    card.add(card.square(x, y, size - 4, theme.sq[0]));
    if (fills[i]) card.add(card.square(x, y, size - 4, fills[i], card.at("pop", 0.3 + i * 0.03)));
  }
  let done = 0;
  shares.forEach((l, i) => {
    done += l.cells;
    const y = 100 + i * 39;
    card.add(
      `<g class="${card.at("slide", 0.3 + done * 0.03)}">${card.square(346, y - 13, 15, palette[i])}${card.text(372, y, l.name, { size: 16, weight: 700 })}${card.text(600, y, `${l.cells}%`, { size: 16, fill: theme.dim, anchor: "end" })}</g>`,
    );
  });
  return card;
}

// ---------------------------------------------------------------- 6. 연속 기록

function streaks() {
  const days = data.weeks.flat();
  let longest = { start: 0, length: 0 };
  for (let i = 0, run = 0; i < days.length; i++) {
    run = days[i].count ? run + 1 : 0;
    if (run > longest.length) longest = { start: i - run + 1, length: run };
  }
  // 오늘 아직 기여가 없어도 어제까지 이어졌으면 진행 중인 기록으로 본다.
  let end = days.length - 1;
  if (!days[end]?.count) end--;
  let start = end;
  while (start >= 0 && days[start].count) start--;
  return { days, longest, current: { start: start + 1, length: end - start } };
}

function streak(mode) {
  const { days, longest, current } = streaks();
  const card = new Card(1280, 290, mode, `최근 1년 기여 ${num(data.total)}회, 현재 연속 ${current.length}일, 최장 연속 ${longest.length}일`);
  const { theme, accent } = card;
  card.heading("streak", "git log --since=1.year").sampleLabel();
  const size = 17.4;
  const [left, top] = [42, 104];
  const order = new Map(days.map((d, i) => [d.date, i]));
  const litStep = Math.min(0.12, 3 / Math.max(longest.length, 1));
  let month = "";
  data.weeks.forEach((week, w) => {
    const m = week[0].date.slice(5, 7);
    if (m !== month && w < data.weeks.length - 2 && (w > 0 || data.weeks[2][0].date.slice(5, 7) === m)) {
      card.add(card.text(left + w * size, top - 12, `${Number(m)}월`, { size: 13, fill: theme.dim }));
    }
    month = m;
    let column = "";
    for (const day of week) {
      const y = top + new Date(`${day.date}T00:00:00Z`).getUTCDay() * size;
      column += card.square(left + w * size, y, size - 3, theme.sq[day.level]);
    }
    card.add(`<g class="${card.at("fade", 0.2 + w * 0.03)}">${column}</g>`);
    for (const day of week) {
      const i = order.get(day.date) - longest.start;
      if (i < 0 || i >= longest.length) continue;
      const y = top + new Date(`${day.date}T00:00:00Z`).getUTCDay() * size;
      card.add(card.square(left + w * size, y, size - 3, accent, card.at("pop", 2.3 + i * litStep), ` stroke="${theme.text}" stroke-width="1.5"`));
    }
  });
  const dot = d => d.replaceAll("-", ".");
  const range = ({ start, length }) => (length ? `${dot(days[start].date)} - ${dot(days[start + length - 1].date).slice(5)}` : "기록 없음");
  [
    [num(data.total), "최근 1년 기여", `${dot(days[0].date)} - ${dot(days.at(-1).date)}`],
    [`${current.length}일`, "현재 연속", range(current)],
    [`${longest.length}일`, "최장 연속", range(longest)],
  ].forEach(([value, label, dates], i) => {
    const y = 100 + i * 64;
    card.add(
      `<g class="${card.at("slide", 1.6 + i * 0.35)}">` +
        card.text(1004, y, value, { size: 25, weight: 700, fill: i === 2 ? accent : theme.text }) +
        card.text(1004 + textWidth(value, 25) + 12, y, label, { size: 15, weight: 700 }) +
        card.text(1004, y + 22, dates, { size: 13, fill: theme.dim }) +
        `</g>`,
    );
  });
  return card;
}

// ---------------------------------------------------------------- 7. 프로젝트

const LANGUAGE_SHADE = { Ruby: 3, Java: 2, TypeScript: 4, JavaScript: 1 };

function projectsHeading(mode) {
  return new Card(1280, 74, mode, "프로젝트").heading("projects", `ls ~/projects | wc -l  ${config.projects.length}`);
}

function project(mode, item, index) {
  const card = new Card(630, 214, mode, `${item.name}: ${item.description}`);
  const { theme, accent } = card;
  const corner = [[0, 0], [1, 0], [2, 0], [1, 1], [2, 1], [2, 2]];
  corner.forEach(([x, y], i) => card.add(card.square(546 + x * 19, 28 + y * 19, 16, theme.sq[[1, 2, 3, 1, 4, 2][(i + index) % 6]], card.at("pop", 0.2 + i * 0.12))));
  card.add(
    card.square(30, 35, 13, accent, card.at("pop", 0.2)),
    card.text(53, 48, item.name, { size: 21, weight: 700, cls: card.at("slide", 0.4) }),
  );
  const lines = wrap(item.description, 17, 500);
  if (lines.length > 3) throw new Error(`${item.name} 설명이 세 줄을 넘습니다.`);
  lines.forEach((line, i) => card.add(card.text(30, 88 + i * 26, line, { size: 17, fill: theme.dim, cls: card.at("slide", 0.6 + i * 0.2) })));
  let x = 30;
  const lang = `<circle cx="${x + 6}" cy="178" r="6" fill="${theme.sq[LANGUAGE_SHADE[item.language] ?? 3]}"/>${card.text(x + 20, 183, item.language, { size: 15, weight: 700 })}`;
  card.add(`<g class="${card.at("fade", 1.1)}">${lang}</g>`);
  x += 20 + textWidth(item.language, 15) + 20;
  item.tags.forEach((tag, i) => {
    const w = textWidth(tag, 14) + 22;
    card.add(
      `<g class="${card.at("pop", 1.2 + i * 0.15)}"><rect x="${r1(x)}" y="164" width="${r1(w)}" height="28" rx="6" fill="${theme.sq[0]}"/>${card.text(x + 11, 183, tag, { size: 14 })}</g>`,
    );
    x += w + 9;
  });
  return card;
}

// ---------------------------------------------------------------- 오픈소스

function openSourceHeading(mode) {
  return new Card(1280, 74, mode, "오픈소스 기여").heading("open source", `git log --author=${config.username} | wc -l  ${config.openSource.length}`);
}

/** 제보부터 릴리스까지의 단계를 네모 줄로 그린다. 끝난 단계는 켜지고, 지금 단계는 깜빡인다. */
function track(card, item, x, y, width, start) {
  const { theme, accent } = card;
  const step = 17;
  const gap = 10;
  const perStep = Math.floor(((width + gap) / item.steps.length - gap) / step);
  const stride = (width + gap) / item.steps.length;
  item.steps.forEach((label, s) => {
    const done = s < item.done;
    const now = s === item.done;
    for (let k = 0; k < perStep; k++) {
      const n = s * perStep + k;
      const px = x + s * stride + k * step;
      card.add(card.square(px, y, step - 3, theme.sq[0]));
      if (done) {
        const shade = s === item.steps.length - 1 ? accent : theme.sq[Math.min(4, 2 + Math.floor((s / item.steps.length) * 3))];
        card.add(
          card.square(px, y, step - 3, shade, card.at("pop", start + n * 0.06)),
          card.square(px, y, step - 3, "#fff", "glow", ` opacity="0" style="animation-delay:${r1(start + 2.4 + n * 0.05)}s"`),
        );
      }
      if (now) card.add(`<g class="${card.at("fade", start + n * 0.06)}">${card.square(px, y, step - 3, theme.sq[2], "wait", ` style="animation-delay:${r1(k * 0.12)}s"`)}</g>`);
    }
    card.add(
      card.text(x + s * stride, y + 37, label, {
        size: 15,
        weight: done || now ? 700 : 400,
        fill: done ? theme.text : now ? accent : theme.dim,
        cls: card.at("fade", start + (s + 0.6) * perStep * 0.06),
      }),
    );
  });
  card.css +=
    `.glow{animation:glow 4.2s linear infinite}@keyframes glow{0%,9%,100%{opacity:0}3%{opacity:.75}}` +
    `.wait{animation:wait 1.8s ease-in-out infinite}@keyframes wait{50%{opacity:.25}}`;
}

function contributionTitle(card, item, size, tile) {
  const { theme } = card;
  const pad = tile * 0.2;
  card.add(
    `<g class="${card.at("flip", 0.2)}"><rect x="30" y="30" width="${tile}" height="${tile}" rx="14" fill="${theme.sq[0]}" stroke="${theme.border}" stroke-width="1.5"/>${icon(card, item.icon, 30 + pad, 30 + pad, tile - pad * 2)}</g>`,
    `<g class="${card.at("slide", 0.4)}">${card.text(50 + tile, 30 + tile * 0.44, item.name, { size, weight: 700 })}${card.text(50 + tile, 30 + tile * 0.84, `${item.org} ${item.ref}`, { size: 16, fill: theme.dim })}</g>`,
  );
}

const contributionLabel = item => `${item.org}/${item.name} ${item.ref}: ${item.description} (${item.steps[Math.min(item.done, item.steps.length - 1)]})`;

function featured(mode, item) {
  const card = new Card(1280, 300, mode, contributionLabel(item));
  const { theme, accent } = card;
  contributionTitle(card, item, 25, 76);
  wrap(item.description, 18, 530).forEach((line, i) =>
    card.add(card.text(30, 148 + i * 29, line, { size: 18, fill: theme.dim, cls: card.at("slide", 0.6 + i * 0.2) })),
  );
  track(card, item, 30, 222, 548, 0.9);

  const [x, y, w, h] = [624, 30, 626, 240];
  card.add(
    `<g class="${card.at("fade", 0.3)}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="${mix(theme.card, theme.sq[0], 0.55)}" stroke="${theme.border}" stroke-width="1.5"/>` +
      [theme.sq[4], theme.sq[3], theme.sq[2]].map((c, i) => card.square(x + 20 + i * 18, y + 17, 11, c)).join("") +
      card.text(x + 84, y + 28, item.diff.file, { size: 15, fill: theme.dim }) +
      `</g>`,
  );
  item.diff.lines.forEach((line, i) => {
    if (!line) return;
    const top = y + 46 + i * 26;
    const added = line.startsWith("+");
    const removed = line.startsWith("-");
    const fill = added ? theme.text : removed ? mix(theme.dim, theme.card, 0.25) : theme.dim;
    const bar = added ? `<rect x="${x + 1}" y="${top}" width="${w - 2}" height="25" fill="${accent}" opacity=".2"/><rect x="${x + 1}" y="${top}" width="4" height="25" fill="${accent}"/>` : "";
    card.add(`<g class="${card.at("slide", 0.8 + i * 0.28)}">${bar}${card.text(x + 20, top + 18, line, { size: 16, weight: added ? 700 : 400, fill })}</g>`);
    if (removed) card.add(`<rect x="${x + 39}" y="${top + 12}" width="${r1(textWidth(line.slice(2), 16))}" height="1.5" fill="${theme.sq[3]}" class="${card.at("fade", 1.9 + i * 0.28)}"/>`);
  });
  return card;
}

function contribution(mode, item) {
  if (item.diff) return featured(mode, item);
  const card = new Card(630, 250, mode, contributionLabel(item));
  contributionTitle(card, item, 21, 64);
  const lines = wrap(item.description, 17, 570);
  if (lines.length > 2) throw new Error(`${item.name} 설명이 두 줄을 넘습니다.`);
  lines.forEach((line, i) => card.add(card.text(30, 130 + i * 26, line, { size: 17, fill: card.theme.dim, cls: card.at("slide", 0.6 + i * 0.2) })));
  track(card, item, 30, 182, 570, 0.9);
  return card;
}

// ---------------------------------------------------------------- 8. 링크, 9. 푸터

function link(mode, item) {
  const card = new Card(300, 84, mode, item.name);
  const width = 30 + 14 + textWidth(item.name, 19);
  const x = (300 - width) / 2;
  card.add(
    `<g class="${card.at("pop", 0.2)}">${icon(card, item.icon, x, 27, 30)}</g>`,
    card.text(x + 44, 49, item.name, { size: 19, weight: 700, cls: card.at("slide", 0.5) }),
  );
  return card;
}

function footer(mode) {
  const card = new Card(1280, 150, mode, "git push origin main: Everything up-to-date");
  const { theme, accent } = card;
  card.add(
    `<g class="${card.at("fade", 0.2)}">${card.text(40, 48, "$", { size: 18, weight: 700, fill: accent })}${card.text(62, 48, "git push origin main", { size: 18, weight: 700 })}</g>`,
  );
  const count = 60;
  const size = 20;
  for (let i = 0; i < count; i++) {
    const shade = theme.sq[1 + Math.min(3, Math.floor((i / count) * 4))];
    card.add(card.square(40 + i * size, 68, size - 4, theme.sq[0]), card.square(40 + i * size, 68, size - 4, shade, card.at("pop", 0.6 + i * 0.045)));
  }
  card.add(card.text(40, 120, "Everything up-to-date", { size: 17, fill: theme.dim, cls: card.at("slide", 3.5) }));
  return card;
}

// ---------------------------------------------------------------- 샘플 데이터

function sampleData() {
  const random = rng(42);
  const day = 86400000;
  const end = Date.UTC(2026, 0, 3);
  const weeks = Array.from({ length: 53 }, (_, w) =>
    Array.from({ length: 7 }, (_, d) => {
      const level = random() < 0.25 ? 0 : 1 + Math.floor(random() * 4);
      return { date: new Date(end - ((52 - w) * 7 + (6 - d)) * day).toISOString().slice(0, 10), count: level * 3, level };
    }),
  );
  return {
    commits: 500, prs: 80, issues: 20, stars: 10, repos: 15, followers: 10,
    languages: [["TypeScript", 45], ["Java", 30], ["Ruby", 15], ["CSS", 10]].map(([name, size]) => ({ name, size })),
    total: weeks.flat().reduce((s, d) => s + d.count, 0),
    weeks,
  };
}

// ---------------------------------------------------------------- 출력

await mkdir(new URL("cards/", here), { recursive: true });
const CARDS = [
  ["header", header], ["about", about], ["stack", stack], ["stats", stats], ["languages", languages], ["streak", streak],
  ["projects", projectsHeading],
  ...config.projects.map((p, i) => [`project-${i + 1}`, mode => project(mode, p, i)]),
  ["opensource", openSourceHeading],
  ...config.openSource.map((o, i) => [`opensource-${i + 1}`, mode => contribution(mode, o)]),
  ...config.links.map((l, i) => [`link-${i + 1}`, mode => link(mode, l)]),
  ["footer", footer],
];
const alt = {};
for (const [name, draw] of CARDS) {
  for (const mode of MODES) {
    const card = draw(mode);
    alt[name] = card.label;
    await card.save(name);
  }
}

const picture = (name, width) => {
  const img = `<img src="profile/cards/${name}-${MODES.at(-1)}.svg" width="${width}" alt="${esc(alt[name])}">`;
  if (MODES.length === 1) return img;
  return `<picture>${MODES.map(m => `<source media="(prefers-color-scheme: ${m})" srcset="profile/cards/${name}-${m}.svg">`).join("")}${img}</picture>`;
};
const linked = (name, width, url) => `<a href="${esc(url)}">${picture(name, width)}</a>`;
const block = (...items) => `<p align="center">\n${items.map(i => `  ${i}`).join("\n")}\n</p>\n`;
const projectCards = config.projects.map((p, i) => linked(`project-${i + 1}`, "49%", p.url));
const contributionCards = config.openSource.map((o, i) => ({ wide: Boolean(o.diff), html: linked(`opensource-${i + 1}`, o.diff ? "100%" : "49%", o.url) }));
const pairs = cards => Array.from({ length: Math.ceil(cards.length / 2) }, (_, i) => block(...cards.slice(i * 2, i * 2 + 2)));

const readme = [
  "<!-- profile/render.mjs가 만드는 파일입니다. 내용은 profile/config.json에서 고치세요. -->\n",
  block(picture("header", "100%")),
  block(picture("about", "100%")),
  block(picture("stack", "100%")),
  block(picture("stats", "49%"), picture("languages", "49%")),
  block(picture("streak", "100%")),
  block(picture("projects", "100%")),
  ...pairs(projectCards),
  block(picture("opensource", "100%")),
  ...contributionCards.filter(c => c.wide).map(c => block(c.html)),
  ...pairs(contributionCards.filter(c => !c.wide).map(c => c.html)),
  block(...config.links.map((l, i) => linked(`link-${i + 1}`, "23%", l.url))),
  block(picture("footer", "100%")),
].join("\n");
await writeFile(new URL("../README.md", here), readme);
console.log(`카드 ${CARDS.length * MODES.length}장과 README.md를 만들었습니다${real ? "" : " (샘플 데이터)"}.`);
