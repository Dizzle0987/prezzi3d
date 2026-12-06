import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { syncJake } from "./3djake.mjs";
import { storeItaliaPage, syncStoreItalia } from "./3dstoreitalia.mjs";
import { syncDiTaly } from "./3ditalyshop.mjs";
import { syncGalaxus } from "./galaxus.mjs";
import { syncCrea } from "./crea3d.mjs";
import { removedOffer } from "./offerta-rimossa.mjs";
import { retryDelay } from "./attesa-richieste.mjs";

const page = fileURLToPath(new URL("./prezzi3d.html", import.meta.url));
const initialOffers = fileURLToPath(new URL("./offerte.json", import.meta.url));
const cache = process.env.PREZZI3D_DATA_FILE
  ? resolve(process.env.PREZZI3D_DATA_FILE)
  : initialOffers;
const catalogueSnapshot = process.env.PREZZI3D_COMPARISON_CATALOG_FILE;
const refreshInterval = 8 * 60 * 60 * 1000;
const maxPageBytes = 8 * 1024 * 1024;
const userAgent = "Prezzi3D/0.2 (Italian price comparison pilot)";
const galaxusWorker = "https://prezzi3d-galaxus-catalogo.patric-0587.workers.dev";
const stores = [["bambu", "Bambu Lab EU"], ["jake", "3DJake"], ["italia", "3D Store Italia"], ["ditaly", "3DiTALY Shop"], ["galaxus", "Galaxus Italia"], ["crea", "Crea3D"]];
const staticTypes = new Map([
  ["/catalogo.json", "application/json; charset=utf-8"],
  ["/promozioni.json", "application/json; charset=utf-8"],
  ["/manifest.webmanifest", "application/manifest+json; charset=utf-8"],
  ["/service-worker.js", "text/javascript; charset=utf-8"],
  ["/installazione.js", "text/javascript; charset=utf-8"],
  ...["logo-prezzi3d.png", "logo-prezzi3d-512.png", "logo-prezzi3d-maskable.png", "logo-prezzi3d-apple.png"]
    .map(name => ["/" + name, "image/png"])
]);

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

async function download(url, accept, limit, expectedOrigin, requestAgent = userAgent) {
  const response = await fetch(url, {
    headers: { ...(requestAgent ? { "user-agent": requestAgent } : {}), accept, "accept-language": "it-IT,it;q=0.9" },
    signal: AbortSignal.timeout(25000)
  });
  if (expectedOrigin && URL.parse(response.url)?.origin !== expectedOrigin) {
    throw new Error("Mercato diverso da quello richiesto");
  }
  if (!response.ok || !response.body) {
    const error = new Error("Risorsa irraggiungibile");
    error.status = response.status;
    error.retryAfter = response.headers.get("retry-after");
    throw error;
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

async function readStorePage(url, origin, requestAgent) {
  const bytes = await download(url, "text/html", maxPageBytes, origin, requestAgent);
  return bytes.toString("utf8");
}

async function readStoreJSON(url, origin) {
  const bytes = await download(url, "application/json", maxPageBytes, origin, null);
  return JSON.parse(bytes.toString("utf8"));
}

async function syncFeatured() {
  const origin = "https://eu.store.bambulab.com";
  const home = await readStorePage(origin + "/it?skr=yes", origin);
  const hero = home.split('data-testid="bbl-hero-v2-root-v2"')[1]?.split('data-testid="bbl-hot-picks')[0] ?? "";
  const links = [...hero.matchAll(/<a\b[^>]*data-testid="bbl-hero-v2-cta-primary-v2"[^>]*href="(\/it\/products\/[a-z0-9-]+)(?:[?#][^"]*)?"/g)];
  const path = links[0]?.[1];
  if (!path) return null;
  const html = await readStorePage(origin + path + "?skr=yes", origin);
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let node;
    try { node = JSON.parse(json); } catch { continue; }
    if (!["Product", "ProductGroup"].includes(node?.["@type"]) || typeof node.name !== "string") continue;
    const image = Array.isArray(node.image) ? node.image[0] : node.image ?? node.hasVariant?.[0]?.image;
    if (typeof image === "string" && image.startsWith("https://store.bblcdn.eu/")) return { name: node.name, image };
  }
  return null;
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
  let interval = 2500;
  let nextRequestAt = 0;
  let retried = false;
  for (const [url, group] of groups) {
    while (true) {
      const wait = nextRequestAt - Date.now();
      if (wait > 0) await pause(wait);
      nextRequestAt = Date.now() + interval;
      try {
        const html = await readStorePage(url, "https://eu.store.bambulab.com");
        const variants = readBambuVariants(html);
        if (!variants.size) {
          const title = html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1].replace(/\s+/g, " ").trim().slice(0, 100);
          console.warn(`Bambu Lab EU  ${new URL(url).pathname}  nessuna offerta strutturata (HTML ${Buffer.byteLength(html)} byte, titolo: ${title || "assente"})`);
        }
        for (const { id, sku } of group) {
          if (variants.has(sku)) updates[id] = variants.get(sku);
        }
      } catch (error) {
        const removed = removedOffer(error);
        if (removed) for (const {id} of group) updates[id] = removed;
        const code = error.status ? `HTTP ${error.status}` : error.cause?.code ?? error.message;
        console.warn(`Bambu Lab EU  ${new URL(url).pathname}  ${code}`);
        if (error.status === 429) {
          const delay = retryDelay(error.retryAfter);
          if (retried || delay > 90000) return updates;
          retried = true;
          interval *= 2;
          nextRequestAt = Date.now() + delay;
          console.warn(`Bambu Lab EU  pausa di ${Math.ceil(delay / 1000)} secondi per il limite dello store`);
          continue;
        }
      }
      break;
    }
  }
  return updates;
}

async function syncBambuSnapshot(path, products, previous) {
  const content = JSON.parse(await readFile(path, "utf8"));
  if (content.version !== 1 || !Array.isArray(content.items)) throw new Error("Archivio Bambu Lab EU non valido");
  const index = new Map(content.items.map(item => [item.slug, item]));
  const updates = {};
  const checkedAt = content.startedAt ?? content.checkedAt;
  const started = Date.parse(checkedAt);
  let matched = 0;
  for (const product of products) {
    const url = new URL(product.bambu.url);
    const item = index.get(url.pathname.split("/").at(-1));
    const variant = item?.variants?.find(entry => entry.id === url.searchParams.get("id"));
    const observed = Date.parse(item?.observedAt);
    if (!variant || !Number.isSafeInteger(variant.cents) || variant.cents <= 0 ||
        !["in_stock", "out_of_stock", "preorder"].includes(variant.availability) || !Number.isFinite(observed)) continue;
    if (observed >= started || (content.status === "ok" && !content.startedAt)) matched++;
    const old = Date.parse(previous[product.id]?.observedAt);
    if (!Number.isFinite(old) || observed > old) {
      updates[product.id] = { cents: variant.cents, availability: variant.availability, observedAt: item.observedAt };
    }
  }
  return { updates, source: { status: matched === products.length ? "ok" : matched ? "partial" : "error",
    checkedAt, matched, expected: products.length } };
}

async function readOffers(path) {
  try {
    const saved = JSON.parse(await readFile(path, "utf8"));
    if (saved.version === 1 && saved.offers?.bambu && saved.offers?.jake && saved.sources?.bambu && saved.sources?.jake) {
      for (const [shop] of stores) {
        saved.offers[shop] ??= {};
        saved.sources[shop] ??= { status: "pending" };
      }
      return saved;
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Archivio delle offerte illeggibile. Uso i dati del pilota.");
  }
  return null;
}

async function loadCache() {
  const saved = await readOffers(cache);
  if (cache === initialOffers && saved) return saved;
  const initial = cache === initialOffers ? null : await readOffers(initialOffers);
  if (saved && initial) {
    saved.featured ??= initial.featured;
    for (const [shop] of stores) {
      for (const [id, offer] of Object.entries(initial.offers[shop])) {
        const current = saved.offers[shop][id];
        if (!current || Date.parse(offer.observedAt) > Date.parse(current.observedAt)) saved.offers[shop][id] = offer;
      }
    }
  }
  return saved ?? initial ?? {
    version: 1,
    offers: Object.fromEntries(stores.map(([shop]) => [shop, {}])),
    sources: Object.fromEntries(stores.map(([shop]) => [shop, { status: "pending" }]))
  };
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
  const publicPage = (url, origin) => readStorePage(url, origin, null);
  const galaxusPage = process.env.GITHUB_ACTIONS === "true"
    ? url => publicPage(galaxusWorker + new URL(url).pathname, galaxusWorker)
    : publicPage;
  const recentGalaxusTariff = Object.values(state.offers.galaxus).filter(offer => offer.shipping)
    .map(offer => ({ ...offer.shipping, observedAt: offer.shipping.observedAt ?? offer.observedAt }))
    .find(tariff => Date.now() - Date.parse(tariff.observedAt) < 86400000);
  const sources = [
    ["bambu", catalogueSnapshot ? products => syncBambuSnapshot(catalogueSnapshot, products, state.offers.bambu)
      : syncBambu, products.filter(product => product.bambu)],
    ["jake", products => syncJake(products, readStorePage, stock), products.filter(product => product.jake)],
    ["italia", products => syncStoreItalia(products, publicPage, checkedPrice, stock, readStoreJSON), products.filter(storeItaliaPage)],
    ["ditaly", products => syncDiTaly(products, publicPage, readStoreJSON, checkedPrice, stock), products.filter(product => product.ditaly)],
    ["galaxus", products => syncGalaxus(products, galaxusPage, checkedPrice, stock, recentGalaxusTariff), products.filter(product => product.galaxus)],
    ["crea", products => syncCrea(products, publicPage, checkedPrice, stock), products.filter(product => product.crea)]
  ];
  const outcomes = await Promise.allSettled([...sources.map(([, sync, targets]) => sync(targets)), syncFeatured()]);
  const next = structuredClone(state);
  const featured = outcomes.at(-1);
  if (featured.status === "fulfilled" && featured.value) next.featured = featured.value;
  for (const [index, [key, , targets]] of sources.entries()) {
    const result = outcomes[index];
    if (key === "bambu" && catalogueSnapshot && result.status === "fulfilled") {
      const {updates,source} = result.value;
      Object.assign(next.offers.bambu, updates);
      next.sources.bambu = source;
      continue;
    }
    const checkedAt = new Date().toISOString();
    const entries = result.status === "fulfilled" ? Object.entries(result.value) : [];
    const complete = entries.length === targets.length;
    const shippingUnverified = entries.filter(([, offer]) => !offer.removed && !offer.shipping &&
      (key === "jake" || (key === "galaxus" && offer.availability !== "out_of_stock"))).length;
    next.sources[key] = { status: complete ? "ok" : entries.length ? "partial" : "error",
      checkedAt, matched: entries.length, expected: targets.length, ...(shippingUnverified ? { shippingUnverified } : {}) };
    for (const [id, offer] of entries) next.offers[key][id] = { ...offer, observedAt: checkedAt };
  }
  await saveCache(next);
  return next;
}

function printReport(state) {
  for (const [key, name] of stores) {
    const descriptions = {
      ok: "rilevazione riuscita",
      partial: "rilevazione parziale",
      error: "aggiornamento non riuscito"
    };
    const source = state.sources[key];
    const shipping = source.shippingUnverified ? ` · spedizione da verificare per ${source.shippingUnverified} schede` : "";
    console.log(`${name}  ${descriptions[source.status]} (${source.matched}/${source.expected})${shipping}`);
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
    if (staticTypes.has(path)) {
      try {
        const data = await readFile(new URL("." + path, import.meta.url));
        return response.writeHead(200, { "Content-Type": staticTypes.get(path) }).end(data);
      } catch {
        return response.writeHead(404).end();
      }
    }
    if (path === "/" || path === "/prezzi3d.html" || path === "/index.html") {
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

export { checkedPrice, readBambuVariants, readCatalogue, stock };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main().catch(() => {
    console.error("Avvio di Prezzi3D non riuscito.");
    process.exitCode = 1;
  });
}
