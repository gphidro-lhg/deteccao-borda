/* Delimitação Automática de Bordas Sentinel-2 — Inferência 100% no navegador (GitHub Pages) */
(function (global) {
  "use strict";

  const SWIR6_BAND_ORDER = ["B4", "B3", "B2", "B8", "B11", "B12"];
  const MODEL_FILES = {
    attention_unet: "./models/attention_unet_swir6.onnx",
    unet: "./models/unet_swir6.onnx",
  };
  const MODEL_LABELS = {
    attention_unet: "Attention U-Net (SWIR-6)",
    unet: "U-Net (SWIR-6)",
  };

  const BAND_ALIASES = {
    B4: new Set(["b4", "b04", "red", "sr_b4", "band4", "band_4"]),
    B3: new Set(["b3", "b03", "green", "sr_b3", "band3", "band_3"]),
    B2: new Set(["b2", "b02", "blue", "sr_b2", "band2", "band_2"]),
    B8: new Set(["b8", "b08", "nir", "sr_b8", "band8", "band_8"]),
    B11: new Set(["b11", "swir1", "swir_1", "sr_b11", "band11", "band_11"]),
    B12: new Set(["b12", "swir2", "swir_2", "sr_b12", "band12", "band_12"]),
  };

  function matchBandCode(desc) {
    if (!desc) return null;
    const raw = String(desc).trim().toLowerCase();
    if (!raw) return null;
    for (const [canon, aliases] of Object.entries(BAND_ALIASES)) {
      if (aliases.has(raw)) return canon;
    }
    const tokens = raw.split(/[^a-z0-9_]+/).filter(Boolean);
    const subtokens = [];
    for (const tok of tokens) {
      subtokens.push(tok);
      for (const part of tok.split("_")) {
        if (part) subtokens.push(part);
      }
    }
    const matched = new Set();
    for (const tok of subtokens) {
      for (const [canon, aliases] of Object.entries(BAND_ALIASES)) {
        if (aliases.has(tok)) matched.add(canon);
      }
    }
    return matched.size === 1 ? Array.from(matched)[0] : null;
  }

  function parseGdalDescriptions(gdalXml, nBands) {
    if (!gdalXml || typeof gdalXml !== "string") return null;
    const descs = new Array(nBands).fill(null);
    const itemRe = /<Item\s+([^>]*)>([\s\S]*?)<\/Item>/gi;
    let m;
    while ((m = itemRe.exec(gdalXml)) !== null) {
      const attrs = m[1];
      const val = m[2].trim();
      const nameM = /name\s*=\s*["']([^"']+)["']/i.exec(attrs);
      const sampleM = /sample\s*=\s*["'](\d+)["']/i.exec(attrs);
      if (nameM && sampleM && nameM[1].toUpperCase() === "DESCRIPTION") {
        const sIdx = parseInt(sampleM[1], 10);
        if (sIdx >= 0 && sIdx < nBands) descs[sIdx] = val;
      }
    }
    return descs.some(Boolean) ? descs : null;
  }

  function resolveSwir6BandIndices(nBands, descriptions) {
    if (Array.isArray(descriptions) && descriptions.length === nBands) {
      const bandPos = {};
      for (let i = 0; i < nBands; i++) {
        const code = matchBandCode(descriptions[i]);
        if (code && !(code in bandPos)) bandPos[code] = i;
      }
      if (SWIR6_BAND_ORDER.every((c) => c in bandPos)) {
        const indices = SWIR6_BAND_ORDER.map((c) => bandPos[c]);
        const direct = indices.every((v, i) => v === i);
        return {
          indices,
          message: direct
            ? "Bandas detectadas pelos metadados na ordem direta (B4, B3, B2, B8, B11, B12)."
            : `Bandas reordenadas automaticamente via metadados para (B4, B3, B2, B8, B11, B12): índices [${indices.join(", ")}].`,
        };
      }
    }
    if (nBands === 6) {
      return {
        indices: [0, 1, 2, 3, 4, 5],
        message: "Imagem com 6 bandas sem metadados nominais; assumida ordem (B4, B3, B2, B8, B11, B12).",
      };
    }
    if (nBands === 8) {
      return {
        indices: [0, 1, 2, 3, 6, 7],
        message: "Imagem com 8 bandas (padrão do artigo); selecionados índices [0, 1, 2, 3, 6, 7] (SWIR-6).",
      };
    }
    throw new Error(
      `A imagem possui ${nBands} bandas e não foi possível identificar as 6 bandas exigidas ` +
        "(B4 Red, B3 Green, B2 Blue, B8 NIR, B11 SWIR1 e B12 SWIR2)."
    );
  }

  function parseGdalNoData(image) {
    if (!image) return null;
    try {
      if (typeof image.getGDALNoData === "function") {
        const val = image.getGDALNoData();
        if (val !== null && val !== undefined && Number.isFinite(Number(val))) {
          return Number(val);
        }
      }
    } catch (_) {
      // Fallback para fileDirectory.GDAL_NODATA
    }
    const raw = image.fileDirectory ? image.fileDirectory.GDAL_NODATA : null;
    if (raw !== null && raw !== undefined && raw !== "") {
      const parsed = parseFloat(String(raw).trim());
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  }

  function isExplicitNoData(v, gdalNoData) {
    return (
      gdalNoData !== null &&
      Number.isFinite(gdalNoData) &&
      gdalNoData !== 0 &&
      Math.abs(v - gdalNoData) <= 1e-6 * Math.max(1, Math.abs(gdalNoData))
    );
  }

  function normalizeReflectance(bandArrays, width, height, gdalNoData = null) {
    const nPix = width * height;
    const sampleStep = Math.max(1, Math.floor((nPix * 6) / 250000));
    const samples = [];
    for (let b = 0; b < 6; b++) {
      const src = bandArrays[b];
      for (let i = 0; i < nPix; i += sampleStep) {
        const v = src[i];
        if (Number.isFinite(v) && v > 0 && !isExplicitNoData(v, gdalNoData)) {
          samples.push(v);
        }
      }
    }
    let scale = 1.0;
    let scaleLabel = "reflectance_01";
    if (samples.length > 0) {
      samples.sort((a, b) => a - b);
      const p99 = samples[Math.min(samples.length - 1, Math.floor(0.99 * (samples.length - 1)))];
      if (p99 > 1.5) {
        scale = 1.0 / 10000.0;
        scaleLabel = "reflectance_10000";
      }
    }

    // Armazenar em formato HWC Float32Array e marcar nodata
    const hwc = new Float32Array(nPix * 6);
    const nodata = new Uint8Array(nPix);
    for (let i = 0; i < nPix; i++) {
      let isNd = false;
      let allNonPos = true;
      const base = i * 6;
      for (let b = 0; b < 6; b++) {
        const rawV = bandArrays[b][i];
        if (!Number.isFinite(rawV) || isExplicitNoData(rawV, gdalNoData)) {
          isNd = true;
          hwc[base + b] = 0;
          continue;
        }
        let v = rawV * scale;
        if (v <= -0.5) {
          isNd = true;
          hwc[base + b] = 0;
          continue;
        }
        if (v > 0) allNonPos = false;
        if (v < 0) v = 0;
        else if (v > 1) v = 1;
        hwc[base + b] = v;
      }
      if (isNd || allNonPos) {
        nodata[i] = 1;
        for (let b = 0; b < 6; b++) hwc[base + b] = 0;
      } else {
        nodata[i] = 0;
      }
    }
    return { hwc, nodata, scaleLabel };
  }

  function computePredictionGrid(height, width, patchSize = 64, stride = 32) {
    const padH = Math.max(0, patchSize - height);
    const padW = Math.max(0, patchSize - width);
    const ph = height + padH;
    const pw = width + padW;

    const rowStarts = [];
    for (let r = 0; r <= ph - patchSize; r += stride) rowStarts.push(r);
    if (rowStarts.length === 0 || rowStarts[rowStarts.length - 1] !== ph - patchSize) {
      rowStarts.push(ph - patchSize);
    }

    const colStarts = [];
    for (let c = 0; c <= pw - patchSize; c += stride) colStarts.push(c);
    if (colStarts.length === 0 || colStarts[colStarts.length - 1] !== pw - patchSize) {
      colStarts.push(pw - patchSize);
    }
    return { rowStarts, colStarts, ph, pw };
  }

  function reflectIndex(i, n) {
    if (n <= 1) return 0;
    while (i < 0 || i >= n) {
      if (i < 0) i = -i;
      if (i >= n) i = 2 * n - 2 - i;
    }
    return i;
  }

  async function predictSceneChunked(session, hwc, nodata, width, height, onChunkProgress, options = {}) {
    const patchSize = 64;
    const stride = Number(options.stride || 48);
    const chunkPatches = Number(options.chunkPatches || 16);
    const { rowStarts, colStarts, ph, pw } = computePredictionGrid(height, width, patchSize, stride);

    let workHwc = hwc;
    if (ph !== height || pw !== width) {
      workHwc = new Float32Array(ph * pw * 6);
      for (let r = 0; r < ph; r++) {
        const sr = reflectIndex(r, height);
        for (let c = 0; c < pw; c++) {
          const sc = reflectIndex(c, width);
          const dstOff = (r * pw + c) * 6;
          const srcOff = (sr * width + sc) * 6;
          for (let b = 0; b < 6; b++) workHwc[dstOff + b] = hwc[srcOff + b];
        }
      }
    }

    const totalPatches = rowStarts.length * colStarts.length;
    const activeCoords = [];
    for (const r0 of rowStarts) {
      const rEnd = Math.min(height, r0 + patchSize);
      for (const c0 of colStarts) {
        const cEnd = Math.min(width, c0 + patchSize);
        let hasValid = false;
        for (let r = r0; r < rEnd && !hasValid; r++) {
          const rowBase = r * width;
          for (let c = c0; c < cEnd; c++) {
            if (!nodata[rowBase + c]) {
              hasValid = true;
              break;
            }
          }
        }
        if (hasValid) activeCoords.push([r0, c0]);
      }
    }

    const skippedPct =
      totalPatches > 0 ? Math.round(((totalPatches - activeCoords.length) / totalPatches) * 100) : 0;

    if (activeCoords.length === 0) {
      if (onChunkProgress) {
        onChunkProgress(1, { activePatches: 0, totalPatches, skippedPct: 100 });
      }
      return new Float32Array(width * height);
    }

    const recon = new Float32Array(ph * pw);
    const counts = new Float32Array(ph * pw);
    const inName = session.inputNames[0];
    const outName = session.outputNames[0];
    const patchFloats = patchSize * patchSize * 6;
    const rowCopyFloats = patchSize * 6;
    let lastYield = performance.now();

    for (let i = 0; i < activeCoords.length; i += chunkPatches) {
      const end = Math.min(i + chunkPatches, activeCoords.length);
      const nBatch = end - i;
      const batchData = new Float32Array(nBatch * patchFloats);

      for (let bi = 0; bi < nBatch; bi++) {
        const [r0, c0] = activeCoords[i + bi];
        const pOff = bi * patchFloats;
        for (let dr = 0; dr < patchSize; dr++) {
          const srcRowStart = ((r0 + dr) * pw + c0) * 6;
          const dstRowStart = pOff + dr * rowCopyFloats;
          batchData.set(workHwc.subarray(srcRowStart, srcRowStart + rowCopyFloats), dstRowStart);
        }
      }

      const tensor = new ort.Tensor("float32", batchData, [nBatch, patchSize, patchSize, 6]);
      const results = await session.run({ [inName]: tensor });
      const outArr = results[outName].data;

      for (let bi = 0; bi < nBatch; bi++) {
        const [r0, c0] = activeCoords[i + bi];
        const oOff = bi * patchSize * patchSize;
        for (let dr = 0; dr < patchSize; dr++) {
          const dstIdx = (r0 + dr) * pw + c0;
          const srcIdx = oOff + dr * patchSize;
          for (let dc = 0; dc < patchSize; dc++) {
            recon[dstIdx + dc] += outArr[srcIdx + dc];
            counts[dstIdx + dc] += 1;
          }
        }
      }

      if (onChunkProgress) {
        onChunkProgress(end / activeCoords.length, {
          activePatches: activeCoords.length,
          totalPatches,
          skippedPct,
        });
      }

      const now = performance.now();
      if (now - lastYield >= 80 || end === activeCoords.length) {
        lastYield = now;
        await new Promise((res) => setTimeout(res, 0));
      }
    }

    const prob = new Float32Array(width * height);
    for (let r = 0; r < height; r++) {
      for (let c = 0; c < width; c++) {
        const outI = r * width + c;
        if (nodata[outI]) {
          prob[outI] = 0;
        } else {
          const pI = r * pw + c;
          prob[outI] = recon[pI] / Math.max(1, counts[pI]);
        }
      }
    }
    return prob;
  }

  function morphOp3x3(mask, width, height, isDilate) {
    const out = new Uint8Array(width * height);
    let minR = height;
    let maxR = -1;
    let minC = width;
    let maxC = -1;

    for (let r = 0; r < height; r++) {
      const rowBase = r * width;
      for (let c = 0; c < width; c++) {
        if (mask[rowBase + c]) {
          if (r < minR) minR = r;
          if (r > maxR) maxR = r;
          if (c < minC) minC = c;
          if (c > maxC) maxC = c;
        }
      }
    }

    if (minR > maxR) return out;

    const r0 = isDilate ? Math.max(0, minR - 1) : minR;
    const r1 = isDilate ? Math.min(height - 1, maxR + 1) : maxR;
    const c0 = isDilate ? Math.max(0, minC - 1) : minC;
    const c1 = isDilate ? Math.min(width - 1, maxC + 1) : maxC;
    const tmp = new Uint8Array(width * height);

    // Passo 1: horizontal 1D (3 taps)
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * width;
      for (let c = c0; c <= c1; c++) {
        if (isDilate) {
          tmp[rowBase + c] =
            mask[rowBase + c] ||
            (c > 0 && mask[rowBase + c - 1]) ||
            (c + 1 < width && mask[rowBase + c + 1])
              ? 1
              : 0;
        } else {
          tmp[rowBase + c] =
            mask[rowBase + c] &&
            (c === 0 || mask[rowBase + c - 1]) &&
            (c + 1 === width || mask[rowBase + c + 1])
              ? 1
              : 0;
        }
      }
    }

    // Passo 2: vertical 1D (3 taps)
    for (let r = r0; r <= r1; r++) {
      const rowBase = r * width;
      const upBase = rowBase - width;
      const dnBase = rowBase + width;
      for (let c = c0; c <= c1; c++) {
        if (isDilate) {
          out[rowBase + c] =
            tmp[rowBase + c] ||
            (r > 0 && tmp[upBase + c]) ||
            (r + 1 < height && tmp[dnBase + c])
              ? 1
              : 0;
        } else {
          out[rowBase + c] =
            tmp[rowBase + c] &&
            (r === 0 || tmp[upBase + c]) &&
            (r + 1 === height || tmp[dnBase + c])
              ? 1
              : 0;
        }
      }
    }

    return out;
  }

  function applyCloseOpen3x3(mask, width, height) {
    // close = dilate -> erode; open = erode -> dilate
    let m = morphOp3x3(mask, width, height, true);
    m = morphOp3x3(m, width, height, false);
    m = morphOp3x3(m, width, height, false);
    m = morphOp3x3(m, width, height, true);
    return m;
  }

  function filterConnectedComponents(mask, width, height, minAreaPx, minRelFraction) {
    const nPix = width * height;
    const labels = new Int32Array(nPix);
    const areas = [0]; // índice 1..k
    const queue = new Int32Array(nPix);
    let nextLabel = 1;

    const dirs = [
      [-1, -1], [-1, 0], [-1, 1],
      [0, -1],           [0, 1],
      [1, -1],  [1, 0],  [1, 1],
    ];

    for (let i = 0; i < nPix; i++) {
      if (!mask[i] || labels[i] !== 0) continue;
      const lbl = nextLabel++;
      let head = 0;
      let tail = 0;
      queue[tail++] = i;
      labels[i] = lbl;
      let count = 0;

      while (head < tail) {
        const cur = queue[head++];
        count++;
        const r = Math.floor(cur / width);
        const c = cur - r * width;
        for (let d = 0; d < 8; d++) {
          const nr = r + dirs[d][0];
          const nc = c + dirs[d][1];
          if (nr >= 0 && nr < height && nc >= 0 && nc < width) {
            const ni = nr * width + nc;
            if (mask[ni] && labels[ni] === 0) {
              labels[ni] = lbl;
              queue[tail++] = ni;
            }
          }
        }
      }
      areas.push(count);
    }

    if (areas.length <= 1) return new Uint8Array(nPix);
    let maxArea = 0;
    for (let l = 1; l < areas.length; l++) {
      if (areas[l] > maxArea) maxArea = areas[l];
    }
    const thresh = Math.max(minAreaPx, Math.ceil(minRelFraction * maxArea));
    const keep = new Uint8Array(areas.length);
    for (let l = 1; l < areas.length; l++) {
      if (areas[l] === maxArea || areas[l] >= thresh) keep[l] = 1;
    }

    const out = new Uint8Array(nPix);
    for (let i = 0; i < nPix; i++) {
      const l = labels[i];
      if (l > 0 && keep[l]) out[i] = 1;
    }
    return out;
  }

  function signedAreaPx(ring) {
    let s = 0;
    for (let i = 0; i < ring.length - 1; i++) {
      s += ring[i][0] * ring[i + 1][1] - ring[i + 1][0] * ring[i][1];
    }
    return 0.5 * s;
  }

  function simplifyCollinear(ring) {
    if (ring.length <= 4) return ring;
    const open = ring.slice(0, -1);
    const cleaned = [];
    const n = open.length;
    for (let i = 0; i < n; i++) {
      const prev = open[(i - 1 + n) % n];
      const cur = open[i];
      const next = open[(i + 1) % n];
      const cross = (cur[0] - prev[0]) * (next[1] - cur[1]) - (cur[1] - prev[1]) * (next[0] - cur[0]);
      if (cross !== 0) cleaned.push(cur);
    }
    if (cleaned.length < 3) return ring;
    cleaned.push([cleaned[0][0], cleaned[0][1]]);
    return cleaned;
  }

  function pointInRing(pt, ring) {
    const x = pt[0];
    const y = pt[1];
    let inside = false;
    for (let i = 0; i < ring.length - 1; i++) {
      const x1 = ring[i][0];
      const y1 = ring[i][1];
      const x2 = ring[i + 1][0];
      const y2 = ring[i + 1][1];
      const intersect = (y1 > y) !== (y2 > y) && x < ((x2 - x1) * (y - y1)) / (y2 - y1) + x1;
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function vectorizeMaskToPolygons(mask, width, height) {
    // Coordenadas de vértices na grade (col 0..width, row 0..height), row crescendo para baixo.
    // Orientação: água à esquerda no sentido da aresta -> contorno externo dá área < 0; ilha (buraco) dá área > 0.
    const outEdges = new Map();
    const strideX = width + 1;
    const keyPt = (x, y) => y * strideX + x;
    const addEdge = (x1, y1, x2, y2) => {
      const k = keyPt(x1, y1);
      let list = outEdges.get(k);
      if (!list) {
        list = [];
        outEdges.set(k, list);
      }
      list.push({ x1, y1, x2, y2, dx: x2 - x1, dy: y2 - y1, used: false });
    };

    const at = (r, c) => (r >= 0 && r < height && c >= 0 && c < width ? mask[r * width + c] : 0);
    for (let r = 0; r < height; r++) {
      for (let c = 0; c < width; c++) {
        if (!at(r, c)) continue;
        if (!at(r - 1, c)) addEdge(c + 1, r, c, r);       // topo: direita -> esquerda
        if (!at(r, c - 1)) addEdge(c, r, c, r + 1);       // esquerda: cima -> baixo
        if (!at(r + 1, c)) addEdge(c, r + 1, c + 1, r + 1); // baixo: esquerda -> direita
        if (!at(r, c + 1)) addEdge(c + 1, r + 1, c + 1, r); // direita: baixo -> cima
      }
    }

    // Escolha determinística em vértices de sela: curva mais fechada mantendo água à esquerda
    const dirOrder = (dx, dy) => {
      if (dx === 1 && dy === 0) return 0;   // Leste
      if (dx === 0 && dy === 1) return 1;   // Sul (y cresce para baixo)
      if (dx === -1 && dy === 0) return 2;  // Oeste
      return 3;                             // Norte
    };

    const rings = [];
    for (const edgeList of outEdges.values()) {
      for (const startEdge of edgeList) {
        if (startEdge.used) continue;
        const ring = [[startEdge.x1, startEdge.y1]];
        let cur = startEdge;
        cur.used = true;

        while (true) {
          ring.push([cur.x2, cur.y2]);
          if (cur.x2 === startEdge.x1 && cur.y2 === startEdge.y1) break;
          const candidates = (outEdges.get(keyPt(cur.x2, cur.y2)) || []).filter((e) => !e.used);
          if (candidates.length === 0) break;

          let chosen = candidates[0];
          if (candidates.length > 1) {
            const inDir = dirOrder(cur.dx, cur.dy);
            // Priorizar curva à esquerda (mantém água à esquerda em sela)
            let bestTurn = 99;
            for (const cand of candidates) {
              const outDir = dirOrder(cand.dx, cand.dy);
              const turn = (outDir - inDir + 4) % 4; // 3 = esquerda, 0 = reto, 1 = direita
              const priority = turn === 3 ? 0 : turn === 0 ? 1 : 2;
              if (priority < bestTurn) {
                bestTurn = priority;
                chosen = cand;
              }
            }
          }
          chosen.used = true;
          cur = chosen;
        }

        if (ring.length >= 4 && ring[0][0] === ring[ring.length - 1][0] && ring[0][1] === ring[ring.length - 1][1]) {
          rings.push(simplifyCollinear(ring));
        }
      }
    }

    const outers = [];
    const holes = [];
    for (const ring of rings) {
      const sa = signedAreaPx(ring);
      if (sa < 0) outers.push({ ring, area: Math.abs(sa), holes: [] });
      else if (sa > 0) holes.push(ring);
    }

    // Associar cada buraco (ilha) ao menor anel externo que o contém
    outers.sort((a, b) => a.area - b.area);
    for (const h of holes) {
      const probe = [(h[0][0] + h[1][0]) * 0.5, (h[0][1] + h[1][1]) * 0.5];
      for (const outer of outers) {
        if (pointInRing(probe, outer.ring)) {
          outer.holes.push(h);
          break;
        }
      }
    }
    return outers; // [{ ring, holes }]
  }

  function ensureProjDef(epsg) {
    if (!epsg || epsg === 4326 || epsg === 3857) return `EPSG:${epsg || 4326}`;
    const code = `EPSG:${epsg}`;
    if (proj4.defs(code)) return code;

    if (epsg >= 32601 && epsg <= 32660) {
      const zone = epsg - 32600;
      proj4.defs(code, `+proj=utm +zone=${zone} +datum=WGS84 +units=m +no_defs +type=crs`);
      return code;
    }
    if (epsg >= 32701 && epsg <= 32760) {
      const zone = epsg - 32700;
      proj4.defs(code, `+proj=utm +zone=${zone} +south +datum=WGS84 +units=m +no_defs +type=crs`);
      return code;
    }
    if (epsg === 4674) {
      proj4.defs(code, "+proj=longlat +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +no_defs +type=crs");
      return code;
    }
    if (epsg >= 31965 && epsg <= 31985) {
      // SIRGAS 2000 UTM (17N..25S cobre todo o Brasil: 31978=18S .. 31985=25S, 31972=18N .. 31974=20N)
      if (epsg >= 31978) {
        const zone = epsg - 31960;
        proj4.defs(code, `+proj=utm +zone=${zone} +south +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs`);
      } else {
        const zone = epsg - 31954;
        proj4.defs(code, `+proj=utm +zone=${zone} +ellps=GRS80 +towgs84=0,0,0,0,0,0,0 +units=m +no_defs +type=crs`);
      }
      return code;
    }
    throw new Error(`Projeção EPSG:${epsg} não suportada diretamente no navegador. Reprojete o GeoTIFF para EPSG:4326 ou UTM WGS84.`);
  }

  function getLocalUtmEpsg(lon, lat) {
    const zone = Math.max(1, Math.min(60, Math.floor((lon + 180.0) / 6.0) + 1));
    return lat < 0 ? 32700 + zone : 32600 + zone;
  }

  function extractGeoTransform(image) {
    const fd = image.fileDirectory || {};
    const m = fd.ModelTransformation;
    if (m && m.length >= 16) {
      return { x0: m[3], dx: m[0], rotX: m[1], y0: m[7], rotY: m[4], dy: m[5] };
    }
    const origin = image.getOrigin();
    const res = image.getResolution();
    return { x0: origin[0], dx: res[0], rotX: 0, y0: origin[1], rotY: 0, dy: res[1] };
  }

  function ringAreaAndPerimM(ringMeters) {
    let area = 0;
    let perim = 0;
    for (let i = 0; i < ringMeters.length - 1; i++) {
      const [x1, y1] = ringMeters[i];
      const [x2, y2] = ringMeters[i + 1];
      area += x1 * y2 - x2 * y1;
      perim += Math.hypot(x2 - x1, y2 - y1);
    }
    return { area: Math.abs(0.5 * area), perim };
  }

  function ensureGeoJsonWinding(ringLonLat, wantCCW) {
    let sa = 0;
    for (let i = 0; i < ringLonLat.length - 1; i++) {
      sa += ringLonLat[i][0] * ringLonLat[i + 1][1] - ringLonLat[i + 1][0] * ringLonLat[i][1];
    }
    const isCCW = sa > 0;
    if (isCCW !== wantCCW) return ringLonLat.slice().reverse();
    return ringLonLat;
  }

  function buildGeoJsonAndMetrics(polygonsPx, gt, srcEpsg, imageId, modelKey) {
    const srcCrs = ensureProjDef(srcEpsg || 4326);
    const pxToSrc = (col, row) => [
      gt.x0 + col * gt.dx + row * gt.rotX,
      gt.y0 + col * gt.rotY + row * gt.dy,
    ];
    const toLonLat = (pt) => (srcCrs === "EPSG:4326" ? pt : proj4(srcCrs, "EPSG:4326", pt));

    // Calcular centroide em WGS84 para determinar zona UTM local
    let sumLon = 0;
    let sumLat = 0;
    let cnt = 0;
    const polygonsWgs = polygonsPx.map((poly) => {
      const extLonLat = ensureGeoJsonWinding(poly.ring.map(([c, r]) => toLonLat(pxToSrc(c, r))), true);
      for (let i = 0; i < extLonLat.length - 1; i++) {
        sumLon += extLonLat[i][0];
        sumLat += extLonLat[i][1];
        cnt++;
      }
      const holesLonLat = poly.holes.map((h) =>
        ensureGeoJsonWinding(h.map(([c, r]) => toLonLat(pxToSrc(c, r))), false)
      );
      return { extLonLat, holesLonLat };
    });

    const utmEpsg = cnt > 0 ? getLocalUtmEpsg(sumLon / cnt, sumLat / cnt) : 32723;
    const utmCrs = ensureProjDef(utmEpsg);

    const features = [];
    let totalAreaM2 = 0;
    let totalPerimM = 0;

    for (const pw of polygonsWgs) {
      const extUtm = pw.extLonLat.map((pt) => proj4("EPSG:4326", utmCrs, pt));
      const extStat = ringAreaAndPerimM(extUtm);
      let polyArea = extStat.area;
      let polyPerim = extStat.perim;

      for (const h of pw.holesLonLat) {
        const hUtm = h.map((pt) => proj4("EPSG:4326", utmCrs, pt));
        const hStat = ringAreaAndPerimM(hUtm);
        polyArea = Math.max(0, polyArea - hStat.area);
        polyPerim += hStat.perim;
      }

      totalAreaM2 += polyArea;
      totalPerimM += polyPerim;

      features.push({
        type: "Feature",
        properties: {
          id_imagem: imageId,
          modelo: modelKey,
          utm_epsg: utmEpsg,
          area_m2: Number(polyArea.toFixed(2)),
          area_km2: Number((polyArea / 1e6).toFixed(6)),
          perimetro_m: Number(polyPerim.toFixed(2)),
          perimetro_km: Number((polyPerim / 1e3).toFixed(4)),
        },
        geometry: {
          type: "Polygon",
          coordinates: [pw.extLonLat, ...pw.holesLonLat],
        },
      });
    }

    features.sort((a, b) => b.properties.area_m2 - a.properties.area_m2);

    return {
      geojson: { type: "FeatureCollection", features },
      utmEpsg,
      nPoligonos: features.length,
      areaM2: Number(totalAreaM2.toFixed(2)),
      areaKm2: Number((totalAreaM2 / 1e6).toFixed(4)),
      perimetroM: Number(totalPerimM.toFixed(2)),
      perimetroKm: Number((totalPerimM / 1e3).toFixed(4)),
    };
  }

  function renderPreviewToCanvas(hwc, nodata, mask, width, height, maxSide = 680) {
    const scale = Math.max(width, height) > maxSide ? maxSide / Math.max(width, height) : 1.0;
    const vw = Math.max(1, Math.round(width * scale));
    const vh = Math.max(1, Math.round(height * scale));

    // Percentis 2-98 por canal RGB
    const lo = [0, 0, 0];
    const hi = [1, 1, 1];
    const step = Math.max(1, Math.floor((width * height) / 120000));
    for (let b = 0; b < 3; b++) {
      const vals = [];
      for (let i = 0; i < width * height; i += step) {
        if (!nodata[i]) vals.push(hwc[i * 6 + b]);
      }
      if (vals.length > 0) {
        vals.sort((a, c) => a - c);
        lo[b] = vals[Math.floor(0.02 * (vals.length - 1))];
        hi[b] = vals[Math.floor(0.98 * (vals.length - 1))];
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = vw;
    canvas.height = vh;
    const ctx = canvas.getContext("2d");
    const imgData = ctx.createImageData(vw, vh);
    const buf = imgData.data;

    // Pré-calcular máscara downsampled para desenhar contorno nítido de 2px na resolução de prévia
    const maskVis = new Uint8Array(vw * vh);
    for (let vr = 0; vr < vh; vr++) {
      const sr = Math.min(height - 1, Math.floor(vr / scale));
      for (let vc = 0; vc < vw; vc++) {
        const sc = Math.min(width - 1, Math.floor(vc / scale));
        const si = sr * width + sc;
        const vi = vr * vw + vc;
        maskVis[vi] = mask[si];

        const pOff = vi * 4;
        if (nodata[si]) {
          buf[pOff] = 0;
          buf[pOff + 1] = 0;
          buf[pOff + 2] = 0;
          buf[pOff + 3] = 255;
        } else {
          const sOff = si * 6;
          for (let b = 0; b < 3; b++) {
            const span = Math.max(1e-6, hi[b] - lo[b]);
            const norm = Math.min(1, Math.max(0, (hwc[sOff + b] - lo[b]) / span));
            buf[pOff + b] = Math.round(Math.pow(norm, 1 / 1.8) * 255);
          }
          buf[pOff + 3] = 255;
        }
      }
    }

    // Desenhar borda amarela (2 px de espessura na resolução da prévia)
    for (let vr = 0; vr < vh; vr++) {
      for (let vc = 0; vc < vw; vc++) {
        if (!maskVis[vr * vw + vc]) continue;
        let isBorder = false;
        for (let dr = -1; dr <= 1 && !isBorder; dr++) {
          for (let dc = -1; dc <= 1; dc++) {
            const nr = vr + dr;
            const nc = vc + dc;
            if (nr < 0 || nr >= vh || nc < 0 || nc >= vw || !maskVis[nr * vw + nc]) {
              isBorder = true;
              break;
            }
          }
        }
        if (isBorder) {
          const pOff = (vr * vw + vc) * 4;
          buf[pOff] = 255;
          buf[pOff + 1] = 220;
          buf[pOff + 2] = 0;
        }
      }
    }

    ctx.putImageData(imgData, 0, 0);
    return canvas;
  }

  function toCsvString(rows) {
    const cols = [
      "arquivo", "status", "modelo", "largura_px", "altura_px",
      "n_poligonos", "area_m2", "area_km2", "perimetro_m", "perimetro_km",
      "utm_epsg", "tempo_s", "geojson_saida", "observacao",
    ];
    const esc = (v) => {
      const s = v === null || v === undefined ? "" : String(v);
      return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
    };
    const lines = [cols.join(",")];
    for (const r of rows) {
      lines.push(cols.map((c) => esc(r[c])).join(","));
    }
    return "\uFEFF" + lines.join("\r\n");
  }

  // Exportar funções puras para testes automatizados se executado em Node/CommonJS
  const exported = {
    SWIR6_BAND_ORDER,
    parseGdalDescriptions,
    resolveSwir6BandIndices,
    normalizeReflectance,
    computePredictionGrid,
    applyCloseOpen3x3,
    filterConnectedComponents,
    vectorizeMaskToPolygons,
    ensureProjDef,
    toCsvString,
  };
  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }

  // --- Inicialização da UI no navegador ---
  if (typeof document === "undefined") return;

  if (typeof ort !== "undefined") {
    ort.env.wasm.numThreads = 1;
    ort.env.wasm.simd = true;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function triggerBlobDownload(blob, fileName) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  function formatLocalDate(d) {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  const state = {
    files: [], // { name, size, file, source: "local" | "sentinel", blob: Blob | null }
    sessions: {},
    customOnnx: null, // { name, buffer }
    lastZipBlob: null,
    roi: null,
    s2Scenes: [],
    s2Tiles: [],
    s2ActiveTile: "ALL",
    s2NSamples: 0,
    s2RecommendedCover: null,
    selectedSceneIds: new Set(),
    isDownloadingS2: false,
  };

  const elModelSelect = document.getElementById("model-select");
  const elModelStatus = document.getElementById("model-status-box");
  const elSpeedMode = document.getElementById("speed-mode");
  const elCustomOnnx = document.getElementById("custom-onnx-input");
  const elDropzone = document.getElementById("dropzone");
  const elTifInput = document.getElementById("tif-input");
  const elFileList = document.getElementById("file-list");
  const elLoadedCount = document.getElementById("loaded-count");
  const elClearFilesBtn = document.getElementById("clear-files-btn");
  const elFilterMode = document.getElementById("filter-mode");
  const elMinArea = document.getElementById("min-area-ha");
  const elMinAreaVal = document.getElementById("min-area-val");
  const elProbThresh = document.getElementById("prob-thresh");
  const elProbThreshVal = document.getElementById("prob-thresh-val");
  const elRunBtn = document.getElementById("run-btn");
  const elRunStatus = document.getElementById("run-status");
  const elProgressWrap = document.getElementById("progress-wrap");
  const elProgressFill = document.getElementById("progress-bar-fill");
  const elProgressLabel = document.getElementById("progress-label");
  const elDownloadWrap = document.getElementById("download-wrap");
  const elDownloadBtn = document.getElementById("download-zip-btn");
  const elGallery = document.getElementById("gallery");
  const elTableWrap = document.getElementById("table-wrap");
  const elTableBody = document.querySelector("#summary-table tbody");

  // Elementos Sentinel-2 / Polígono
  const elSourceSentinelPanel = document.getElementById("source-sentinel-panel");
  const elSourceUploadPanel = document.getElementById("source-upload-panel");
  const elPolyDropzone = document.getElementById("poly-dropzone");
  const elPolyInput = document.getElementById("poly-input");
  const elPolyInfo = document.getElementById("poly-info");
  const elS2DateStart = document.getElementById("s2-date-start");
  const elS2DateEnd = document.getElementById("s2-date-end");
  const elS2MaxCloud = document.getElementById("s2-max-cloud");
  const elS2MaxCloudVal = document.getElementById("s2-max-cloud-val");
  const elS2ClipPoly = document.getElementById("s2-clip-poly");
  const elS2SearchBtn = document.getElementById("s2-search-btn");
  const elS2SearchStatus = document.getElementById("s2-search-status");
  const elS2ScenesCard = document.getElementById("s2-scenes-card");
  const elS2ScenesCount = document.getElementById("s2-scenes-count");
  const elS2DownloadSelectedBtn = document.getElementById("s2-download-selected-btn");
  const elS2CoverageBar = document.getElementById("s2-coverage-bar");
  const elS2CoverageText = document.getElementById("s2-coverage-text");
  const elS2SelectedCoverageBadge = document.getElementById("s2-selected-coverage-badge");
  const elS2SelectCoverBtn = document.getElementById("s2-select-cover-btn");
  const elS2ClearSelectionBtn = document.getElementById("s2-clear-selection-btn");
  const elS2TileFilters = document.getElementById("s2-tile-filters");
  const elS2DlProgressWrap = document.getElementById("s2-dl-progress-wrap");
  const elS2DlProgressFill = document.getElementById("s2-dl-progress-fill");
  const elS2DlProgressLabel = document.getElementById("s2-dl-progress-label");
  const elS2DlStatus = document.getElementById("s2-dl-status");
  const elS2ScenesList = document.getElementById("s2-scenes-list");

  // Inicializar datas padrão (últimos 6 meses)
  (function initDefaultDates() {
    const today = new Date();
    const sixMonthsAgo = new Date(today.getTime());
    sixMonthsAgo.setMonth(sixMonthsAgo.getMonth() - 6);
    elS2DateEnd.value = formatLocalDate(today);
    elS2DateStart.value = formatLocalDate(sixMonthsAgo);
  })();

  // Abas principais
  document.querySelectorAll(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".tab-btn").forEach((b) => b.classList.remove("active"));
      document.querySelectorAll(".tab-panel").forEach((p) => p.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById(btn.dataset.tab).classList.add("active");
    });
  });

  // Alternador de origem (Baixar Sentinel-2 vs Importar GeoTIFF)
  document.querySelectorAll(".source-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      document.querySelectorAll(".source-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const mode = btn.dataset.source;
      if (mode === "sentinel") {
        elSourceSentinelPanel.classList.add("active");
        elSourceUploadPanel.classList.remove("active");
      } else {
        elSourceUploadPanel.classList.add("active");
        elSourceSentinelPanel.classList.remove("active");
      }
    });
  });

  elMinArea.addEventListener("input", () => {
    elMinAreaVal.textContent = parseFloat(elMinArea.value).toFixed(1);
  });
  elProbThresh.addEventListener("input", () => {
    elProbThreshVal.textContent = parseFloat(elProbThresh.value).toFixed(2);
  });
  elS2MaxCloud.addEventListener("input", () => {
    elS2MaxCloudVal.textContent = elS2MaxCloud.value;
  });

  async function refreshModelAvailability() {
    if (state.customOnnx) {
      elModelStatus.className = "status-box ok";
      elModelStatus.innerHTML = `Usando arquivo ONNX local carregado: <code>${escapeHtml(state.customOnnx.name)}</code>`;
      return;
    }
    const key = elModelSelect.value;
    const url = MODEL_FILES[key];
    try {
      const resp = await fetch(url, { method: "HEAD" });
      if (resp.ok) {
        const len = resp.headers.get("content-length");
        const mb = len ? ` (${(parseInt(len, 10) / 1e6).toFixed(1)} MB)` : "";
        elModelStatus.className = "status-box ok";
        elModelStatus.innerHTML = `Modelo <strong>${MODEL_LABELS[key]}</strong> pronto em <code>${url}</code>${mb}.`;
      } else {
        throw new Error(`HTTP ${resp.status}`);
      }
    } catch (_) {
      elModelStatus.className = "status-box warn";
      elModelStatus.innerHTML =
        `Modelo <code>${url}</code> ainda não encontrado neste servidor. ` +
        "Execute o Notebook 11 no Colab para gerar os <code>.onnx</code> em <code>docs/models/</code> ou carregue um <code>.onnx</code> local abaixo.";
    }
  }

  elModelSelect.addEventListener("change", refreshModelAvailability);
  elCustomOnnx.addEventListener("change", async (e) => {
    const file = e.target.files[0];
    if (!file) {
      state.customOnnx = null;
    } else {
      state.customOnnx = { name: file.name, buffer: await file.arrayBuffer() };
    }
    delete state.sessions["custom"];
    await refreshModelAvailability();
  });

  function renderFileList() {
    elFileList.innerHTML = "";
    for (let i = 0; i < state.files.length; i++) {
      const item = state.files[i];
      const li = document.createElement("li");

      const left = document.createElement("div");
      left.className = "file-name-wrap";

      const badge = document.createElement("span");
      badge.className = `file-badge ${item.source === "sentinel" ? "sentinel" : "local"}`;
      badge.textContent = item.source === "sentinel" ? "Sentinel-2" : "Local";

      const nameSpan = document.createElement("span");
      nameSpan.className = "file-name-text";
      nameSpan.title = item.name;
      nameSpan.textContent = item.name;

      left.appendChild(badge);
      left.appendChild(nameSpan);

      const right = document.createElement("div");
      right.className = "file-actions";

      const sizeSpan = document.createElement("span");
      sizeSpan.textContent = `${(item.size / 1e6).toFixed(1)} MB`;
      right.appendChild(sizeSpan);

      if (item.blob) {
        const dlBtn = document.createElement("button");
        dlBtn.type = "button";
        dlBtn.className = "icon-btn";
        dlBtn.title = "Baixar GeoTIFF novamente";
        dlBtn.textContent = "↓";
        dlBtn.addEventListener("click", () => triggerBlobDownload(item.blob, item.name));
        right.appendChild(dlBtn);
      }

      const rmBtn = document.createElement("button");
      rmBtn.type = "button";
      rmBtn.className = "icon-btn danger";
      rmBtn.title = "Remover da fila";
      rmBtn.textContent = "×";
      rmBtn.addEventListener("click", () => {
        state.files.splice(i, 1);
        renderFileList();
      });
      right.appendChild(rmBtn);

      li.appendChild(left);
      li.appendChild(right);
      elFileList.appendChild(li);
    }

    elLoadedCount.textContent = String(state.files.length);
    elClearFilesBtn.classList.toggle("hidden", state.files.length === 0);
    elRunBtn.disabled = state.files.length === 0;
  }

  function addLoadedFile(file, source, blob = null) {
    if (!file) return;
    const entry = {
      name: file.name,
      size: file.size,
      file,
      source,
      blob,
    };
    const existingIdx = state.files.findIndex((f) => f.name === file.name);
    if (existingIdx >= 0) {
      state.files[existingIdx] = entry;
    } else {
      state.files.push(entry);
    }
    renderFileList();
  }

  function appendLocalFiles(newFiles) {
    const valid = Array.from(newFiles || []).filter((f) => /\.(tif|tiff)$/i.test(f.name));
    for (const f of valid) {
      addLoadedFile(f, "local", null);
    }
  }

  elClearFilesBtn.addEventListener("click", () => {
    state.files = [];
    elTifInput.value = "";
    renderFileList();
  });

  // Dropzone de GeoTIFF local
  elDropzone.addEventListener("click", () => elTifInput.click());
  elDropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") elTifInput.click();
  });
  elDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    elDropzone.classList.add("dragover");
  });
  elDropzone.addEventListener("dragleave", () => elDropzone.classList.remove("dragover"));
  elDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    elDropzone.classList.remove("dragover");
    appendLocalFiles(e.dataTransfer.files);
  });
  elTifInput.addEventListener("change", (e) => {
    appendLocalFiles(e.target.files);
    elTifInput.value = "";
  });

  // --- Lógica de Polígono e Download Direto Sentinel-2 ---
  async function handlePolygonFile(file) {
    if (!file || !global.SentinelDownloader) return;
    try {
      elPolyInfo.className = "status-box info";
      elPolyInfo.classList.remove("hidden");
      elPolyInfo.textContent = `Lendo polígono ${file.name}...`;

      const roi = await global.SentinelDownloader.parsePolygonFile(file);
      state.roi = roi;

      const warnLarge = roi.estWidthPx > 3500 || roi.estHeightPx > 3500;
      const est = global.SentinelDownloader.estimateDownloadSizeMb
        ? global.SentinelDownloader.estimateDownloadSizeMb(roi)
        : null;
      const estTxt = est
        ? `<br>Volume est. por cobertura completa: ~${est.downloadMb} MB download AWS (~${est.tiffMb} MB GeoTIFF local)`
        : "";
      elPolyInfo.className = warnLarge ? "status-box warn" : "status-box ok";
      elPolyInfo.innerHTML =
        `<strong>${escapeHtml(roi.fileName)}</strong> (${roi.polygons.length} polígono(s))<br>` +
        `Dimensões aprox.: ${roi.approxWidthKm} × ${roi.approxHeightKm} km (~${roi.approxAreaKm2} km², ~${roi.estWidthPx}×${roi.estHeightPx} px em 10 m)` +
        estTxt +
        (warnLarge
          ? "<br><small>Área extensa: cenas acima de 25 Mpx serão divididas automaticamente em blocos menores para caber na memória do navegador.</small>"
          : "");

      elS2SearchBtn.disabled = false;
      elS2SearchStatus.classList.add("hidden");
    } catch (err) {
      state.roi = null;
      elS2SearchBtn.disabled = true;
      elPolyInfo.className = "status-box err";
      elPolyInfo.classList.remove("hidden");
      elPolyInfo.textContent = err.message || String(err);
    }
  }

  elPolyDropzone.addEventListener("click", () => elPolyInput.click());
  elPolyDropzone.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") elPolyInput.click();
  });
  elPolyDropzone.addEventListener("dragover", (e) => {
    e.preventDefault();
    elPolyDropzone.classList.add("dragover");
  });
  elPolyDropzone.addEventListener("dragleave", () => elPolyDropzone.classList.remove("dragover"));
  elPolyDropzone.addEventListener("drop", (e) => {
    e.preventDefault();
    elPolyDropzone.classList.remove("dragover");
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      handlePolygonFile(e.dataTransfer.files[0]);
    }
  });
  elPolyInput.addEventListener("change", (e) => {
    if (e.target.files && e.target.files[0]) {
      handlePolygonFile(e.target.files[0]);
    }
    elPolyInput.value = "";
  });

  function setS2DownloadProgress(pct, msg) {
    elS2DlProgressWrap.classList.remove("hidden");
    elS2DlProgressFill.style.width = `${Math.min(100, Math.max(0, pct)).toFixed(1)}%`;
    elS2DlProgressLabel.textContent = msg;
  }

  function updateSelectedScenesBtn() {
    const n = state.selectedSceneIds.size;
    const selectedScenes = state.s2Scenes.filter((s) => state.selectedSceneIds.has(s.id));
    elS2DownloadSelectedBtn.disabled = state.isDownloadingS2 || n === 0;
    if (n > 0 && state.roi && global.SentinelDownloader && global.SentinelDownloader.estimateDownloadSizeMb) {
      const est = global.SentinelDownloader.estimateDownloadSizeMb(state.roi, selectedScenes);
      elS2DownloadSelectedBtn.textContent = `Baixar e Importar Selecionadas (${n} · ~${est.downloadMb} MB)`;
    } else {
      elS2DownloadSelectedBtn.textContent =
        n > 0 ? `Baixar e Importar Selecionadas (${n})` : "Baixar e Importar Selecionadas";
    }
    const unionPct =
      global.SentinelDownloader && state.s2NSamples > 0
        ? global.SentinelDownloader.computeUnionCoveragePct(selectedScenes, state.s2NSamples)
        : n > 0
        ? Math.min(100, selectedScenes.reduce((acc, s) => Math.max(acc, s.coveragePct || 0), 0))
        : 0;

    elS2SelectedCoverageBadge.textContent = `Cobertura selecionada: ${unionPct.toFixed(1)}%`;
    elS2SelectedCoverageBadge.className =
      "s2-badge " + (unionPct >= 99 ? "good" : unionPct > 0 ? "warn" : "");

    elS2ClearSelectionBtn.classList.toggle("hidden", n === 0 || state.isDownloadingS2);

    // Atualizar marcação visual dos cartões visíveis
    elS2ScenesList.querySelectorAll(".s2-scene-card").forEach((card) => {
      const sid = card.dataset.sceneId;
      card.classList.toggle("selected", Boolean(sid && state.selectedSceneIds.has(sid)));
    });

    // Atualizar indicadores de tiles com cena selecionada
    const selectedTiles = new Set(selectedScenes.map((s) => s.mgrsTile));
    elS2TileFilters.querySelectorAll(".tile-pill[data-tile]").forEach((pill) => {
      const t = pill.dataset.tile;
      if (t === "ALL") return;
      const isCovered = selectedTiles.has(t);
      pill.classList.toggle("covered", isCovered);
      const baseLabel = pill.dataset.baseLabel || t;
      pill.textContent = isCovered ? `${baseLabel} ✓` : baseLabel;
    });
  }

  function renderCoverageBar() {
    if (!state.s2Scenes.length) {
      elS2CoverageBar.classList.add("hidden");
      return;
    }
    elS2CoverageBar.classList.remove("hidden");

    const rec = state.s2RecommendedCover;
    const allTiles = state.s2Tiles.map((t) => t.tile);

    if (rec && rec.scenes.length > 0) {
      const reqTiles = rec.requiredTiles;
      let html = "";
      if (reqTiles.length <= 1 && rec.achievedPct >= 99) {
        html = `Polígono coberto por <strong>1 tile (${escapeHtml(reqTiles[0])})</strong> (${rec.achievedPct.toFixed(1)}% da área).`;
        if (allTiles.length > 1) {
          html += ` Outros tiles adjacentes detectados: ${escapeHtml(allTiles.join(", "))}.`;
        }
      } else {
        html =
          `Polígono abrange múltiplos tiles (<strong>${escapeHtml(reqTiles.join(", "))}</strong>) — ` +
          `são necessárias <strong>${rec.scenes.length} cena(s)</strong> para cobrir <strong>${rec.achievedPct.toFixed(1)}%</strong> da área.`;
      }
      if (rec.maxAchievablePct < 99) {
        html +=
          `<span class="coverage-warn-note">Atenção: as cenas encontradas cobrem no máximo ${rec.maxAchievablePct.toFixed(1)}% do polígono. Amplie o período ou aumente a cobertura máxima de nuvens se precisar de 100%.</span>`;
      }
      elS2CoverageText.innerHTML = html;

      elS2SelectCoverBtn.disabled = false;
      elS2SelectCoverBtn.textContent =
        rec.achievedPct >= 99
          ? `Selecionar cobertura completa (${rec.scenes.length} ${rec.scenes.length === 1 ? "cena" : "cenas"})`
          : `Selecionar melhor cobertura (${rec.achievedPct.toFixed(1)}%)`;
    } else {
      elS2CoverageText.textContent = `Tiles detectados: ${allTiles.join(", ")}.`;
      elS2SelectCoverBtn.disabled = true;
    }

    // Renderizar pílulas de filtro por tile MGRS
    elS2TileFilters.innerHTML = "";
    const allPill = document.createElement("button");
    allPill.type = "button";
    allPill.className = "tile-pill" + (state.s2ActiveTile === "ALL" ? " active" : "");
    allPill.dataset.tile = "ALL";
    allPill.textContent = `Todos os tiles (${state.s2Scenes.length})`;
    allPill.addEventListener("click", () => {
      state.s2ActiveTile = "ALL";
      renderCoverageBar();
      renderSceneCards();
    });
    elS2TileFilters.appendChild(allPill);

    for (const tInfo of state.s2Tiles) {
      const pill = document.createElement("button");
      pill.type = "button";
      pill.className = "tile-pill" + (state.s2ActiveTile === tInfo.tile ? " active" : "");
      pill.dataset.tile = tInfo.tile;
      const baseLabel = `${tInfo.tile} (${tInfo.count} · até ${tInfo.maxCoveragePct.toFixed(0)}%)`;
      pill.dataset.baseLabel = baseLabel;
      pill.textContent = baseLabel;
      pill.addEventListener("click", () => {
        state.s2ActiveTile = tInfo.tile;
        renderCoverageBar();
        renderSceneCards();
      });
      elS2TileFilters.appendChild(pill);
    }

    updateSelectedScenesBtn();
  }

  async function downloadAndImportScenes(scenesToDownload) {
    if (!state.roi || !scenesToDownload || scenesToDownload.length === 0 || state.isDownloadingS2) return;
    state.isDownloadingS2 = true;
    updateSelectedScenesBtn();
    elS2SearchBtn.disabled = true;
    elS2DlStatus.classList.remove("hidden");
    elS2DlStatus.className = "status-box info";
    elS2DlStatus.textContent = `Iniciando download de ${scenesToDownload.length} cena(s) Sentinel-2 L2A...`;

    const allButtons = elS2ScenesList.querySelectorAll(".s2-dl-btn");
    allButtons.forEach((b) => (b.disabled = true));

    const clipToPolygon = elS2ClipPoly.checked;
    let okCount = 0;
    let importedFilesCount = 0;
    const errors = [];

    try {
      for (let idx = 0; idx < scenesToDownload.length; idx++) {
        const scene = scenesToDownload[idx];
        const basePct = (100 * idx) / scenesToDownload.length;
        const spanPct = 100 / scenesToDownload.length;

        try {
          await global.SentinelDownloader.downloadSceneAsGeoTiff(
            scene,
            state.roi,
            {
              clipToPolygon,
              ensureProjDef,
              onBlockReady: (blockRes) => {
                triggerBlobDownload(blockRes.blob, blockRes.fileName);
                addLoadedFile(blockRes.file, "sentinel", blockRes.blob);
                importedFilesCount++;
              },
            },
            (frac, msg) => {
              setS2DownloadProgress(
                basePct + spanPct * frac,
                `[${idx + 1}/${scenesToDownload.length}] ${scene.dateStr} (${scene.mgrsTile}): ${msg}`
              );
            }
          );

          okCount++;
        } catch (err) {
          errors.push(`${scene.dateStr} (${scene.mgrsTile}): ${err.message || err}`);
        }
      }

      if (okCount > 0 && errors.length === 0) {
        setS2DownloadProgress(100, "Download e importação concluídos!");
        elS2DlStatus.className = "status-box ok";
        const filesNote =
          importedFilesCount > okCount
            ? ` (${importedFilesCount} blocos GeoTIFF gerados automaticamente para não exceder a memória)`
            : "";
        elS2DlStatus.textContent =
          okCount === 1
            ? `Cena salva no seu computador e importada automaticamente!${filesNote} Selecione o modelo e clique em Gerar Bordas.`
            : `${okCount} cenas salvas no seu computador e importadas automaticamente!${filesNote} Selecione o modelo e clique em Gerar Bordas.`;
        elRunStatus.className = "status-box ok";
        elRunStatus.textContent = `${state.files.length} imagem(ns) pronta(s) na fila. Escolha o modelo e clique em Gerar Bordas.`;
      } else if (okCount > 0) {
        elS2DlStatus.className = "status-box warn";
        elS2DlStatus.textContent = `${okCount} cena(s) (${importedFilesCount} arquivo(s)) importada(s), mas houve erro em ${errors.length}: ${errors.join(" | ")}`;
      } else {
        elS2DlStatus.className = "status-box err";
        elS2DlStatus.textContent = `Falha no download: ${errors.join(" | ")}`;
        elS2DlProgressWrap.classList.add("hidden");
      }
    } finally {
      state.isDownloadingS2 = false;
      elS2SearchBtn.disabled = !state.roi;
      allButtons.forEach((b) => (b.disabled = false));
      updateSelectedScenesBtn();
    }
  }

  function getVisibleScenes() {
    const MAX_CARDS = 48;
    const isSel = (s) => state.selectedSceneIds.has(s.id);

    if (state.s2ActiveTile !== "ALL") {
      const ofTile = state.s2Scenes.filter((s) => s.mgrsTile === state.s2ActiveTile);
      const selected = ofTile.filter(isSel);
      const others = ofTile.filter((s) => !isSel(s));
      const combined = [...selected, ...others];
      return {
        list: combined.slice(0, MAX_CARDS),
        truncatedCount: Math.max(0, combined.length - MAX_CARDS),
      };
    }

    const pickedIds = new Set();
    const list = [];

    // 1. Cenas atualmente selecionadas aparecem primeiro
    for (const s of state.s2Scenes) {
      if (isSel(s) && list.length < MAX_CARDS) {
        list.push(s);
        pickedIds.add(s.id);
      }
    }

    // 2. Intercalar até 8 melhores cenas de cada tile para garantir visibilidade de todos os tiles
    const perTileBuckets = state.s2Tiles.map((t) =>
      state.s2Scenes.filter((s) => s.mgrsTile === t.tile && !pickedIds.has(s.id)).slice(0, 8)
    );
    let round = 0;
    while (list.length < MAX_CARDS) {
      let addedAny = false;
      for (const bucket of perTileBuckets) {
        if (round < bucket.length && list.length < MAX_CARDS) {
          list.push(bucket[round]);
          pickedIds.add(bucket[round].id);
          addedAny = true;
        }
      }
      if (!addedAny) break;
      round++;
    }

    // 3. Preencher vagas restantes até MAX_CARDS se ainda houver cenas
    if (list.length < MAX_CARDS) {
      for (const s of state.s2Scenes) {
        if (!pickedIds.has(s.id) && list.length < MAX_CARDS) {
          list.push(s);
          pickedIds.add(s.id);
        }
      }
    }

    return {
      list,
      truncatedCount: Math.max(0, state.s2Scenes.length - list.length),
    };
  }

  function renderSceneCards() {
    elS2ScenesList.innerHTML = "";
    const tileLabel =
      state.s2ActiveTile === "ALL"
        ? `${state.s2Tiles.length} tile(s) MGRS`
        : `tile ${state.s2ActiveTile}`;
    elS2ScenesCount.textContent = `${state.s2Scenes.length} cena(s) encontrada(s) em ${tileLabel} — ordenadas por menor cobertura de nuvens`;

    const { list: visibleScenes, truncatedCount } = getVisibleScenes();

    for (const scene of visibleScenes) {
      const card = document.createElement("article");
      card.className = "s2-scene-card" + (state.selectedSceneIds.has(scene.id) ? " selected" : "");
      card.dataset.sceneId = scene.id;

      const thumbWrap = document.createElement("div");
      thumbWrap.className = "s2-thumb-wrap";

      if (scene.thumbnailUrl) {
        const img = document.createElement("img");
        img.className = "s2-thumb";
        img.src = scene.thumbnailUrl;
        img.alt = `Prévia ${scene.dateStr} ${scene.mgrsTile}`;
        img.loading = "lazy";
        img.onerror = () => {
          img.remove();
          const fb = document.createElement("div");
          fb.className = "s2-thumb-fallback";
          fb.textContent = `Sentinel-2 · ${scene.mgrsTile}`;
          thumbWrap.appendChild(fb);
        };
        thumbWrap.appendChild(img);
      } else {
        const fb = document.createElement("div");
        fb.className = "s2-thumb-fallback";
        fb.textContent = `Sentinel-2 · ${scene.mgrsTile}`;
        thumbWrap.appendChild(fb);
      }

      const checkLabel = document.createElement("label");
      checkLabel.className = "s2-check-label";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = state.selectedSceneIds.has(scene.id);
      cb.addEventListener("change", () => {
        if (cb.checked) state.selectedSceneIds.add(scene.id);
        else state.selectedSceneIds.delete(scene.id);
        updateSelectedScenesBtn();
      });
      const cbTxt = document.createElement("span");
      cbTxt.textContent = "Selecionar";
      checkLabel.appendChild(cb);
      checkLabel.appendChild(cbTxt);
      thumbWrap.appendChild(checkLabel);

      const meta = document.createElement("div");
      meta.className = "s2-meta";

      const dateRow = document.createElement("div");
      dateRow.className = "s2-date-row";
      const dateSpan = document.createElement("span");
      dateSpan.textContent = scene.dateStr;
      const tileSpan = document.createElement("span");
      tileSpan.className = "s2-tile";
      tileSpan.textContent = `${scene.platform} · ${scene.mgrsTile}`;
      dateRow.appendChild(dateSpan);
      dateRow.appendChild(tileSpan);

      const badges = document.createElement("div");
      badges.className = "s2-badges";

      const cloudBadge = document.createElement("span");
      cloudBadge.className =
        "s2-badge " + (scene.cloudCover <= 10 ? "good" : scene.cloudCover > 30 ? "warn" : "");
      cloudBadge.textContent = `Nuvens: ${scene.cloudCover.toFixed(1)}%`;

      const covBadge = document.createElement("span");
      covBadge.className = "s2-badge " + (scene.coveragePct >= 95 ? "good" : "warn");
      covBadge.textContent = `Cobertura: ${scene.coveragePct.toFixed(0)}%`;

      badges.appendChild(cloudBadge);
      badges.appendChild(covBadge);

      const dlBtn = document.createElement("button");
      dlBtn.type = "button";
      dlBtn.className = "s2-dl-btn";
      dlBtn.textContent = "Baixar e Importar (.tif)";
      dlBtn.disabled = state.isDownloadingS2;
      dlBtn.addEventListener("click", () => downloadAndImportScenes([scene]));

      meta.appendChild(dateRow);
      meta.appendChild(badges);
      meta.appendChild(dlBtn);

      card.appendChild(thumbWrap);
      card.appendChild(meta);
      elS2ScenesList.appendChild(card);
    }

    if (truncatedCount > 0) {
      const note = document.createElement("div");
      note.className = "scenes-trunc-note";
      note.textContent =
        state.s2ActiveTile === "ALL"
          ? `Exibindo ${visibleScenes.length} cenas (priorizando cobertura de cada tile). Clique em um tile específico acima para ver mais ${truncatedCount} cena(s).`
          : `Exibindo as ${visibleScenes.length} cenas com menor nebulosidade deste tile (${truncatedCount} ocultas).`;
      elS2ScenesList.appendChild(note);
    }

    updateSelectedScenesBtn();
  }

  elS2SelectCoverBtn.addEventListener("click", () => {
    if (!state.s2RecommendedCover || !state.s2RecommendedCover.sceneIds.length) return;
    state.selectedSceneIds = new Set(state.s2RecommendedCover.sceneIds);
    state.s2ActiveTile = "ALL";
    renderCoverageBar();
    renderSceneCards();
  });

  elS2ClearSelectionBtn.addEventListener("click", () => {
    state.selectedSceneIds.clear();
    renderCoverageBar();
    renderSceneCards();
  });

  elS2SearchBtn.addEventListener("click", async () => {
    if (!state.roi || !global.SentinelDownloader) return;
    elS2SearchBtn.disabled = true;
    elS2SearchStatus.classList.remove("hidden");
    elS2SearchStatus.className = "status-box info";
    elS2SearchStatus.textContent = "Consultando catálogo Sentinel-2 L2A e analisando tiles sobre o polígono...";
    elS2DlStatus.classList.add("hidden");
    elS2DlProgressWrap.classList.add("hidden");

    try {
      const result = await global.SentinelDownloader.searchSentinel2Scenes({
        roi: state.roi,
        bbox: state.roi.bbox,
        startDate: elS2DateStart.value,
        endDate: elS2DateEnd.value,
        maxCloud: parseFloat(elS2MaxCloud.value),
      });

      state.s2Scenes = result.scenes || [];
      state.s2Tiles = result.tiles || [];
      state.s2NSamples = result.nSamples || 0;
      state.s2RecommendedCover = result.recommendedCover || null;
      state.s2ActiveTile = "ALL";
      state.selectedSceneIds.clear();

      if (state.s2Scenes.length === 0) {
        elS2ScenesCard.classList.add("hidden");
        elS2CoverageBar.classList.add("hidden");
        elS2SearchStatus.className = "status-box warn";
        elS2SearchStatus.textContent =
          "Nenhuma cena Sentinel-2 L2A encontrada sobre o polígono com esses filtros. Tente ampliar o período ou aumentar a cobertura máxima de nuvens.";
      } else {
        elS2SearchStatus.className = "status-box ok";
        elS2SearchStatus.textContent = `${state.s2Scenes.length} cena(s) encontrada(s) em ${state.s2Tiles.length} tile(s) MGRS. Use o painel abaixo para baixar uma cena ou selecionar a cobertura completa.`;
        elS2ScenesCard.classList.remove("hidden");
        renderCoverageBar();
        renderSceneCards();
      }
    } catch (err) {
      elS2SearchStatus.className = "status-box err";
      elS2SearchStatus.textContent = err.message || String(err);
    } finally {
      elS2SearchBtn.disabled = !state.roi || state.isDownloadingS2;
    }
  });

  elS2DownloadSelectedBtn.addEventListener("click", () => {
    const selected = state.s2Scenes.filter((s) => state.selectedSceneIds.has(s.id));
    downloadAndImportScenes(selected);
  });

  async function getOrCreateSession(modelKey) {
    if (state.customOnnx) {
      if (!state.sessions["custom"]) {
        state.sessions["custom"] = await ort.InferenceSession.create(state.customOnnx.buffer, {
          executionProviders: ["wasm"],
        });
      }
      return state.sessions["custom"];
    }
    if (!state.sessions[modelKey]) {
      const url = MODEL_FILES[modelKey];
      const resp = await fetch(url);
      if (!resp.ok) {
        throw new Error(`Não foi possível baixar '${url}' (HTTP ${resp.status}). Gere o arquivo pelo Notebook 11 ou carregue um .onnx local.`);
      }
      const buf = await resp.arrayBuffer();
      state.sessions[modelKey] = await ort.InferenceSession.create(buf, {
        executionProviders: ["wasm"],
      });
    }
    return state.sessions[modelKey];
  }

  function setProgress(pct, msg) {
    elProgressWrap.classList.remove("hidden");
    elProgressFill.style.width = `${Math.min(100, Math.max(0, pct)).toFixed(1)}%`;
    elProgressLabel.textContent = msg;
  }

  async function readGeoTiffSwir6(file) {
    const buf = await file.arrayBuffer();
    const tiff = await GeoTIFF.fromArrayBuffer(buf);
    const image = await tiff.getImage();
    const width = image.getWidth();
    const height = image.getHeight();
    const nBands = image.getSamplesPerPixel();
    const gdalXml = image.fileDirectory ? image.fileDirectory.GDAL_METADATA : null;
    const descs = parseGdalDescriptions(gdalXml, nBands);
    const { indices, message: bandMsg } = resolveSwir6BandIndices(nBands, descs);

    const pool =
      global.SentinelDownloader && global.SentinelDownloader.getGeoTiffPool
        ? global.SentinelDownloader.getGeoTiffPool()
        : null;
    const bandArrays = await image.readRasters({
      samples: indices,
      interleave: false,
      ...(pool ? { pool } : {}),
    });
    const gdalNoData = parseGdalNoData(image);
    const { hwc, nodata, scaleLabel } = normalizeReflectance(bandArrays, width, height, gdalNoData);
    const gt = extractGeoTransform(image);
    const gk = image.getGeoKeys() || {};
    const srcEpsg = gk.ProjectedCSTypeGeoKey && gk.ProjectedCSTypeGeoKey !== 32767
      ? gk.ProjectedCSTypeGeoKey
      : (gk.GeographicTypeGeoKey || 4326);

    return { width, height, hwc, nodata, gt, srcEpsg, bandMsg, scaleLabel };
  }

  elRunBtn.addEventListener("click", async () => {
    if (state.files.length === 0) return;
    elRunBtn.disabled = true;
    elDownloadWrap.classList.add("hidden");
    elGallery.innerHTML = "";
    elTableBody.innerHTML = "";
    elTableWrap.classList.add("hidden");
    state.lastZipBlob = null;

    const modelKey = elModelSelect.value;
    const stride = parseInt(elSpeedMode.value, 10) || 48;
    const filterMode = elFilterMode.value;
    const minAreaHa = parseFloat(elMinArea.value);
    const minAreaPx = Math.max(1, Math.round(minAreaHa * 100));
    const minRelFrac = filterMode === "reservatorio_principal" ? 0.1 : 0.0;
    const threshold = parseFloat(elProbThresh.value);

    try {
      elRunStatus.className = "status-box info";
      elRunStatus.textContent = `Carregando modelo ${MODEL_LABELS[modelKey]}...`;
      setProgress(2, "Inicializando sessão ONNX WebAssembly (CPU)...");
      const session = await getOrCreateSession(modelKey);
      elRunStatus.textContent = `Executando ${MODEL_LABELS[modelKey]} via WebAssembly (CPU · passo ${stride} px)...`;

      const zip = new JSZip();
      const summaryRows = [];

      for (let idx = 0; idx < state.files.length; idx++) {
        const item = state.files[idx];
        const file = item.file;
        const stem = file.name.replace(/\.(tif|tiff)$/i, "");
        const t0 = performance.now();
        const basePct = 5 + (90 * idx) / state.files.length;
        const spanPct = 90 / state.files.length;

        try {
          setProgress(basePct, `[${idx + 1}/${state.files.length}] Lendo ${file.name}...`);
          const { width, height, hwc, nodata, gt, srcEpsg, bandMsg, scaleLabel } =
            await readGeoTiffSwir6(file);

          const prob = await predictSceneChunked(
            session,
            hwc,
            nodata,
            width,
            height,
            (frac, info) => {
              const skipTxt = info && info.skippedPct > 0 ? ` · ${info.skippedPct}% vazios ignorados` : "";
              setProgress(
                basePct + spanPct * (0.1 + 0.8 * frac),
                `[${idx + 1}/${state.files.length}] ${file.name} — ${Math.round(frac * 100)}% [WebAssembly (CPU)${skipTxt}]`
              );
            },
            { stride, chunkPatches: 16 }
          );

          let mask = new Uint8Array(width * height);
          for (let i = 0; i < mask.length; i++) {
            mask[i] = prob[i] > threshold ? 1 : 0;
          }
          mask = applyCloseOpen3x3(mask, width, height);
          for (let i = 0; i < mask.length; i++) {
            if (nodata[i]) mask[i] = 0;
          }
          mask = filterConnectedComponents(mask, width, height, minAreaPx, minRelFrac);

          const polygonsPx = vectorizeMaskToPolygons(mask, width, height);

          const vec = buildGeoJsonAndMetrics(polygonsPx, gt, srcEpsg, stem, modelKey);
          const elapsed = Number(((performance.now() - t0) / 1000).toFixed(2));
          const status = vec.nPoligonos > 0 ? "OK" : "SEM_AGUA";
          const geojsonName = vec.nPoligonos > 0 ? `${stem}_borda.geojson` : "";

          if (vec.nPoligonos > 0) {
            zip.file(geojsonName, JSON.stringify(vec.geojson, null, 2));
          }

          // Prévia visual
          const canvas = renderPreviewToCanvas(hwc, nodata, mask, width, height);
          const card = document.createElement("div");
          card.className = "preview-item";
          card.appendChild(canvas);
          const cap = document.createElement("div");
          cap.className = "preview-caption";
          cap.textContent = `${file.name} | Área: ${vec.areaKm2.toFixed(3)} km² | Perím.: ${vec.perimetroKm.toFixed(2)} km | ${status}`;
          card.appendChild(cap);
          elGallery.appendChild(card);

          summaryRows.push({
            arquivo: file.name,
            status,
            modelo: modelKey,
            largura_px: width,
            altura_px: height,
            n_poligonos: vec.nPoligonos,
            area_m2: vec.areaM2,
            area_km2: vec.areaKm2,
            perimetro_m: vec.perimetroM,
            perimetro_km: vec.perimetroKm,
            utm_epsg: vec.utmEpsg,
            tempo_s: elapsed,
            geojson_saida: geojsonName,
            observacao: `${bandMsg} (${scaleLabel})`,
          });
        } catch (fileErr) {
          const elapsed = Number(((performance.now() - t0) / 1000).toFixed(2));
          summaryRows.push({
            arquivo: file.name,
            status: `ERRO: ${fileErr.message || fileErr}`,
            modelo: modelKey,
            largura_px: "",
            altura_px: "",
            n_poligonos: 0,
            area_m2: 0,
            area_km2: 0,
            perimetro_m: 0,
            perimetro_km: 0,
            utm_epsg: "",
            tempo_s: elapsed,
            geojson_saida: "",
            observacao: "",
          });
        }
      }

      zip.file("resumo_bordas.csv", toCsvString(summaryRows));
      setProgress(98, "Compactando resultados (.zip)...");
      state.lastZipBlob = await zip.generateAsync({ type: "blob" });

      for (const r of summaryRows) {
        const tr = document.createElement("tr");
        tr.innerHTML = `
          <td>${escapeHtml(r.arquivo)}</td>
          <td>${escapeHtml(r.status)}</td>
          <td>${escapeHtml(r.n_poligonos)}</td>
          <td>${typeof r.area_km2 === "number" ? r.area_km2.toFixed(4) : ""}</td>
          <td>${typeof r.perimetro_km === "number" ? r.perimetro_km.toFixed(3) : ""}</td>
          <td>${escapeHtml(r.utm_epsg)}</td>
          <td>${escapeHtml(r.tempo_s)}</td>
          <td>${escapeHtml(r.geojson_saida || "—")}</td>
        `;
        elTableBody.appendChild(tr);
      }

      const nOk = summaryRows.filter((r) => r.status === "OK").length;
      const nErr = summaryRows.filter((r) => String(r.status).startsWith("ERRO")).length;
      elRunStatus.className = nErr > 0 && nOk === 0 ? "status-box err" : "status-box ok";
      elRunStatus.textContent = `Processamento concluído: ${summaryRows.length} imagem(ns) avaliada(s) — ${nOk} com bordas extraídas, ${nErr} com erro.`;
      elTableWrap.classList.remove("hidden");
      elDownloadWrap.classList.remove("hidden");
      setProgress(100, "Concluído!");
    } catch (err) {
      elRunStatus.className = "status-box err";
      elRunStatus.textContent = `Erro: ${err.message || err}`;
      elProgressWrap.classList.add("hidden");
    } finally {
      elRunBtn.disabled = state.files.length === 0;
    }
  });

  elDownloadBtn.addEventListener("click", () => {
    if (!state.lastZipBlob) return;
    triggerBlobDownload(state.lastZipBlob, "bordas_sentinel2_resultados.zip");
  });

  refreshModelAvailability();
})(typeof window !== "undefined" ? window : globalThis);
