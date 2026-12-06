import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";

const page = fileURLToPath(new URL("./prezzi3d.html", import.meta.url));
const cache = process.env.PREZZI3D_DATA_FILE
  ? resolve(process.env.PREZZI3D_DATA_FILE)
  : fileURLToPath(new URL("./offerte.json", import.meta.url));
const refreshInterval = 6 * 60 * 60 * 1000;
const allowedFeedHosts = new Set(["productdata.awin.com", "ui.awin.com"]);
const maxPageBytes = 8 * 1024 * 1024;
const maxFeedBytes = 64 * 1024 * 1024;
const userAgent = "Prezzi3D/0.2 (Italian price comparison pilot)";

function readCatalogue(html) {
  const json = html.match(/<script id="catalogue-data" type="application\/json">([\s\S]*?)<\/script>/)?.[1];
  if (!json) throw new Error("Catalogo pilota assente");
  return JSON.parse(json);
}

function checkedPrice(price, currency) {
  const raw = String(price ?? "").trim();
  const match = /^(\d+)(?:[.,](\d{1,2}))?(?:\s+(EUR))?$/i.exec(raw);
  if (!match || String(currency || match[3] || "").toUpperCase() !== "EUR") return null;
  const cents = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(cents) && cents > 0 && cents <= 10_000_000 ? cents : null;
}

function stock(value) {
  const status = String(value ?? "").trim().split("/").at(-1).toLowerCase().replace(/[\s_-]/g, "");
  if (["1", "true", "instock", "available", "limitedavailability", "onlineonly"].includes(status)) return "in_stock";
  if (["0", "false", "outofstock", "unavailable", "notavailable", "soldout", "discontinued"].includes(status)) return "out_of_stock";
  if (["preorder", "presale", "backorder"].includes(status)) return "preorder";
  return "unknown";
}

function readBambuVariants(html) {
  const variants = new Map();
  for (const match of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let node;
    try { node = JSON.parse(match[1]); } catch { continue; }
    if (node?.["@type"] !== "ProductGroup" || !Array.isArray(node.hasVariant)) continue;
    for (const variant of node.hasVariant) {
      const { sku, offers } = variant;
      const cents = checkedPrice(offers?.price, offers?.priceCurrency);
      const availability = stock(offers?.availability);
      if (sku && cents !== null && availability !== "unknown") {
        variants.set(String(sku), { cents, availability });
      }
    }
  }
  return variants;
}

async function download(url, accept, limit, expectedOrigin) {
  const response = await fetch(url, {
    headers: { "user-agent": userAgent, accept, "accept-language": "it-IT,it;q=0.9" },
    signal: AbortSignal.timeout(25000)
  });
  if (!response.ok || !response.body) {
    const error = new Error("Risorsa irraggiungibile");
    error.status = response.status;
    throw error;
  }
  if (expectedOrigin && new URL(response.url).origin !== expectedOrigin) {
    throw new Error("Mercato diverso da quello richiesto");
  }
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > limit) throw new Error("Risposta troppo grande");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, bytes);
}

async function syncBambu(products) {
  const groups = new Map();
  for (const product of products) {
    const url = new URL(product.bambu.url);
    const sku = url.searchParams.get("id");
    url.search = "";
    // The store's country selector adds this parameter when choosing Europe.
    url.searchParams.set("skr", "yes");
    const group = groups.get(url.href) ?? [];
    group.push({ id: product.id, sku });
    groups.set(url.href, group);
  }
  const updates = {};
  for (const [url, group] of groups) {
    try {
      const bytes = await download(url, "text/html", maxPageBytes, "https://eu.store.bambulab.com");
      const html = bytes.toString("utf8");
      const variants = readBambuVariants(html);
      if (!variants.size) {
        const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1].replace(/\s+/g, " ").trim().slice(0, 100);
        console.warn(`Bambu Lab EU  ${new URL(url).pathname}  nessuna offerta strutturata (HTML ${bytes.length} byte, titolo: ${title || "assente"})`);
      }
      for (const { id, sku } of group) {
        if (variants.has(sku)) updates[id] = variants.get(sku);
      }
    } catch (error) {
      const code = error.status ? `HTTP ${error.status}` : error.cause?.code ?? error.message;
      console.warn(`Bambu Lab EU  ${new URL(url).pathname}  ${code}`);
    }
  }
  return updates;
}

function* csvRecords(csv) {
  const text = csv.replace(/^\uFEFF/, "");
  const header = text.split(/\r?\n/, 1)[0];
  const separator = header.includes("\t") ? "\t" : header.includes(";") ? ";" : ",";
  let fields;
  let row = [];
  let field = "";
  let quoted = false;
  for (let index = 0; index <= text.length; index++) {
    const char = text[index] ?? "\n";
    if (quoted) {
      if (char === '"' && text[index + 1] === '"') {
        field += '"';
        index++;
      } else if (char === '"') {
        quoted = false;
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"' && field === "") {
      quoted = true;
    } else if (char === separator || char === "\n") {
      row.push(field.replace(/\r$/, "").trim());
      field = "";
      if (char === "\n") {
        if (!fields) fields = row.map(name => name.toLowerCase());
        else if (row.length === fields.length) yield Object.fromEntries(fields.map((name, i) => [name, row[i]]));
        row = [];
      }
    } else {
      field += char;
    }
  }
  if (quoted) throw new Error("CSV incompleto");
}

function canonicalJakeLink(link) {
  try {
    let url = new URL(link);
    if (url.hostname === "www.awin1.com" || url.hostname === "awin1.com") {
      url = new URL(url.searchParams.get("ued"));
    }
    if (url.protocol !== "https:" || !["www.3djake.it", "3djake.it"].includes(url.hostname)) return null;
    const variant = url.searchParams.get("sai");
    return url.pathname.replace(/\/$/, "") + (variant ? "?sai=" + variant : "");
  } catch {
    return null;
  }
}

function matchJake(csv, products) {
  const identifiers = new Map();
  const links = new Map();
  for (const { id, jake } of products) {
    identifiers.set(jake.ean, id);
    identifiers.set(jake.mpn.toUpperCase(), id);
    identifiers.set("BL-" + jake.mpn.toUpperCase(), id);
    links.set(canonicalJakeLink(jake.url), id);
  }
  const candidates = new Map();
  for (const row of csvRecords(csv)) {
    const currency = row.currency ?? row.currency_code;
    const cents = checkedPrice(row.search_price || row.price || row.merchant_price, currency);
    if (cents === null || (row.language && !/^it(?:[-_]it)?$/i.test(row.language))) continue;
    const fromIds = [row.ean, row.gtin, row.product_gtin, row.productgtin, row.mpn, row.merchant_product_id, row.product_id]
      .map(value => identifiers.get(value?.toUpperCase())).filter(Boolean);
    const fromLinks = [row.merchant_deep_link, row.deep_link, row.aw_deep_link]
      .map(value => links.get(canonicalJakeLink(value))).filter(Boolean);
    const matches = new Set([...fromIds, ...fromLinks]);
    if (matches.size !== 1) continue;
    const id = matches.values().next().value;
    const explicitStock = stock(row.stock_status || row.availability);
    const availability = /^(1|true|yes)$/i.test(row.pre_order)
      ? "preorder"
      : explicitStock === "unknown" ? stock(row.in_stock) : explicitStock;
    const priority = fromIds.length ? 2 : 1;
    const existing = candidates.get(id);
    if (!existing || priority > existing.priority) {
      candidates.set(id, { priority, cents, availability, conflict: false });
    } else if (priority === existing.priority && (existing.cents !== cents || existing.availability !== availability)) {
      existing.conflict = true;
    }
  }
  return Object.fromEntries([...candidates]
    .filter(([, offer]) => !offer.conflict)
    .map(([id, { cents, availability }]) => [id, { cents, availability }]));
}

async function syncJake(products) {
  const url = process.env.PREZZI3D_AWIN_FEED_URL;
  const file = process.env.PREZZI3D_AWIN_FEED_FILE;
  if (!url && !file) return null;
  let buffer;
  if (url) {
    const feed = new URL(url);
    if (feed.protocol !== "https:" || !allowedFeedHosts.has(feed.hostname) || feed.username || feed.password) {
      throw new Error("URL Awin non valido");
    }
    buffer = await download(feed, "text/csv,application/gzip,application/octet-stream;q=0.9", maxFeedBytes);
  } else {
    buffer = await readFile(resolve(file));
    if (buffer.length > maxFeedBytes) throw new Error("Feed troppo grande");
  }
  const data = buffer[0] === 0x1f && buffer[1] === 0x8b
    ? gunzipSync(buffer, { maxOutputLength: maxFeedBytes }) : buffer;
  return matchJake(data.toString("utf8"), products);
}

async function loadCache() {
  try {
    const saved = JSON.parse(await readFile(cache, "utf8"));
    if (saved.version === 1 && saved.offers?.bambu && saved.offers?.jake && saved.sources?.bambu && saved.sources?.jake) return saved;
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Archivio delle offerte illeggibile. Uso i dati del pilota.");
  }
  return { version: 1, offers: { bambu: {}, jake: {} }, sources: { bambu: { status: "pending" }, jake: { status: "pending" } } };
}

async function saveCache(state) {
  const temporary = cache + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temporary, JSON.stringify(state, null, 2) + "\n", { flag: "wx" });
    await rename(temporary, cache);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function refresh(state, products) {
  const sources = [["bambu", syncBambu], ["jake", syncJake]];
  const outcomes = await Promise.allSettled(sources.map(([, sync]) => sync(products)));
  const next = structuredClone(state);
  for (const [index, [key]] of sources.entries()) {
    const result = outcomes[index];
    if (result.status === "fulfilled" && result.value === null) {
      next.sources[key] = { status: "missing" };
      continue;
    }
    const checkedAt = new Date().toISOString();
    const entries = result.status === "fulfilled" ? Object.entries(result.value) : [];
    const complete = entries.length === products.length && entries.every(([, offer]) => offer.availability !== "unknown");
    next.sources[key] = { status: complete ? "ok" : entries.length ? "partial" : "error", checkedAt };
    for (const [id, offer] of entries) next.offers[key][id] = { ...offer, observedAt: checkedAt };
  }
  await saveCache(next);
  return next;
}

function printReport(state) {
  for (const [key, name] of [["bambu", "Bambu Lab EU"], ["jake", "3DJake"]]) {
    const descriptions = {
      ok: "rilevazione riuscita",
      partial: "rilevazione parziale",
      missing: "feed Awin da collegare",
      error: "aggiornamento non riuscito"
    };
    console.log(`${name}  ${descriptions[state.sources[key].status]}`);
  }
}

async function main() {
  const html = await readFile(page, "utf8");
  const products = readCatalogue(html);
  let state = await loadCache();
  async function update() {
    try {
      state = await refresh(state, products);
      printReport(state);
      return state;
    } catch {
      console.error("Impossibile salvare le offerte. Restano visibili gli ultimi dati validi.");
      return null;
    }
  }
  if (process.argv.includes("--sync")) {
    const result = await update();
    if (!result || Object.values(result.sources).some(source => source.status === "error" || source.status === "partial")) {
      process.exitCode = 1;
    }
    return;
  }
  const port = Number(process.env.PREZZI3D_PORT || 4173);
  const server = createServer(async (request, response) => {
    const path = request.url?.split("?")[0];
    response.setHeader("Cache-Control", "no-store");
    if (request.method !== "GET") return response.writeHead(405, { Allow: "GET" }).end();
    if (path === "/offerte.json") {
      return response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(JSON.stringify(state));
    }
    if (path === "/catalogo.json" || path === "/promozioni.json") {
      try {
        const data = await readFile(new URL("." + path, import.meta.url));
        return response.writeHead(200, { "Content-Type": "application/json; charset=utf-8" }).end(data);
      } catch {
        return response.writeHead(404).end();
      }
    }
    if (path === "/" || path === "/prezzi3d.html") {
      return response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(html);
    }
    return response.writeHead(404).end();
  });
  server.once("error", () => {
    console.error("Impossibile avviare il server locale. Verifica che la porta sia libera.");
    process.exitCode = 1;
  });
  server.listen(port, "127.0.0.1", async () => {
    console.log(`Prezzi3D  http://127.0.0.1:${server.address().port}/`);
    while (server.listening) {
      await update();
      await new Promise(resolve => setTimeout(resolve, refreshInterval).unref());
    }
  });
}

export { canonicalJakeLink, checkedPrice, matchJake, readBambuVariants, readCatalogue, stock };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => {
    console.error("Avvio di Prezzi3D non riuscito.");
    process.exitCode = 1;
  });
}
