// Gerador de QR code (ISO/IEC 18004): texto em bytes, correção de erro nível
// M, versões 1 a 10 (até 213 bytes). Sem dependências, para funcionar sem internet.
const ECC_LEN = [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26]; // bytes de correção por bloco
const BLOCKS = [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5];

function rawCodewords(v) {
  let bits = (16 * v + 128) * v + 64;
  if (v >= 2) {
    const n = Math.floor(v / 7) + 2;
    bits -= (25 * n - 10) * n - 55;
    if (v >= 7) bits -= 36;
  }
  return Math.floor(bits / 8);
}

function gfMul(a, b) {
  let z = 0;
  for (let i = 7; i >= 0; i--) {
    z = (z << 1) ^ ((z >>> 7) * 0x11d);
    z ^= ((b >>> i) & 1) * a;
  }
  return z;
}

function eccDivisor(degree) {
  const d = new Array(degree).fill(0);
  d[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) d[j] = gfMul(d[j], root) ^ (d[j + 1] || 0);
    root = gfMul(root, 2);
  }
  return d;
}

function eccOf(data, divisor) {
  const r = divisor.map(() => 0);
  for (const b of data) {
    const f = b ^ r.shift();
    r.push(0);
    divisor.forEach((c, i) => { r[i] ^= gfMul(c, f); });
  }
  return r;
}

function encode(text) {
  const bytes = [...new TextEncoder().encode(text)];
  let v = 1, capacity;
  for (; ; v++) {
    if (v > 10) throw new Error("Texto longo demais para o QR code.");
    capacity = rawCodewords(v) - ECC_LEN[v] * BLOCKS[v];
    if (4 + (v < 10 ? 8 : 16) + bytes.length * 8 <= capacity * 8) break;
  }
  const bits = [];
  const put = (value, n) => { for (let i = n - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  put(4, 4);
  put(bytes.length, v < 10 ? 8 : 16);
  bytes.forEach((b) => put(b, 8));
  put(0, Math.min(4, capacity * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  const data = [];
  for (let i = 0; i < bits.length; i += 8) data.push(parseInt(bits.slice(i, i + 8).join(""), 2));
  for (let pad = 0xec; data.length < capacity; pad ^= 0xec ^ 0x11) data.push(pad);

  // Divide em blocos, calcula a correção de cada um e intercala.
  const raw = rawCodewords(v), n = BLOCKS[v], ecc = ECC_LEN[v];
  const shortCount = n - (raw % n), shortLen = Math.floor(raw / n) - ecc;
  const divisor = eccDivisor(ecc);
  const blocks = [];
  for (let i = 0, k = 0; i < n; i++) {
    const len = shortLen + (i < shortCount ? 0 : 1);
    const part = data.slice(k, k + len);
    k += len;
    blocks.push({ part, check: eccOf(part, divisor) });
  }
  const out = [];
  for (let i = 0; i <= shortLen; i++) for (const b of blocks) if (i < b.part.length) out.push(b.part[i]);
  for (let i = 0; i < ecc; i++) for (const b of blocks) out.push(b.check[i]);
  return { v, codewords: out };
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0
];

function drawFormat(m, size, mask) {
  let rem = mask;
  for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  const bits = ((mask << 10) | rem) ^ 0x5412;
  const bit = (i) => (bits >>> i) & 1;
  for (let i = 0; i <= 5; i++) m[i][8] = bit(i);
  m[7][8] = bit(6); m[8][8] = bit(7); m[8][7] = bit(8);
  for (let i = 9; i < 15; i++) m[8][14 - i] = bit(i);
  for (let i = 0; i < 8; i++) m[8][size - 1 - i] = bit(i);
  for (let i = 8; i < 15; i++) m[size - 15 + i][8] = bit(i);
  m[size - 8][8] = 1;
}

// Quanto maior, mais difícil de ler: sequências, quadrados e desequilíbrio.
function penalty(m, size) {
  let score = 0, dark = 0;
  for (let y = 0; y < size; y++) {
    let runH = 1, runV = 1;
    for (let x = 0; x < size; x++) {
      dark += m[y][x];
      if (x > 0) {
        runH = m[y][x] === m[y][x - 1] ? runH + 1 : 1;
        runV = m[x][y] === m[x - 1][y] ? runV + 1 : 1;
        for (const run of [runH, runV]) if (run === 5) score += 3; else if (run > 5) score++;
        if (y > 0 && m[y][x] === m[y][x - 1] && m[y][x] === m[y - 1][x] && m[y][x] === m[y - 1][x - 1]) score += 3;
      }
    }
  }
  return score + Math.floor(Math.abs((dark * 20) / (size * size) - 10)) * 10;
}

// Matriz do QR code: linhas de 0 (claro) e 1 (escuro).
export function qrMatrix(text) {
  const { v, codewords } = encode(text);
  const size = v * 4 + 17;
  const m = Array.from({ length: size }, () => new Array(size).fill(0));
  const fixed = Array.from({ length: size }, () => new Array(size).fill(false));
  const set = (x, y, value) => { m[y][x] = value ? 1 : 0; fixed[y][x] = true; };

  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0); }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy, d = Math.max(Math.abs(dx), Math.abs(dy));
      if (x >= 0 && y >= 0 && x < size && y < size) set(x, y, d !== 2 && d !== 4);
    }
  }
  if (v >= 2) {
    const n = Math.floor(v / 7) + 2;
    const step = Math.ceil((v * 4 + 4) / (n * 2 - 2)) * 2;
    const at = [6];
    for (let i = n - 2; i >= 0; i--) at.push(size - 7 - i * step);
    at.forEach((cx, i) => at.forEach((cy, j) => {
      if ((i === 0 && j === 0) || (i === 0 && j === n - 1) || (i === n - 1 && j === 0)) return;
      for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
    }));
  }
  // Reserva o espaço do formato (preenchido depois, com a máscara escolhida).
  for (let i = 0; i < 9; i++) { fixed[8][i] = true; fixed[i][8] = true; }
  for (let i = 0; i < 8; i++) { fixed[8][size - 1 - i] = true; fixed[size - 1 - i][8] = true; }
  if (v >= 7) {
    let rem = v;
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    const bits = (v << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3), b = Math.floor(i / 3);
      set(a, b, (bits >>> i) & 1);
      set(b, a, (bits >>> i) & 1);
    }
  }

  let k = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let vert = 0; vert < size; vert++) for (let j = 0; j < 2; j++) {
      const x = right - j;
      const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert;
      if (!fixed[y][x] && k < codewords.length * 8) {
        m[y][x] = (codewords[k >>> 3] >>> (7 - (k & 7))) & 1;
        k++;
      }
    }
  }

  let best = null;
  MASKS.forEach((mask, i) => {
    const t = m.map((row, y) => row.map((value, x) => (fixed[y][x] ? value : value ^ (mask(x, y) ? 1 : 0))));
    drawFormat(t, size, i);
    const score = penalty(t, size);
    if (!best || score < best.score) best = { score, t };
  });
  return best.t;
}

// QR code em SVG, com a margem branca de 4 módulos que os leitores exigem.
export function qrSvg(text) {
  const m = qrMatrix(text);
  const size = m.length + 8;
  const path = m.flatMap((row, y) => row.map((v, x) => (v ? `M${x + 4} ${y + 4}h1v1h-1z` : ""))).join("");
  return `<svg class="qr-code" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges" role="img" aria-label="QR code"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`;
}
