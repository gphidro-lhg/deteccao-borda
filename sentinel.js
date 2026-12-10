/* Busca e Download Direto de Cenas Sentinel-2 L2A (STAC Element84 + AWS COGs) — 100% no navegador */
(function (global) {
  "use strict";

  const STAC_SEARCH_URL = "https://earth-search.aws.element84.com/v1/search";
  const DEFAULT_BAND_NAMES = ["B4", "B3", "B2", "B8", "B11", "B12"];
  const REQUIRED_ASSETS = ["red", "green", "blue", "nir", "swir16", "swir22"];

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

  async function searchSentinel2Scenes({ bbox, startDate, endDate, maxCloud, limit = 30 }) {
    if (!Array.isArray(bbox) || bbox.length < 4) {
      throw new Error("Caixa delimitadora (bbox) inválida.");
    }
    if (!startDate || !endDate) {
      throw new Error("Informe a data inicial e a data final da busca.");
    }
    if (startDate > endDate) {
      throw new Error("A data inicial não pode ser posterior à data final.");
    }

    const payload = {
      collections: ["sentinel-2-l2a"],
      bbox,
      datetime: `${startDate}T00:00:00Z/${endDate}T23:59:59Z`,
      query: {
        "eo:cloud_cover": { lte: Number(maxCloud) },
      },
      sortby: [{ field: "properties.eo:cloud_cover", direction: "asc" }],
      limit,
    };

    const resp = await fetch(STAC_SEARCH_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });

    if (!resp.ok) {
      throw new Error(`Falha na consulta ao catálogo STAC Sentinel-2 (HTTP ${resp.status}).`);
    }

    const data = await resp.json();
    const features = Array.isArray(data.features) ? data.features : [];
    const scenes = [];

    for (const f of features) {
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
      const coveragePct = computeBboxCoveragePct(bbox, f.bbox);
      const thumbnailUrl = a.thumbnail && a.thumbnail.href ? a.thumbnail.href : null;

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
        thumbnailUrl,
        assets,
      });
    }

    return scenes;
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
    const rb = asset && Array.isArray(asset.rasterBands) ? asset.rasterBands[0] : null;
    if (rb && Number.isFinite(Number(rb.offset)) && Number.isFinite(Number(rb.scale))) {
      const offset = Number(rb.offset);
      const scale = Number(rb.scale);
      if (offset < 0 && scale > 0) {
        return Math.round(-offset / scale);
      }
      return 0;
    }
    return scene && scene.boaOffsetApplied ? 1000 : 0;
  }

  async function downloadSceneAsGeoTiff(scene, roi, options = {}, onProgress) {
    if (typeof GeoTIFF === "undefined" || typeof proj4 === "undefined") {
      throw new Error("Bibliotecas GeoTIFF.js ou Proj4js não estão carregadas.");
    }
    const clipToPolygon = options.clipToPolygon !== false;
    const maxPixels = Number(options.maxPixels || 20000000);
    const ensureProjDef = options.ensureProjDef;
    if (typeof ensureProjDef !== "function") {
      throw new Error("Função ensureProjDef é obrigatória para reprojeção do polígono.");
    }

    if (onProgress) onProgress(0.05, "Lendo metadados espaciais da cena Sentinel-2...");

    const redTiff = await GeoTIFF.fromUrl(scene.assets.red.href);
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

    // Projetar vértices do polígono (EPSG:4326 -> UTM da cena)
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

    // Converter bbox UTM para janela de pixels 10 m e alinhar com grade par (20 m SWIR sem deslocamento sub-pixel)
    let col0 = Math.floor((minX - origin[0]) / rx);
    let col1 = Math.ceil((maxX - origin[0]) / rx);
    let row0 = Math.floor((origin[1] - maxY) / ry);
    let row1 = Math.ceil((origin[1] - minY) / ry);

    col0 = Math.max(0, col0);
    row0 = Math.max(0, row0);
    col1 = Math.min(tileW, col1);
    row1 = Math.min(tileH, row1);

    col0 = col0 & ~1;
    row0 = row0 & ~1;
    col1 = Math.min(tileW, (col1 + 1) & ~1);
    row1 = Math.min(tileH, (row1 + 1) & ~1);

    const outW = col1 - col0;
    const outH = row1 - row0;

    if (outW <= 0 || outH <= 0) {
      throw new Error(
        `O polígono (${roi.name}) não intersecta a área útil da cena ${scene.id} (${scene.mgrsTile}).`
      );
    }
    if (outW * outH > maxPixels) {
      throw new Error(
        `Área recortada muito grande (${outW}×${outH} px = ${(outW * outH / 1e6).toFixed(1)} Mpx; ` +
          `limite no navegador: ${(maxPixels / 1e6).toFixed(0)} Mpx). Reduza o polígono ou divida a área de estudo em partes menores.`
      );
    }

    const cropOriginX = origin[0] + col0 * rx;
    const cropOriginY = origin[1] - row0 * ry;
    const win10 = [col0, row0, col1, row1];
    const win20 = [Math.floor(col0 / 2), Math.floor(row0 / 2), Math.ceil(col1 / 2), Math.ceil(row1 / 2)];

    const bandSpecs = [
      { key: "red", code: "B4", is20m: false },
      { key: "green", code: "B3", is20m: false },
      { key: "blue", code: "B2", is20m: false },
      { key: "nir", code: "B8", is20m: false },
      { key: "swir16", code: "B11", is20m: true },
      { key: "swir22", code: "B12", is20m: true },
    ];

    const bandArrays = [];
    const nPix = outW * outH;

    for (let i = 0; i < bandSpecs.length; i++) {
      const spec = bandSpecs[i];
      const frac = 0.1 + (0.75 * i) / bandSpecs.length;
      if (onProgress) {
        onProgress(frac, `Baixando banda ${spec.code} (${i + 1}/6) — ${outW}×${outH} px...`);
      }

      const asset = scene.assets[spec.key];
      let raw;
      if (spec.key === "red") {
        const rasters = await redImg.readRasters({ window: win10, samples: [0], interleave: false });
        raw = rasters[0];
      } else {
        const tiff = await GeoTIFF.fromUrl(asset.href);
        const img = await tiff.getImage();
        const rasters = spec.is20m
          ? await img.readRasters({
              window: win20,
              width: outW,
              height: outH,
              resampleMethod: "bilinear",
              samples: [0],
              interleave: false,
            })
          : await img.readRasters({ window: win10, samples: [0], interleave: false });
        raw = rasters[0];
      }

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
      bandArrays.push(u16);
    }

    if (onProgress) onProgress(0.88, "Recortando pelo polígono e empacotando GeoTIFF...");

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
      const polygonsPx = projPolygons.map((poly) => ({
        outer: poly.outer.map(([ux, uy]) => [(ux - cropOriginX) / rx, (cropOriginY - uy) / ry]),
        holes: poly.holes.map((h) =>
          h.map(([ux, uy]) => [(ux - cropOriginX) / rx, (cropOriginY - uy) / ry])
        ),
      }));
      const clipMask = rasterizePolygonsPx(polygonsPx, outW, outH);
      for (let p = 0; p < nPix; p++) {
        if (!clipMask[p]) {
          for (let b = 0; b < 6; b++) bandArrays[b][p] = 0;
        }
      }
    }

    const tiffBuffer = encodeGeoTiffUint16Planar(bandArrays, outW, outH, {
      originX: cropOriginX,
      originY: cropOriginY,
      pixelSizeX: rx,
      pixelSizeY: ry,
      epsg,
      bandNames: DEFAULT_BAND_NAMES,
    });

    const safeTile = sanitizeStem(scene.mgrsTile || "TILE");
    const fileName = `${roi.name}_${scene.dateStr}_${safeTile}_SWIR6.tif`;
    const blob = new Blob([tiffBuffer], { type: "image/tiff" });
    const file = new File([blob], fileName, { type: "image/tiff" });

    if (onProgress) onProgress(1.0, `GeoTIFF pronto: ${fileName}`);

    return {
      file,
      blob,
      fileName,
      width: outW,
      height: outH,
      epsg,
      sizeBytes: tiffBuffer.byteLength,
    };
  }

  const exported = {
    STAC_SEARCH_URL,
    DEFAULT_BAND_NAMES,
    sanitizeStem,
    parsePolygonFile,
    searchSentinel2Scenes,
    rasterizePolygonsPx,
    encodeGeoTiffUint16Planar,
    downloadSceneAsGeoTiff,
    computeBoaDnOffset,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
  global.SentinelDownloader = exported;
})(typeof window !== "undefined" ? window : globalThis);
