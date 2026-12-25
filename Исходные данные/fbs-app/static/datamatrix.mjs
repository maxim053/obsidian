// Кодировщик GS1 DataMatrix (ECC200, ISO/IEC 16022) для восстановления этикеток ЧЗ без внешних зависимостей.

const SYMBOLS = [
  { size: 10, dataCw: 3, ecCw: 5, regions: 1, blocks: 1 },
  { size: 12, dataCw: 5, ecCw: 7, regions: 1, blocks: 1 },
  { size: 14, dataCw: 8, ecCw: 10, regions: 1, blocks: 1 },
  { size: 16, dataCw: 12, ecCw: 12, regions: 1, blocks: 1 },
  { size: 18, dataCw: 18, ecCw: 14, regions: 1, blocks: 1 },
  { size: 20, dataCw: 22, ecCw: 18, regions: 1, blocks: 1 },
  { size: 22, dataCw: 30, ecCw: 20, regions: 1, blocks: 1 },
  { size: 24, dataCw: 36, ecCw: 24, regions: 1, blocks: 1 },
  { size: 26, dataCw: 44, ecCw: 28, regions: 1, blocks: 1 },
  { size: 32, dataCw: 62, ecCw: 36, regions: 2, blocks: 1 },
  { size: 36, dataCw: 86, ecCw: 42, regions: 2, blocks: 1 },
  { size: 40, dataCw: 114, ecCw: 48, regions: 2, blocks: 1 },
  { size: 44, dataCw: 144, ecCw: 56, regions: 2, blocks: 1 },
  { size: 48, dataCw: 174, ecCw: 68, regions: 2, blocks: 1 },
  { size: 52, dataCw: 204, ecCw: 84, regions: 2, blocks: 2 },
  { size: 64, dataCw: 280, ecCw: 112, regions: 4, blocks: 2 },
];

// Таблицы GF(256) для DataMatrix ECC200: примитивный полином 0x12d (301).
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x12d;
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255];
}

const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]);

function rsGenPoly(ecLen) {
  let poly = [1];
  for (let i = 1; i <= ecLen; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const root = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  return poly;
}

function encodeAscii(text, gs1) {
  const clean = String(text ?? '').replace(/^\]d2/i, '');
  const cw = [];
  if (gs1) cw.push(232); // FNC1 для GS1 DataMatrix
  for (let i = 0; i < clean.length; i++) {
    const c1 = clean.charCodeAt(i);
    const c2 = i + 1 < clean.length ? clean.charCodeAt(i + 1) : -1;
    if (c1 >= 48 && c1 <= 57 && c2 >= 48 && c2 <= 57) {
      cw.push(130 + (c1 - 48) * 10 + (c2 - 48));
      i++;
      continue;
    }
    if (c1 < 128) {
      cw.push(c1 + 1);
    } else if (c1 < 256) {
      cw.push(235, c1 - 127);
    } else {
      throw new Error('Код маркировки содержит неподдерживаемые символы');
    }
  }
  return cw;
}

function padCodewords(cw, targetLen) {
  if (cw.length < targetLen) cw.push(129);
  while (cw.length < targetLen) {
    const pos = cw.length + 1;
    const rnd = ((149 * pos) % 253) + 1;
    const val = 129 + rnd;
    cw.push(val <= 254 ? val : val - 254);
  }
  return cw;
}

function computeEcc(data, sym) {
  const blockCount = sym.blocks;
  const blockDataLen = sym.dataCw / blockCount;
  const blockEcLen = sym.ecCw / blockCount;
  const gen = rsGenPoly(blockEcLen);
  const out = new Uint8Array(sym.dataCw + sym.ecCw);
  for (let b = 0; b < blockCount; b++) {
    const rem = new Uint8Array(blockEcLen);
    for (let i = b; i < sym.dataCw; i += blockCount) {
      out[i] = data[i];
      const factor = data[i] ^ rem[0];
      for (let j = 0; j < blockEcLen - 1; j++) {
        rem[j] = rem[j + 1] ^ gfMul(factor, gen[j + 1]);
      }
      rem[blockEcLen - 1] = gfMul(factor, gen[blockEcLen]);
    }
    for (let j = 0; j < blockEcLen; j++) {
      out[sym.dataCw + b + j * blockCount] = rem[j];
    }
  }
  return out;
}

function placeCodewords(codewords, nrow, ncol) {
  const grid = new Int8Array(nrow * ncol).fill(-1);
  const setBit = (r, c, val) => {
    let rr = r;
    let cc = c;
    if (rr < 0) { rr += nrow; cc += 4 - ((nrow + 4) % 8); }
    if (cc < 0) { cc += ncol; rr += 4 - ((ncol + 4) % 8); }
    grid[rr * ncol + cc] = val;
  };
  const utah = (r, c, byteVal) => {
    setBit(r - 2, c - 2, (byteVal >> 7) & 1);
    setBit(r - 2, c - 1, (byteVal >> 6) & 1);
    setBit(r - 1, c - 2, (byteVal >> 5) & 1);
    setBit(r - 1, c - 1, (byteVal >> 4) & 1);
    setBit(r - 1, c, (byteVal >> 3) & 1);
    setBit(r, c - 2, (byteVal >> 2) & 1);
    setBit(r, c - 1, (byteVal >> 1) & 1);
    setBit(r, c, byteVal & 1);
  };
  const corner1 = (byteVal) => {
    setBit(nrow - 1, 0, (byteVal >> 7) & 1);
    setBit(nrow - 1, 1, (byteVal >> 6) & 1);
    setBit(nrow - 1, 2, (byteVal >> 5) & 1);
    setBit(0, ncol - 2, (byteVal >> 4) & 1);
    setBit(0, ncol - 1, (byteVal >> 3) & 1);
    setBit(1, ncol - 1, (byteVal >> 2) & 1);
    setBit(2, ncol - 1, (byteVal >> 1) & 1);
    setBit(3, ncol - 1, byteVal & 1);
  };
  const corner2 = (byteVal) => {
    setBit(nrow - 3, 0, (byteVal >> 7) & 1);
    setBit(nrow - 2, 0, (byteVal >> 6) & 1);
    setBit(nrow - 1, 0, (byteVal >> 5) & 1);
    setBit(0, ncol - 4, (byteVal >> 4) & 1);
    setBit(0, ncol - 3, (byteVal >> 3) & 1);
    setBit(0, ncol - 2, (byteVal >> 2) & 1);
    setBit(0, ncol - 1, (byteVal >> 1) & 1);
    setBit(1, ncol - 1, byteVal & 1);
  };
  const corner3 = (byteVal) => {
    setBit(nrow - 3, 0, (byteVal >> 7) & 1);
    setBit(nrow - 2, 0, (byteVal >> 6) & 1);
    setBit(nrow - 1, 0, (byteVal >> 5) & 1);
    setBit(0, ncol - 2, (byteVal >> 4) & 1);
    setBit(0, ncol - 1, (byteVal >> 3) & 1);
    setBit(1, ncol - 1, (byteVal >> 2) & 1);
    setBit(2, ncol - 1, (byteVal >> 1) & 1);
    setBit(3, ncol - 1, byteVal & 1);
  };
  const corner4 = (byteVal) => {
    setBit(nrow - 1, 0, (byteVal >> 7) & 1);
    setBit(nrow - 1, ncol - 1, (byteVal >> 6) & 1);
    setBit(0, ncol - 3, (byteVal >> 5) & 1);
    setBit(0, ncol - 2, (byteVal >> 4) & 1);
    setBit(0, ncol - 1, (byteVal >> 3) & 1);
    setBit(1, ncol - 3, (byteVal >> 2) & 1);
    setBit(1, ncol - 2, (byteVal >> 1) & 1);
    setBit(1, ncol - 1, byteVal & 1);
  };

  let row = 4, col = 0, pos = 0;
  do {
    if (row === nrow && col === 0) corner1(codewords[pos++]);
    if (row === nrow - 2 && col === 0 && (ncol % 4)) corner2(codewords[pos++]);
    if (row === nrow - 2 && col === 0 && (ncol % 8 === 4)) corner3(codewords[pos++]);
    if (row === nrow + 4 && col === 2 && !(ncol % 8)) corner4(codewords[pos++]);
    do {
      if (row < nrow && col >= 0 && grid[row * ncol + col] < 0) utah(row, col, codewords[pos++]);
      row -= 2;
      col += 2;
    } while (row >= 0 && col < ncol);
    row += 1;
    col += 3;
    do {
      if (row >= 0 && col < ncol && grid[row * ncol + col] < 0) utah(row, col, codewords[pos++]);
      row += 2;
      col -= 2;
    } while (row < nrow && col >= 0);
    row += 3;
    col += 1;
  } while (row < nrow || col < ncol);

  if (grid[nrow * ncol - 1] < 0) {
    grid[nrow * ncol - 1] = 1;
    grid[(nrow - 1) * ncol + ncol - 2] = 1;
    grid[(nrow - 1) * ncol + ncol - 1] = 0;
    grid[nrow * ncol - 2] = 0;
  }
  return grid;
}

export function encodeGs1DataMatrix(text, { gs1 = true } = {}) {
  const cw = encodeAscii(text, gs1);
  const sym = SYMBOLS.find((s) => s.dataCw >= cw.length);
  if (!sym) throw new Error('Код маркировки слишком длинный для этикетки');
  padCodewords(cw, sym.dataCw);
  const full = computeEcc(cw, sym);
  const regionStep = sym.size / sym.regions;
  const regData = regionStep - 2;
  const mappingSize = regData * sym.regions;
  const placed = placeCodewords(full, mappingSize, mappingSize);

  const matrix = Array.from({ length: sym.size }, () => new Uint8Array(sym.size));
  for (let rr = 0; rr < sym.regions; rr++) {
    for (let rc = 0; rc < sym.regions; rc++) {
      const top = rr * regionStep;
      const left = rc * regionStep;
      for (let i = 0; i < regionStep; i++) {
        matrix[top][left + i] = i % 2 === 0 ? 1 : 0; // верхний timing
        matrix[top + regionStep - 1][left + i] = 1; // нижний L-finder
        matrix[top + i][left] = 1; // левый L-finder
        matrix[top + i][left + regionStep - 1] = i % 2 === 1 ? 1 : 0; // правый timing
      }
      for (let y = 0; y < regData; y++) {
        for (let x = 0; x < regData; x++) {
          const val = placed[(rr * regData + y) * mappingSize + (rc * regData + x)];
          matrix[top + 1 + y][left + 1 + x] = val > 0 ? 1 : 0;
        }
      }
    }
  }
  return { size: sym.size, matrix };
}
