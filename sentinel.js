/* Busca e Download Direto de Cenas Sentinel-2 L2A (STAC Element84 + AWS COGs) — 100% no navegador */
(function (global) {
  "use strict";

  const STAC_SEARCH_URL = "https://earth-search.aws.element84.com/v1/search";
  const DEFAULT_BAND_NAMES = ["B4", "B3", "B2", "B8", "B11", "B12"];
  const REQUIRED_ASSETS = ["red", "green", "blue", "nir", "swir16", "swir22"];
  // Blocos HTTP Range de 1 MB (reduz ~16x o número de requisições por tile COG 1024x1024) e cache ampliado
  const COG_SOURCE_OPTS = { blockSize: 1048576, cacheSize: 250 };

  let sharedDecoderPool = undefined;
  function getGeoTiffPool() {
    if (sharedDecoderPool !== undefined) return sharedDecoderPool;
    try {
      if (typeof GeoTIFF !== "undefined" && typeof GeoTIFF.Pool === "function") {
        const hw =
          typeof navigator !== "undefined" && Number(navigator.hardwareConcurrency) > 0
            ? Number(navigator.hardwareConcurrency)
            : 4;
        sharedDecoderPool = new GeoTIFF.Pool(Math.max(2, Math.min(6, hw)));
        return sharedDecoderPool;
      }
    } catch (_) {
      // Fallback silencioso para descompressão na thread principal
    }
    sharedDecoderPool = null;
    return null;
  }

  function estimateDownloadSizeMb(roi, scenes = null) {
    if (!roi || !roi.estWidthPx || !roi.estHeightPx) {
      return { downloadMb: 0, tiffMb: 0 };
    }
    const bboxPixels = roi.estWidthPx * roi.estHeightPx;
    // COGs deflate (4 bandas 10m + 2 bandas 20m = 4.5 canais equivalentes 10m, ~1.4 B/px comprimido + folga de blocos COG)
    const bytesCompressedPerPx = 7.0;
    const bytesTiffPerPx = 12.0; // 6 bandas Uint16 descompactadas

    let factor = 1.0;
    if (Array.isArray(scenes) && scenes.length > 0) {
      let sumCov = 0;
      for (const s of scenes) {
        sumCov += Math.max(0.15, Math.min(1.0, Number(s.coveragePct || 100) / 100));
      }
      factor = Math.max(0.2, sumCov);
    }

    return {
      downloadMb: Math.max(1, Math.round((bboxPixels * bytesCompressedPerPx * factor) / 1e6)),
      tiffMb: Math.max(1, Math.round((bboxPixels * bytesTiffPerPx * factor) / 1e6)),
    };
  }

  function sanitizeStem(name) {
    const base = String(name || "poligono")
      .replace(/\.[^.]+$/, "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/[^a-zA-Z0-9_-]+/g, "_")
      .replace(/^_+|_+$/g, "");
    return base || "area_estudo";
  }

  function closeRing(coords) {
    if (!Array.isArray(coords) || coords.length < 3) return null;
    const ring = coords.map((pt) => [Number(pt[0]), Number(pt[1])]).filter(
      (pt) => Number.isFinite(pt[0]) && Number.isFinite(pt[1])
    );
    if (ring.length < 3) return null;
    const first = ring[0];
    const last = ring[ring.length - 1];
    if (first[0] !== last[0] || first[1] !== last[1]) {
      ring.push([first[0], first[1]]);
    }
    return ring.length >= 4 ? ring : null;
  }

  function parseKmlCoordinatesText(text) {
    if (!text) return [];
    const tokens = String(text).trim().split(/\s+/).filter(Boolean);
    const pts = [];
    for (const tok of tokens) {
      const parts = tok.split(",");
      if (parts.length < 2) continue;
      const lon = Number(parts[0]);
      const lat = Number(parts[1]);
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        pts.push([lon, lat]);
      }
    }
    return pts;
  }

  function getElementsByLocalName(root, localName) {
    const all = root.getElementsByTagName("*");
    const out = [];
    const target = localName.toLowerCase();
    for (let i = 0; i < all.length; i++) {
      const el = all[i];
      const ln = (el.localName || el.nodeName.split(":").pop() || "").toLowerCase();
      if (ln === target) out.push(el);
    }
    return out;
  }

  function parseKmlText(kmlText) {
    const parser = new DOMParser();
    const doc = parser.parseFromString(kmlText, "application/xml");
    const parseErr = doc.getElementsByTagName("parsererror");
    if (parseErr && parseErr.length > 0) {
      throw new Error("O arquivo KML não é um XML válido.");
    }

    const polygons = [];
    const polyNodes = getElementsByLocalName(doc, "Polygon");
    for (const polyEl of polyNodes) {
      const outerNodes = getElementsByLocalName(polyEl, "outerBoundaryIs");
      if (outerNodes.length === 0) continue;
      const outerCoordNodes = getElementsByLocalName(outerNodes[0], "coordinates");
      if (outerCoordNodes.length === 0) continue;
      const outer = closeRing(parseKmlCoordinatesText(outerCoordNodes[0].textContent));
      if (!outer) continue;

      const holes = [];
      const innerNodes = getElementsByLocalName(polyEl, "innerBoundaryIs");
      for (const innerEl of innerNodes) {
        const innerCoordNodes = getElementsByLocalName(innerEl, "coordinates");
        for (const cNode of innerCoordNodes) {
          const hole = closeRing(parseKmlCoordinatesText(cNode.textContent));
          if (hole) holes.push(hole);
        }
      }
      polygons.push({ outer, holes });
    }

    // Fallback para arquivos KML que usam <LinearRing> ou <LineString> fechado sem <Polygon>
    if (polygons.length === 0) {
      for (const tag of ["LinearRing", "LineString"]) {
        const nodes = getElementsByLocalName(doc, tag);
        for (const n of nodes) {
          const cNodes = getElementsByLocalName(n, "coordinates");
          for (const cNode of cNodes) {
            const pts = parseKmlCoordinatesText(cNode.textContent);
            if (pts.length >= 4) {
              const ring = closeRing(pts);
              if (ring) polygons.push({ outer: ring, holes: [] });
            }
          }
        }
        if (polygons.length > 0) break;
      }
    }

    return polygons;
  }

  function extractGeoJsonPolygons(geom, outPolygons) {
    if (!geom || !geom.type) return;
    if (geom.type === "FeatureCollection" && Array.isArray(geom.features)) {
      for (const f of geom.features) extractGeoJsonPolygons(f, outPolygons);
    } else if (geom.type === "Feature") {
      extractGeoJsonPolygons(geom.geometry, outPolygons);
    } else if (geom.type === "GeometryCollection" && Array.isArray(geom.geometries)) {
      for (const g of geom.geometries) extractGeoJsonPolygons(g, outPolygons);
    } else if (geom.type === "Polygon" && Array.isArray(geom.coordinates)) {
      const outer = closeRing(geom.coordinates[0]);
      if (!outer) return;
      const holes = [];
      for (let i = 1; i < geom.coordinates.length; i++) {
        const h = closeRing(geom.coordinates[i]);
        if (h) holes.push(h);
      }
      outPolygons.push({ outer, holes });
    } else if (geom.type === "MultiPolygon" && Array.isArray(geom.coordinates)) {
      for (const rings of geom.coordinates) {
        if (!Array.isArray(rings) || rings.length === 0) continue;
        const outer = closeRing(rings[0]);
        if (!outer) continue;
        const holes = [];
        for (let i = 1; i < rings.length; i++) {
          const h = closeRing(rings[i]);
          if (h) holes.push(h);
        }
        outPolygons.push({ outer, holes });
      }
    }
  }

  function summarizeRoi(polygons, fileName) {
    if (!polygons || polygons.length === 0) {
      throw new Error(
        "Nenhum polígono válido encontrado no arquivo. Envie um .kml, .kmz ou .geojson contendo pelo menos um polígono."
      );
    }

    let minLon = Infinity;
    let minLat = Infinity;
    let maxLon = -Infinity;
    let maxLat = -Infinity;

    for (const poly of polygons) {
      for (const [lon, lat] of poly.outer) {
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }

    if (!Number.isFinite(minLon) || minLon < -180 || maxLon > 180 || minLat < -90 || maxLat > 90) {
      throw new Error("Coordenadas do polígono estão fora dos limites geográficos WGS84 (longitude/latitude).");
    }

    const midLatRad = (((minLat + maxLat) * 0.5) * Math.PI) / 180.0;
    const kmPerDegLat = 111.32;
    const kmPerDegLon = 111.32 * Math.max(0.05, Math.cos(midLatRad));
    const approxWidthKm = Math.max(0.01, (maxLon - minLon) * kmPerDegLon);
    const approxHeightKm = Math.max(0.01, (maxLat - minLat) * kmPerDegLat);

    let areaKm2 = 0;
    const ringAreaKm2 = (ring) => {
      let s = 0;
      for (let i = 0; i < ring.length - 1; i++) {
        const x1 = ring[i][0] * kmPerDegLon;
        const y1 = ring[i][1] * kmPerDegLat;
        const x2 = ring[i + 1][0] * kmPerDegLon;
        const y2 = ring[i + 1][1] * kmPerDegLat;
        s += x1 * y2 - x2 * y1;
      }
      return Math.abs(0.5 * s);
    };
    for (const poly of polygons) {
      let a = ringAreaKm2(poly.outer);
      for (const h of poly.holes) a = Math.max(0, a - ringAreaKm2(h));
      areaKm2 += a;
    }

    return {
      name: sanitizeStem(fileName),
      fileName: fileName || "poligono",
      polygons,
      bbox: [minLon, minLat, maxLon, maxLat],
      approxWidthKm: Number(approxWidthKm.toFixed(2)),
      approxHeightKm: Number(approxHeightKm.toFixed(2)),
      approxAreaKm2: Number(areaKm2.toFixed(3)),
      estWidthPx: Math.max(1, Math.round((approxWidthKm * 1000) / 10)),
      estHeightPx: Math.max(1, Math.round((approxHeightKm * 1000) / 10)),
    };
  }

  async function parsePolygonFile(file) {
    if (!file) throw new Error("Nenhum arquivo selecionado.");
    const lower = file.name.toLowerCase();
    let polygons = [];

    if (lower.endsWith(".kmz")) {
      if (typeof JSZip === "undefined") {
        throw new Error("JSZip não está carregado para ler arquivos .kmz.");
      }
      const buf = await file.arrayBuffer();
      const zip = await JSZip.loadAsync(buf);
      const kmlName = Object.keys(zip.files).find(
        (n) => n.toLowerCase().endsWith(".kml") && !zip.files[n].dir
      );
      if (!kmlName) {
        throw new Error("O arquivo .kmz não contém nenhum arquivo .kml interno.");
      }
      const kmlText = await zip.files[kmlName].async("string");
      polygons = parseKmlText(kmlText);
    } else if (lower.endsWith(".kml")) {
      const kmlText = await file.text();
      polygons = parseKmlText(kmlText);
    } else if (lower.endsWith(".geojson") || lower.endsWith(".json")) {
      const jsonText = await file.text();
      let parsed;
      try {
        parsed = JSON.parse(jsonText);
      } catch (_) {
        throw new Error("O arquivo GeoJSON não possui formatação JSON válida.");
      }
      extractGeoJsonPolygons(parsed, polygons);
    } else {
      throw new Error("Formato não suportado. Utilize .kml, .kmz ou .geojson.");
    }

    return summarizeRoi(polygons, file.name);
  }

  function pointInRingWgs(pt, ring) {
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

  function pointInPolygonsWgs(pt, polygons) {
    if (!Array.isArray(polygons)) return false;
    for (const poly of polygons) {
      if (!poly || !poly.outer) continue;
      if (pointInRingWgs(pt, poly.outer)) {
        let inHole = false;
        if (Array.isArray(poly.holes)) {
          for (const h of poly.holes) {
            if (pointInRingWgs(pt, h)) {
              inHole = true;
              break;
            }
          }
        }
        if (!inHole) return true;
      }
    }
    return false;
  }

  function buildRoiSamplePoints(roi, gridRes = 44) {
    const bbox = roi.bbox;
    const minLon = bbox[0];
    const minLat = bbox[1];
    const maxLon = bbox[2];
    const maxLat = bbox[3];
    const dLon = maxLon - minLon;
    const dLat = maxLat - minLat;

    const pts = [];
    for (let r = 0; r < gridRes; r++) {
      const lat = minLat + ((r + 0.5) / gridRes) * dLat;
      for (let c = 0; c < gridRes; c++) {
        const lon = minLon + ((c + 0.5) / gridRes) * dLon;
        const pt = [lon, lat];
        if (pointInPolygonsWgs(pt, roi.polygons)) {
          pts.push(pt);
        }
      }
    }

    // Fallback para polígonos muito estreitos ou alongados com poucos pontos de grade internos
    if (pts.length < 16 && Array.isArray(roi.polygons)) {
      for (const poly of roi.polygons) {
        const ring = poly.outer || [];
        const step = Math.max(1, Math.floor(ring.length / 24));
        for (let i = 0; i < ring.length - 1; i += step) {
          pts.push([ring[i][0], ring[i][1]]);
          pts.push([
            (ring[i][0] + ring[i + 1][0]) * 0.5,
            (ring[i][1] + ring[i + 1][1]) * 0.5,
          ]);
        }
      }
    }

    if (pts.length === 0) {
      pts.push([(minLon + maxLon) * 0.5, (minLat + maxLat) * 0.5]);
    }
    return pts;
  }

  function extractFootprintPolygons(geometry) {
    const polys = [];
    if (!geometry || !geometry.type || !Array.isArray(geometry.coordinates)) return polys;
    if (geometry.type === "Polygon") {
      const outer = closeRing(geometry.coordinates[0]);
      if (outer) {
        const holes = [];
        for (let i = 1; i < geometry.coordinates.length; i++) {
          const h = closeRing(geometry.coordinates[i]);
          if (h) holes.push(h);
        }
        polys.push({ outer, holes });
      }
    } else if (geometry.type === "MultiPolygon") {
      for (const rings of geometry.coordinates) {
        if (!Array.isArray(rings) || rings.length === 0) continue;
        const outer = closeRing(rings[0]);
        if (!outer) continue;
        const holes = [];
        for (let i = 1; i < rings.length; i++) {
          const h = closeRing(rings[i]);
          if (h) holes.push(h);
        }
        polys.push({ outer, holes });
      }
    }
    return polys;
  }

  function computeSceneCoverageMask(samplePoints, footprintPolygons, featBbox) {
    const n = samplePoints.length;
    const mask = new Uint8Array(n);
    if (n === 0) return { mask, count: 0, pct: 0 };

    const hasBbox = Array.isArray(featBbox) && featBbox.length >= 4;
    const hasFootprint = Array.isArray(footprintPolygons) && footprintPolygons.length > 0;
    let count = 0;

    for (let i = 0; i < n; i++) {
      const pt = samplePoints[i];
      if (hasBbox && (pt[0] < featBbox[0] || pt[0] > featBbox[2] || pt[1] < featBbox[1] || pt[1] > featBbox[3])) {
        continue;
      }
      if (!hasFootprint || pointInPolygonsWgs(pt, footprintPolygons)) {
        mask[i] = 1;
        count++;
      }
    }

    const pct = Number(((count / n) * 100).toFixed(1));
    return { mask, count, pct };
  }

  function computeUnionCoveragePct(scenes, nSamples) {
    if (!Array.isArray(scenes) || scenes.length === 0 || !nSamples) return 0;
    const union = new Uint8Array(nSamples);
    let covered = 0;
    for (const s of scenes) {
      if (!s || !s.coverageMask) continue;
      const m = s.coverageMask;
      const len = Math.min(nSamples, m.length);
      for (let i = 0; i < len; i++) {
        if (m[i] && !union[i]) {
          union[i] = 1;
          covered++;
        }
      }
    }
    return Number(((covered / nSamples) * 100).toFixed(1));
  }

  function daysBetweenDates(d1, d2) {
    const t1 = Date.parse(d1);
    const t2 = Date.parse(d2);
    if (!Number.isFinite(t1) || !Number.isFinite(t2)) return 0;
    return Math.abs(t1 - t2) / 86400000;
  }

  function computeMinimumCover(scenes, nSamples) {
    if (!Array.isArray(scenes) || scenes.length === 0 || !nSamples) {
      return {
        sceneIds: [],
        scenes: [],
        achievedPct: 0,
        maxAchievablePct: 0,
        requiredTiles: [],
      };
    }

    const maxMask = new Uint8Array(nSamples);
    let maxCovered = 0;
    for (const s of scenes) {
      if (!s.coverageMask) continue;
      for (let i = 0; i < nSamples; i++) {
        if (s.coverageMask[i] && !maxMask[i]) {
          maxMask[i] = 1;
          maxCovered++;
        }
      }
    }
    const maxAchievablePct = Number(((maxCovered / nSamples) * 100).toFixed(1));

    const covered = new Uint8Array(nSamples);
    let coveredCount = 0;
    const selected = [];
    const usedIds = new Set();

    while (coveredCount < maxCovered) {
      let bestGain = 0;
      const gains = new Array(scenes.length);

      for (let idx = 0; idx < scenes.length; idx++) {
        const s = scenes[idx];
        if (usedIds.has(s.id) || !s.coverageMask) {
          gains[idx] = 0;
          continue;
        }
        let g = 0;
        const m = s.coverageMask;
        for (let p = 0; p < nSamples; p++) {
          if (m[p] && !covered[p]) g++;
        }
        gains[idx] = g;
        if (g > bestGain) bestGain = g;
      }

      if (bestGain === 0) break;

      const gainFloor = Math.max(1, Math.floor(bestGain * 0.985));
      let bestIdx = -1;
      let bestScore = Infinity;

      for (let idx = 0; idx < scenes.length; idx++) {
        const g = gains[idx];
        if (g < gainFloor) continue;
        const s = scenes[idx];

        let score = Number(s.cloudCover || 0);
        if (selected.length > 0) {
          let minDays = Infinity;
          for (const sel of selected) {
            const d = daysBetweenDates(s.dateStr, sel.dateStr);
            if (d < minDays) minDays = d;
          }
          if (Number.isFinite(minDays)) {
            score += 0.2 * minDays;
          }
        }

        if (bestIdx < 0) {
          bestIdx = idx;
          bestScore = score;
        } else {
          const prev = scenes[bestIdx];
          const prevGain = gains[bestIdx];
          const betterScore = score < bestScore - 1e-6;
          const sameScoreMoreGain = Math.abs(score - bestScore) <= 1e-6 && g > prevGain;
          const sameGainNewer =
            Math.abs(score - bestScore) <= 1e-6 &&
            g === prevGain &&
            (s.cloudCover < prev.cloudCover || (s.cloudCover === prev.cloudCover && s.dateStr > prev.dateStr));
          if (betterScore || sameScoreMoreGain || sameGainNewer) {
            bestIdx = idx;
            bestScore = score;
          }
        }
      }

      if (bestIdx < 0) break;
      const chosen = scenes[bestIdx];
      selected.push(chosen);
      usedIds.add(chosen.id);
      for (let p = 0; p < nSamples; p++) {
        if (chosen.coverageMask[p] && !covered[p]) {
          covered[p] = 1;
          coveredCount++;
        }
      }
    }

    const achievedPct = Number(((coveredCount / nSamples) * 100).toFixed(1));
    const requiredTiles = Array.from(new Set(selected.map((s) => s.mgrsTile)));
    return {
      sceneIds: selected.map((s) => s.id),
      scenes: selected,
      achievedPct,
      maxAchievablePct,
      requiredTiles,
    };
  }

  function computeBboxCoveragePct(userBbox, featBbox) {
    if (!Array.isArray(featBbox) || featBbox.length < 4) return 100;
    const uW = Math.max(1e-9, userBbox[2] - userBbox[0]);
    const uH = Math.max(1e-9, userBbox[3] - userBbox[1]);
    const ix0 = Math.max(userBbox[0], featBbox[0]);
    const iy0 = Math.max(userBbox[1], featBbox[1]);
    const ix1 = Math.min(userBbox[2], featBbox[2]);
    const iy1 = Math.min(userBbox[3], featBbox[3]);
    if (ix1 <= ix0 || iy1 <= iy0) return 0;
    const pct = (((ix1 - ix0) * (iy1 - iy0)) / (uW * uH)) * 100;
    return Math.min(100, Math.max(0, Number(pct.toFixed(1))));
  }

  function parseEpsgFromProps(props) {
    if (!props) return null;
    if (Number.isFinite(Number(props["proj:epsg"]))) {
      return Number(props["proj:epsg"]);
    }
    const code = props["proj:code"];
    if (typeof code === "string") {
      const m = /EPSG:(\d+)/i.exec(code);
      if (m) return parseInt(m[1], 10);
    }
    return null;
  }

  function extractMgrsTile(props, id) {
    if (props && typeof props["grid:code"] === "string") {
      return props["grid:code"].replace(/^MGRS-/i, "");
    }
    const m = /_(\d{2}[A-Z]{3})_/i.exec(String(id || ""));
    return m ? m[1] : "TILE";
  }

  async function searchSentinel2Scenes({
    roi = null,
    bbox = null,
    startDate,
    endDate,
    maxCloud,
    maxPages = 2,
    pageLimit = 200,
  }) {
    const targetBbox = (roi && roi.bbox) || bbox;
    if (!Array.isArray(targetBbox) || targetBbox.length < 4) {
      throw new Error("Caixa delimitadora (bbox) inválida.");
    }
    if (!startDate || !endDate) {
      throw new Error("Informe a data inicial e a data final da busca.");
    }
    if (startDate > endDate) {
      throw new Error("A data inicial não pode ser posterior à data final.");
    }

    let payload = {
      collections: ["sentinel-2-l2a"],
      bbox: targetBbox,
      datetime: `${startDate}T00:00:00Z/${endDate}T23:59:59Z`,
      query: {
        "eo:cloud_cover": { lte: Number(maxCloud) },
      },
      sortby: [{ field: "properties.eo:cloud_cover", direction: "asc" }],
      limit: pageLimit,
    };

    const rawFeatures = [];
    const seenIds = new Set();
    let nextUrl = STAC_SEARCH_URL;

    for (let page = 0; page < maxPages; page++) {
      const resp = await fetch(nextUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });

      if (!resp.ok) {
        throw new Error(`Falha na consulta ao catálogo STAC Sentinel-2 (HTTP ${resp.status}).`);
      }

      const data = await resp.json();
      const features = Array.isArray(data.features) ? data.features : [];
      for (const f of features) {
        if (f && f.id && !seenIds.has(f.id)) {
          seenIds.add(f.id);
          rawFeatures.push(f);
        }
      }

      if (features.length < pageLimit) break;
      const nextLink = Array.isArray(data.links)
        ? data.links.find((l) => l && l.rel === "next" && l.body)
        : null;
      if (!nextLink) break;

      nextUrl = nextLink.href || STAC_SEARCH_URL;
      payload = nextLink.merge ? { ...payload, ...nextLink.body } : nextLink.body;
    }

    const samplePoints =
      roi && Array.isArray(roi.polygons) && roi.polygons.length > 0
        ? buildRoiSamplePoints(roi)
        : [];

    const scenes = [];
    for (const f of rawFeatures) {
      const a = f.assets || {};
      if (!REQUIRED_ASSETS.every((k) => a[k] && a[k].href)) continue;

      const props = f.properties || {};
      const dt = String(props.datetime || "");
      const dateStr = dt ? dt.slice(0, 10) : "0000-00-00";
      const cloudCover = Number(props["eo:cloud_cover"] ?? 0);
      const nodataRaw = props["s2:nodata_pixel_percentage"];
      const nodataPct = Number.isFinite(Number(nodataRaw)) ? Number(nodataRaw) : null;
      const mgrsTile = extractMgrsTile(props, f.id);
      const platform = String(props.platform || f.id.slice(0, 3) || "S2").toUpperCase();
      const epsg = parseEpsgFromProps(props);
      const boaOffsetApplied = Boolean(props["earthsearch:boa_offset_applied"]);
      const thumbnailUrl = a.thumbnail && a.thumbnail.href ? a.thumbnail.href : null;

      let coveragePct = 100;
      let coverageMask = null;
      if (samplePoints.length > 0) {
        const fp = extractFootprintPolygons(f.geometry);
        const cov = computeSceneCoverageMask(samplePoints, fp, f.bbox);
        if (cov.count === 0) continue; // Tocou apenas a bbox sem intersectar o polígono real
        coveragePct = cov.pct;
        coverageMask = cov.mask;
      } else {
        coveragePct = computeBboxCoveragePct(targetBbox, f.bbox);
      }

      const assets = {};
      for (const k of REQUIRED_ASSETS) {
        assets[k] = {
          href: a[k].href,
          rasterBands: Array.isArray(a[k]["raster:bands"]) ? a[k]["raster:bands"] : null,
        };
      }

      scenes.push({
        id: f.id,
        dateStr,
        datetime: dt,
        cloudCover,
        nodataPct,
        mgrsTile,
        platform,
        epsg,
        boaOffsetApplied,
        coveragePct,
        coverageMask,
        thumbnailUrl,
        assets,
      });
    }

    scenes.sort((a, b) => {
      if (a.cloudCover !== b.cloudCover) return a.cloudCover - b.cloudCover;
      return b.dateStr.localeCompare(a.dateStr);
    });

    const tileMap = new Map();
    for (const s of scenes) {
      let info = tileMap.get(s.mgrsTile);
      if (!info) {
        info = { tile: s.mgrsTile, count: 0, maxCoveragePct: 0 };
        tileMap.set(s.mgrsTile, info);
      }
      info.count++;
      if (s.coveragePct > info.maxCoveragePct) info.maxCoveragePct = s.coveragePct;
    }

    const tiles = Array.from(tileMap.values()).sort((a, b) => {
      if (b.maxCoveragePct !== a.maxCoveragePct) return b.maxCoveragePct - a.maxCoveragePct;
      return a.tile.localeCompare(b.tile);
    });

    const recommendedCover =
      samplePoints.length > 0
        ? computeMinimumCover(scenes, samplePoints.length)
        : {
            sceneIds: scenes.length > 0 ? [scenes[0].id] : [],
            scenes: scenes.length > 0 ? [scenes[0]] : [],
            achievedPct: scenes.length > 0 ? scenes[0].coveragePct : 0,
            maxAchievablePct: scenes.length > 0 ? scenes[0].coveragePct : 0,
            requiredTiles: scenes.length > 0 ? [scenes[0].mgrsTile] : [],
          };

    return {
      scenes,
      tiles,
      nSamples: samplePoints.length,
      recommendedCover,
    };
  }

  function rasterizePolygonsPx(polygonsPx, width, height) {
    const mask = new Uint8Array(width * height);
    if (!Array.isArray(polygonsPx) || polygonsPx.length === 0) return mask;

    for (const poly of polygonsPx) {
      const rings = [poly.outer, ...(poly.holes || [])];
      let minR = height;
      let maxR = -1;
      for (const r of poly.outer) {
        if (r[1] < minR) minR = r[1];
        if (r[1] > maxR) maxR = r[1];
      }
      const rStart = Math.max(0, Math.floor(minR));
      const rEnd = Math.min(height - 1, Math.ceil(maxR));

      for (let row = rStart; row <= rEnd; row++) {
        const y = row + 0.5;
        const xs = [];
        for (const ring of rings) {
          for (let i = 0; i < ring.length - 1; i++) {
            const x1 = ring[i][0];
            const y1 = ring[i][1];
            const x2 = ring[i + 1][0];
            const y2 = ring[i + 1][1];
            if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
              const xInt = x1 + ((y - y1) * (x2 - x1)) / (y2 - y1);
              xs.push(xInt);
            }
          }
        }
        if (xs.length < 2) continue;
        xs.sort((a, b) => a - b);
        const rowBase = row * width;
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const c0 = Math.max(0, Math.ceil(xs[k] - 0.5));
          const c1 = Math.min(width - 1, Math.floor(xs[k + 1] - 0.5));
          for (let c = c0; c <= c1; c++) {
            mask[rowBase + c] = 1;
          }
        }
      }
    }
    return mask;
  }

  function getTiffTypeSize(typeCode) {
    switch (typeCode) {
      case 1:
      case 2:
        return 1; // BYTE, ASCII
      case 3:
        return 2; // SHORT
      case 4:
        return 4; // LONG
      case 12:
        return 8; // DOUBLE
      default:
        return 1;
    }
  }

  function align4(n) {
    return (n + 3) & ~3;
  }

  function encodeGeoTiffUint16Planar(bandArrays, width, height, meta) {
    if (!Array.isArray(bandArrays) || bandArrays.length !== 6) {
      throw new Error("encodeGeoTiffUint16Planar requer exatamente 6 bandas Uint16.");
    }
    const nPix = width * height;
    for (let b = 0; b < 6; b++) {
      if (!(bandArrays[b] instanceof Uint16Array) || bandArrays[b].length !== nPix) {
        throw new Error(`Banda ${b} inválida para dimensões ${width}x${height}.`);
      }
    }

    const epsg = Number(meta && meta.epsg ? meta.epsg : 4326);
    const pxX = Math.abs(Number(meta && meta.pixelSizeX ? meta.pixelSizeX : 10));
    const pxY = Math.abs(Number(meta && meta.pixelSizeY ? meta.pixelSizeY : 10));
    const originX = Number(meta && meta.originX !== undefined ? meta.originX : 0);
    const originY = Number(meta && meta.originY !== undefined ? meta.originY : 0);
    const bandNames = (meta && Array.isArray(meta.bandNames) && meta.bandNames.length === 6)
      ? meta.bandNames
      : DEFAULT_BAND_NAMES;

    const gdalXml =
      "<GDALMetadata>" +
      bandNames.map((n, i) => `<Item name="DESCRIPTION" sample="${i}">${n}</Item>`).join("") +
      "</GDALMetadata>\0";
    const gdalBytes = new TextEncoder().encode(gdalXml);
    const nodataBytes = new Uint8Array([0x30, 0x00]); // "0\0"

    const geoKeys =
      epsg === 4326
        ? [1, 1, 0, 3, 1024, 0, 1, 2, 1025, 0, 1, 1, 2048, 0, 1, 4326]
        : [1, 1, 0, 3, 1024, 0, 1, 1, 1025, 0, 1, 1, 3072, 0, 1, epsg];

    const stripByteCount = nPix * 2;
    const stripCounts = [stripByteCount, stripByteCount, stripByteCount, stripByteCount, stripByteCount, stripByteCount];
    const stripOffsetsPlaceholder = [0, 0, 0, 0, 0, 0];

    // Todos os 17 tags em ordem estritamente crescente de tag ID
    const entries = [
      { tag: 256, type: 4, values: [width] },                                  // ImageWidth
      { tag: 257, type: 4, values: [height] },                                 // ImageLength
      { tag: 258, type: 3, values: [16, 16, 16, 16, 16, 16] },                 // BitsPerSample
      { tag: 259, type: 3, values: [1] },                                      // Compression (None)
      { tag: 262, type: 3, values: [2] },                                      // PhotometricInterpretation (RGB)
      { tag: 273, type: 4, values: stripOffsetsPlaceholder, isStripOffsets: true }, // StripOffsets
      { tag: 277, type: 3, values: [6] },                                      // SamplesPerPixel
      { tag: 278, type: 4, values: [height] },                                 // RowsPerStrip
      { tag: 279, type: 4, values: stripCounts },                              // StripByteCounts
      { tag: 284, type: 3, values: [2] },                                      // PlanarConfiguration (Planar)
      { tag: 338, type: 3, values: [0, 0, 0] },                                // ExtraSamples
      { tag: 339, type: 3, values: [1, 1, 1, 1, 1, 1] },                       // SampleFormat (uint)
      { tag: 33550, type: 12, values: [pxX, pxY, 0] },                         // ModelPixelScaleTag
      { tag: 33922, type: 12, values: [0, 0, 0, originX, originY, 0] },        // ModelTiepointTag
      { tag: 34735, type: 3, values: geoKeys },                                // GeoKeyDirectoryTag
      { tag: 42112, type: 2, bytes: gdalBytes },                               // GDAL_METADATA
      { tag: 42113, type: 2, bytes: nodataBytes },                             // GDAL_NODATA
    ];

    const headerSize = 8;
    const ifdOffset = headerSize;
    const ifdSize = 2 + entries.length * 12 + 4;
    let cursor = align4(ifdOffset + ifdSize);

    let stripOffsetsTagOffset = 0;
    for (const e of entries) {
      const count = e.bytes ? e.bytes.length : e.values.length;
      const byteLen = count * getTiffTypeSize(e.type);
      if (byteLen > 4) {
        e.outOffset = cursor;
        if (e.isStripOffsets) stripOffsetsTagOffset = cursor;
        cursor += align4(byteLen);
      } else {
        e.outOffset = null;
      }
    }

    const stripOffsets = [];
    for (let b = 0; b < 6; b++) {
      stripOffsets.push(cursor);
      cursor += align4(stripByteCount);
    }

    const totalBytes = cursor;
    const buffer = new ArrayBuffer(totalBytes);
    const view = new DataView(buffer);
    const u8 = new Uint8Array(buffer);

    // Cabeçalho TIFF Little-Endian ("II", 42, IFD offset = 8)
    view.setUint8(0, 0x49);
    view.setUint8(1, 0x49);
    view.setUint16(2, 42, true);
    view.setUint32(4, ifdOffset, true);

    // Escrever IFD
    view.setUint16(ifdOffset, entries.length, true);
    let ePos = ifdOffset + 2;

    for (const e of entries) {
      const count = e.bytes ? e.bytes.length : e.values.length;
      const typeSize = getTiffTypeSize(e.type);
      const byteLen = count * typeSize;

      view.setUint16(ePos, e.tag, true);
      view.setUint16(ePos + 2, e.type, true);
      view.setUint32(ePos + 4, count, true);

      if (byteLen <= 4) {
        // Inline nos 4 bytes de ValueOffset
        if (e.bytes) {
          for (let i = 0; i < count; i++) view.setUint8(ePos + 8 + i, e.bytes[i]);
        } else {
          for (let i = 0; i < count; i++) {
            const off = ePos + 8 + i * typeSize;
            if (e.type === 3) view.setUint16(off, e.values[i], true);
            else if (e.type === 4) view.setUint32(off, e.values[i], true);
          }
        }
      } else {
        view.setUint32(ePos + 8, e.outOffset, true);
        if (e.bytes) {
          u8.set(e.bytes, e.outOffset);
        } else {
          const vals = e.isStripOffsets ? stripOffsets : e.values;
          for (let i = 0; i < count; i++) {
            const off = e.outOffset + i * typeSize;
            if (e.type === 3) view.setUint16(off, vals[i], true);
            else if (e.type === 4) view.setUint32(off, vals[i], true);
            else if (e.type === 12) view.setFloat64(off, vals[i], true);
          }
        }
      }
      ePos += 12;
    }

    // Próximo IFD = 0
    view.setUint32(ePos, 0, true);
    if (stripOffsetsTagOffset > 0) {
      for (let b = 0; b < 6; b++) {
        view.setUint32(stripOffsetsTagOffset + b * 4, stripOffsets[b], true);
      }
    }

    // Copiar dados das 6 bandas (PlanarConfiguration = 2)
    const isLittleEndian = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
    for (let b = 0; b < 6; b++) {
      const src = bandArrays[b];
      const dstOff = stripOffsets[b];
      if (isLittleEndian) {
        u8.set(new Uint8Array(src.buffer, src.byteOffset, src.byteLength), dstOff);
      } else {
        for (let i = 0; i < nPix; i++) {
          view.setUint16(dstOff + i * 2, src[i], true);
        }
      }
    }

    return buffer;
  }

  function computeBoaDnOffset(asset, scene) {
    // Na coleção Element84 sentinel-2-l2a, earthsearch:boa_offset_applied=true indica
    // que o offset de +1000 já foi removido nos pixels do COG (mesmo que raster:bands ainda traga offset=-0.1).
    if (scene && scene.boaOffsetApplied) {
      return 0;
    }
    const rb = asset && Array.isArray(asset.rasterBands) ? asset.rasterBands[0] : null;
    if (rb && Number.isFinite(Number(rb.offset)) && Number.isFinite(Number(rb.scale))) {
      const offset = Number(rb.offset);
      const scale = Number(rb.scale);
      if (offset < 0 && scale > 0) {
        return Math.round(-offset / scale);
      }
    }
    return 0;
  }

  function tightenWindowToPolygons(tilePolygonsPx, col0, row0, col1, row1) {
    if (!Array.isArray(tilePolygonsPx) || tilePolygonsPx.length === 0) {
      return { col0, row0, col1, row1 };
    }
    let minC = Infinity;
    let maxC = -Infinity;
    let minR = Infinity;
    let maxR = -Infinity;

    for (const poly of tilePolygonsPx) {
      const rings = [poly.outer, ...(poly.holes || [])];
      let pMinR = row1 - 1;
      let pMaxR = row0;
      let hasExtent = false;
      for (const pt of poly.outer) {
        if (pt[1] < pMinR) pMinR = pt[1];
        if (pt[1] > pMaxR) pMaxR = pt[1];
        hasExtent = true;
      }
      if (!hasExtent) continue;

      const rStart = Math.max(row0, Math.floor(pMinR));
      const rEnd = Math.min(row1 - 1, Math.ceil(pMaxR));

      for (let row = rStart; row <= rEnd; row++) {
        const y = row + 0.5;
        const xs = [];
        for (const ring of rings) {
          for (let i = 0; i < ring.length - 1; i++) {
            const x1 = ring[i][0];
            const y1 = ring[i][1];
            const x2 = ring[i + 1][0];
            const y2 = ring[i + 1][1];
            if ((y1 <= y && y2 > y) || (y2 <= y && y1 > y)) {
              xs.push(x1 + ((y - y1) * (x2 - x1)) / (y2 - y1));
            }
          }
        }
        if (xs.length < 2) continue;
        xs.sort((a, b) => a - b);
        for (let k = 0; k + 1 < xs.length; k += 2) {
          const span0 = Math.max(col0, Math.ceil(xs[k] - 0.5));
          const span1 = Math.min(col1 - 1, Math.floor(xs[k + 1] - 0.5));
          if (span0 <= span1) {
            if (span0 < minC) minC = span0;
            if (span1 > maxC) maxC = span1;
            if (row < minR) minR = row;
            if (row > maxR) maxR = row;
          }
        }
      }
    }

    if (minC > maxC || minR > maxR) return null;

    const tc0 = Math.max(col0, minC & ~1);
    const tr0 = Math.max(row0, minR & ~1);
    const tc1 = Math.min(col1, (maxC + 2) & ~1);
    const tr1 = Math.min(row1, (maxR + 2) & ~1);
    if (tc1 <= tc0 || tr1 <= tr0) return null;
    return { col0: tc0, row0: tr0, col1: tc1, row1: tr1 };
  }

  function computeSubtileBlocks(col0, row0, col1, row1, maxBlockPixels, tilePolygonsPx, clipToPolygon) {
    let base = { col0, row0, col1, row1 };
    if (clipToPolygon && Array.isArray(tilePolygonsPx) && tilePolygonsPx.length > 0) {
      base = tightenWindowToPolygons(tilePolygonsPx, col0, row0, col1, row1);
      if (!base) return [];
    }

    const outW = base.col1 - base.col0;
    const outH = base.row1 - base.row0;
    if (outW <= 0 || outH <= 0) return [];
    if (outW * outH <= maxBlockPixels) return [base];

    const targetSide = Math.max(2, Math.floor(Math.sqrt(maxBlockPixels)) & ~1);
    let nCols = Math.max(1, Math.ceil(outW / targetSide));
    let nRows = Math.max(1, Math.ceil(outH / targetSide));

    while ((Math.ceil(outW / nCols) + 2) * (Math.ceil(outH / nRows) + 2) > maxBlockPixels) {
      if (outW / nCols >= outH / nRows) nCols++;
      else nRows++;
    }

    const colEdges = [base.col0];
    for (let c = 1; c < nCols; c++) {
      let edge = (base.col0 + Math.round((c * outW) / nCols)) & ~1;
      if (edge <= colEdges[colEdges.length - 1]) edge = colEdges[colEdges.length - 1] + 2;
      if (edge < base.col1) colEdges.push(edge);
    }
    if (colEdges[colEdges.length - 1] !== base.col1) colEdges.push(base.col1);

    const rowEdges = [base.row0];
    for (let r = 1; r < nRows; r++) {
      let edge = (base.row0 + Math.round((r * outH) / nRows)) & ~1;
      if (edge <= rowEdges[rowEdges.length - 1]) edge = rowEdges[rowEdges.length - 1] + 2;
      if (edge < base.row1) rowEdges.push(edge);
    }
    if (rowEdges[rowEdges.length - 1] !== base.row1) rowEdges.push(base.row1);

    const blocks = [];
    for (let ri = 0; ri < rowEdges.length - 1; ri++) {
      for (let ci = 0; ci < colEdges.length - 1; ci++) {
        let cell = {
          col0: colEdges[ci],
          row0: rowEdges[ri],
          col1: colEdges[ci + 1],
          row1: rowEdges[ri + 1],
        };
        if (cell.col1 <= cell.col0 || cell.row1 <= cell.row0) continue;
        if (clipToPolygon && Array.isArray(tilePolygonsPx) && tilePolygonsPx.length > 0) {
          cell = tightenWindowToPolygons(tilePolygonsPx, cell.col0, cell.row0, cell.col1, cell.row1);
          if (!cell) continue;
        }
        blocks.push(cell);
      }
    }
    return blocks;
  }

  async function downloadSceneAsGeoTiff(scene, roi, options = {}, onProgress) {
    if (typeof GeoTIFF === "undefined" || typeof proj4 === "undefined") {
      throw new Error("Bibliotecas GeoTIFF.js ou Proj4js não estão carregadas.");
    }
    const clipToPolygon = options.clipToPolygon !== false;
    const maxBlockPixels = Number(options.maxBlockPixels || 25000000);
    const ensureProjDef = options.ensureProjDef;
    if (typeof ensureProjDef !== "function") {
      throw new Error("Função ensureProjDef é obrigatória para reprojeção do polígono.");
    }

    if (onProgress) onProgress(0.03, "Lendo metadados espaciais da cena Sentinel-2...");

    const redTiff = await GeoTIFF.fromUrl(scene.assets.red.href, COG_SOURCE_OPTS);
    const redImg = await redTiff.getImage();
    const tileW = redImg.getWidth();
    const tileH = redImg.getHeight();
    const origin = redImg.getOrigin();
    const res = redImg.getResolution();
    const rx = Math.abs(res[0]);
    const ry = Math.abs(res[1]);
    const gk = redImg.getGeoKeys() || {};
    const epsg =
      (gk.ProjectedCSTypeGeoKey && gk.ProjectedCSTypeGeoKey !== 32767 ? gk.ProjectedCSTypeGeoKey : null) ||
      scene.epsg;

    if (!epsg) {
      throw new Error(`Não foi possível identificar a projeção UTM da cena ${scene.id}.`);
    }

    const utmCrs = ensureProjDef(epsg);

    // Projetar vértices do polígono (EPSG:4326 -> UTM -> pixels do tile)
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;

    const projPolygons = roi.polygons.map((poly) => {
      const outer = poly.outer.map((pt) => {
        const u = proj4("EPSG:4326", utmCrs, pt);
        if (u[0] < minX) minX = u[0];
        if (u[0] > maxX) maxX = u[0];
        if (u[1] < minY) minY = u[1];
        if (u[1] > maxY) maxY = u[1];
        return u;
      });
      const holes = poly.holes.map((h) => h.map((pt) => proj4("EPSG:4326", utmCrs, pt)));
      return { outer, holes };
    });

    const tilePolygonsPx = projPolygons.map((poly) => ({
      outer: poly.outer.map(([ux, uy]) => [(ux - origin[0]) / rx, (origin[1] - uy) / ry]),
      holes: poly.holes.map((h) =>
        h.map(([ux, uy]) => [(ux - origin[0]) / rx, (origin[1] - uy) / ry])
      ),
    }));

    // Converter bbox UTM para janela de pixels 10 m alinhada com grade par (20 m SWIR sem deslocamento)
    let col0 = Math.max(0, Math.floor((minX - origin[0]) / rx)) & ~1;
    let row0 = Math.max(0, Math.floor((origin[1] - maxY) / ry)) & ~1;
    let col1 = Math.min(tileW, (Math.min(tileW, Math.ceil((maxX - origin[0]) / rx)) + 1) & ~1);
    let row1 = Math.min(tileH, (Math.min(tileH, Math.ceil((origin[1] - minY) / ry)) + 1) & ~1);

    if (col1 <= col0 || row1 <= row0) {
      throw new Error(
        `O polígono (${roi.name}) não intersecta a área útil da cena ${scene.id} (${scene.mgrsTile}).`
      );
    }

    const blocks = computeSubtileBlocks(
      col0,
      row0,
      col1,
      row1,
      maxBlockPixels,
      tilePolygonsPx,
      clipToPolygon
    );

    if (blocks.length === 0) {
      throw new Error(
        `O polígono (${roi.name}) não possui interseção válida dentro da cena ${scene.id} (${scene.mgrsTile}).`
      );
    }

    const bandSpecs = [
      { key: "red", code: "B4", is20m: false },
      { key: "green", code: "B3", is20m: false },
      { key: "blue", code: "B2", is20m: false },
      { key: "nir", code: "B8", is20m: false },
      { key: "swir16", code: "B11", is20m: true },
      { key: "swir22", code: "B12", is20m: true },
    ];

    if (onProgress) {
      onProgress(
        0.06,
        blocks.length > 1
          ? `Cena extensa: dividindo em ${blocks.length} blocos (≤ ${(maxBlockPixels / 1e6).toFixed(0)} Mpx cada) e abrindo bandas...`
          : "Abrindo arquivos das 6 bandas Sentinel-2..."
      );
    }

    // Abrir os demais 5 descritores COG em paralelo e reutilizar entre os blocos
    const bandImgs = { red: redImg };
    await Promise.all(
      bandSpecs
        .filter((spec) => spec.key !== "red")
        .map(async (spec) => {
          const tiff = await GeoTIFF.fromUrl(scene.assets[spec.key].href, COG_SOURCE_OPTS);
          bandImgs[spec.key] = await tiff.getImage();
        })
    );

    const pool = getGeoTiffPool();
    const safeTile = sanitizeStem(scene.mgrsTile || "TILE");
    const results = [];

    for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
      const blk = blocks[bIdx];
      const bW = blk.col1 - blk.col0;
      const bH = blk.row1 - blk.row0;
      const nPix = bW * bH;
      const cropOriginX = origin[0] + blk.col0 * rx;
      const cropOriginY = origin[1] - blk.row0 * ry;
      const win10 = [blk.col0, blk.row0, blk.col1, blk.row1];
      const win20 = [
        Math.floor(blk.col0 / 2),
        Math.floor(blk.row0 / 2),
        Math.ceil(blk.col1 / 2),
        Math.ceil(blk.row1 / 2),
      ];

      const blockStartFrac = 0.08 + (0.92 * bIdx) / blocks.length;
      const blockSpanFrac = 0.92 / blocks.length;
      const partTag = blocks.length > 1 ? `[Bloco ${bIdx + 1}/${blocks.length}] ` : "";

      if (onProgress) {
        onProgress(
          blockStartFrac,
          `${partTag}Baixando 6 bandas em paralelo (${bW}×${bH} px)...`
        );
      }

      let finishedBands = 0;
      const bandArrays = await Promise.all(
        bandSpecs.map(async (spec) => {
          const asset = scene.assets[spec.key];
          const img = bandImgs[spec.key];
          const readOpts = spec.is20m
            ? {
                window: win20,
                width: bW,
                height: bH,
                resampleMethod: "bilinear",
                samples: [0],
                interleave: false,
                ...(pool ? { pool } : {}),
              }
            : {
                window: win10,
                samples: [0],
                interleave: false,
                ...(pool ? { pool } : {}),
              };
          const rasters = await img.readRasters(readOpts);
          const raw = rasters[0];

          const dnOffset = computeBoaDnOffset(asset, scene);
          const u16 = new Uint16Array(nPix);
          for (let p = 0; p < nPix; p++) {
            const v = raw[p];
            if (!Number.isFinite(v) || v <= 0) {
              u16[p] = 0;
            } else if (dnOffset > 0) {
              const adj = Math.round(v) - dnOffset;
              u16[p] = adj <= 0 ? 1 : adj > 65535 ? 65535 : adj;
            } else {
              const r = Math.round(v);
              u16[p] = r > 65535 ? 65535 : r;
            }
          }

          finishedBands++;
          if (onProgress) {
            onProgress(
              blockStartFrac + blockSpanFrac * (0.84 * (finishedBands / bandSpecs.length)),
              `${partTag}Banda ${spec.code} concluída (${finishedBands}/6) — ${bW}×${bH} px`
            );
          }
          return u16;
        })
      );

      if (onProgress) {
        onProgress(
          blockStartFrac + blockSpanFrac * 0.88,
          `${partTag}Recortando pelo polígono e empacotando GeoTIFF...`
        );
      }

      // Propagar nodata da faixa 10m para bandas 20m reamostradas
      for (let p = 0; p < nPix; p++) {
        if (
          bandArrays[0][p] === 0 &&
          bandArrays[1][p] === 0 &&
          bandArrays[2][p] === 0 &&
          bandArrays[3][p] === 0
        ) {
          bandArrays[4][p] = 0;
          bandArrays[5][p] = 0;
        }
      }

      if (clipToPolygon) {
        const polygonsBlockPx = projPolygons.map((poly) => ({
          outer: poly.outer.map(([ux, uy]) => [(ux - cropOriginX) / rx, (cropOriginY - uy) / ry]),
          holes: poly.holes.map((h) =>
            h.map(([ux, uy]) => [(ux - cropOriginX) / rx, (cropOriginY - uy) / ry])
          ),
        }));
        const clipMask = rasterizePolygonsPx(polygonsBlockPx, bW, bH);
        for (let p = 0; p < nPix; p++) {
          if (!clipMask[p]) {
            for (let b = 0; b < 6; b++) bandArrays[b][p] = 0;
          }
        }
      }

      const tiffBuffer = encodeGeoTiffUint16Planar(bandArrays, bW, bH, {
        originX: cropOriginX,
        originY: cropOriginY,
        pixelSizeX: rx,
        pixelSizeY: ry,
        epsg,
        bandNames: DEFAULT_BAND_NAMES,
      });

      const fileName =
        blocks.length === 1
          ? `${roi.name}_${scene.dateStr}_${safeTile}_SWIR6.tif`
          : `${roi.name}_${scene.dateStr}_${safeTile}_p${bIdx + 1}de${blocks.length}_SWIR6.tif`;
      const blob = new Blob([tiffBuffer], { type: "image/tiff" });
      const file = new File([blob], fileName, { type: "image/tiff" });

      const blockRes = {
        file,
        blob,
        fileName,
        width: bW,
        height: bH,
        epsg,
        sizeBytes: tiffBuffer.byteLength,
        partIndex: bIdx + 1,
        totalParts: blocks.length,
      };
      if (typeof options.onBlockReady === "function") {
        await options.onBlockReady(blockRes);
      }
      results.push(blockRes);
    }

    if (onProgress) {
      onProgress(
        1.0,
        results.length === 1
          ? `GeoTIFF pronto: ${results[0].fileName}`
          : `${results.length} blocos GeoTIFF prontos!`
      );
    }

    return results;
  }

  const exported = {
    STAC_SEARCH_URL,
    DEFAULT_BAND_NAMES,
    sanitizeStem,
    parsePolygonFile,
    buildRoiSamplePoints,
    computeUnionCoveragePct,
    computeMinimumCover,
    tightenWindowToPolygons,
    computeSubtileBlocks,
    searchSentinel2Scenes,
    rasterizePolygonsPx,
    encodeGeoTiffUint16Planar,
    downloadSceneAsGeoTiff,
    computeBoaDnOffset,
    estimateDownloadSizeMb,
    getGeoTiffPool,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
  global.SentinelDownloader = exported;
})(typeof window !== "undefined" ? window : globalThis);
