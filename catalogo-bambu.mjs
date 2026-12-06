import { readFile, writeFile, rename, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as pause } from "node:timers/promises";
import { checkedPrice, stock } from "./prezzi3d.mjs";

const origin = "https://eu.store.bambulab.com";
const dataFile = resolve(process.env.PREZZI3D_CATALOG_FILE || fileURLToPath(new URL("./catalogo.json", import.meta.url)));
const headers = { "accept-language": "it-IT,it;q=0.9", "user-agent": "Prezzi3D/0.3 (Italian product comparison)" };
const maxPageBytes = 6 * 1024 * 1024;
const initialInterval = 2500;
const maxRunTime = 115 * 60 * 1000;
const acceptXML = "application/xml, text/xml;q=0.9";

function europeanURL(value) {
  const url = new URL(value, origin);
  url.searchParams.set("skr", "yes");
  return url;
}

function locations(xml) {
  return [...xml.matchAll(/<loc>\s*([^<>]+?)\s*<\/loc>/g)].map(([, value]) => value.replaceAll("&amp;", "&"));
}

function italianSlugs(xml) {
  const slugs = new Set();
  for (const value of locations(xml)) {
    const url = URL.parse(value);
    if (url?.origin !== origin) continue;
    const match = /^\/it\/products\/([^/]+)\/?$/.exec(url.pathname);
    if (match) slugs.add(match[1]);
  }
  return [...slugs];
}

async function fetchStore(url, accept) {
  const response = await fetch(url, { headers: { ...headers, accept }, signal: AbortSignal.timeout(18000) });
  if (!response.ok || new URL(response.url).origin !== origin) {
    const error = new Error(response.ok ? "Risposta di un mercato diverso da UE" : "HTTP " + response.status);
    error.status = response.status;
    error.retryAfter = response.headers.get("retry-after");
    throw error;
  }
  return response;
}

async function discover() {
  const index = await fetchStore(europeanURL("/sitemap.xml"), acceptXML);
  const feeds = locations(await index.text()).filter(value => {
    const url = URL.parse(value);
    return url?.origin === origin && /^\/sitemap_products(?:_\d+)?\.xml$/.test(url.pathname);
  });
  if (!feeds.length) throw new Error("Sitemap prodotti assente");
  const results = new Set();
  for (const url of feeds) {
    const sitemap = await fetchStore(europeanURL(url), acceptXML);
    for (const slug of italianSlugs(await sitemap.text())) results.add(slug);
  }
  if (!results.size) throw new Error("Sitemap senza prodotti italiani");
  return [...results];
}

function classify(slug, name, variants = []) {
  const key = slug.toLowerCase();
  const label = name.toLowerCase();
  if (/^(a1(?:-mini)?|a2l|p[123][psc]|x1[ce]?|x2d|h[23][dsc]|bambu-lab-(?:x1|p1|a1)[-\w]*)(?:-(?:refurbished|refurb|combo|printer))?$/.test(key) ||
      /^(?:bambu lab )?(?:stampante 3d|3d printer).*\b(?:a1|a2l|p[123][sc]|x[12][cd]|h[23][dsc])\b/.test(label)) return "printers";
  if (/^(?:r1|s1|e1|smoke-purifier)$/.test(key) || /laser|engraving|scanner|incisione|plywood|acrylic|crafting/.test(key)) return "laser";
  if (/^(?:bambu-lab-)?ams(?:-(?:lite|ht|2-pro|3p|3h))?$/.test(key) || /^(?:bambu-station|filament-dryer)/.test(key)) return "ams";
  if (/^(?:pla|petg|abs|asa|tpu|pc|pa6|paht|ppa|pet-cf|pva|hips|support-for-pla|support-for-abs|support-for-pa)(?:-|$)/.test(key) &&
      !/plate|wiper|scraper|holder|nozzle/.test(key) ||
      variants.some(variant => /(?:ricarica|filamento con bobina|refill|filament with spool)\s*\/\s*[\d,.]+\s*kg/i.test(variant.name))) return "filament";
  if (/maker|cyberbrick|fastener|magnet|bearing|washer|dowel|screws?|nuts?|electronic|led-(?:strip|kit)|battery|sticker|ornament|model-kit/.test(key)) return "maker";
  if (/hotend|nozzle|build-plate|pei|self-adhesive|cover|sensor|extruder|motor|belt|gear|cable|connector|frame|bracket|coupler|pulley|fan|heatbed|heating-unit|toolhead|board|shaft|bushing|assy|assembly|replacement|spare/.test(key)) return "parts";
  if (/gift-card|subscription|membership|warranty|protection-plan|service-fee/.test(key)) return "digital";
  return "accessories";
}

function productName(slug) {
  try { slug = decodeURIComponent(slug); } catch { /* use the published slug */ }
  return slug.replaceAll("-", " ").replace(/^./u, letter => letter.toLocaleUpperCase("it"));
}

function quantityPromotions(html, variants) {
  const frames = [];
  for (const [, json] of html.matchAll(/<script[^>]*>\s*self\.__next_f\.push\((\[[\s\S]*?\])\)\s*<\/script>/g)) {
    try {
      const [type, text] = JSON.parse(json);
      if (type === 1 && typeof text === "string") frames.push(text);
    } catch { /* ignore unrelated or incomplete frames */ }
  }
  const records = new Map();
  for (const line of frames.join("").split("\n")) {
    const match = /^([a-f0-9]+):([\[{].*)$/i.exec(line);
    if (!match) continue;
    try { records.set(match[1], JSON.parse(match[2])); } catch { /* non-JSON record */ }
  }

  const resolveValue = value => typeof value === "string" && /^\$[a-f0-9]+$/i.test(value)
    ? records.get(value.slice(1)) : value;
  const wanted = new Map(variants.map(variant => [variant.id, variant]));
  const result = {};
  for (const record of records.values()) {
    const variant = wanted.get(record?.id);
    if (!variant?.cents || !record.gradientDiscountActivityId) continue;
    const rules = resolveValue(record.gradientDiscountSkus);
    if (!Array.isArray(rules)) continue;
    const levels = new Map();
    for (const reference of rules) {
      const rule = resolveValue(reference);
      const threshold = rule?.thresholdValue;
      const cents = Math.round(rule?.gradientDiscountPrice * 100);
      if (Number.isSafeInteger(threshold) && threshold > 1 && Number.isSafeInteger(cents) && cents > 0 && cents < variant.cents) {
        levels.set(threshold, cents);
      }
    }
    if (!levels.size) continue;
    const gift = resolveValue(record.productSkuBuyAndGetVO);
    const giftThreshold = Number(/(?:acquista|buy)\s+(\d+)\s*\+/i.exec(gift?.limitationDescription ?? "")?.[1]);
    result[variant.id] = {
      cents: variant.cents,
      tiers: [...levels].sort(([a], [b]) => a - b),
      ...(Number.isSafeInteger(giftThreshold) && Number.isSafeInteger(gift?.quantity) && gift.quantity > 0
        ? { gift: { threshold: giftThreshold, quantity: gift.quantity } } : {})
    };
  }
  return result;
}

function normalizeDealerListing(item) {
  // The X1E page is dealer-only. Its structured offer is a placeholder for the store.
  if (item.slug !== "x1e" || !Array.isArray(item.variants)) return item;
  const [variant] = item.variants;
  const placeholder = item.variants.length === 1 && variant.id === "596914634059530243" && variant.cents === 9999900;
  return placeholder || item.variants.length === 0 ? { ...item, saleChannel: "dealers", variants: [] } : item;
}

function parseProduct(html, slug) {
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let node;
    try { node = JSON.parse(json); } catch { continue; }
    if (!node?.name || !["Product", "ProductGroup"].includes(node["@type"])) continue;
    const group = node["@type"] === "ProductGroup";
    const variants = new Map();
    for (const variant of group ? node.hasVariant ?? [] : [node]) {
      if (!variant?.name) continue;
      const offer = Array.isArray(variant.offers) ? variant.offers.find(item => item.priceCurrency === "EUR") : variant.offers;
      if (offer?.priceCurrency && offer.priceCurrency !== "EUR") continue;
      const id = String(variant.sku ?? URL.parse(offer?.url ?? "")?.searchParams.get("id") ?? "");
      if (group && !id) continue;
      const prefix = node.name + " - ";
      const name = variant.name.startsWith(prefix) ? variant.name.slice(prefix.length) : variant.name;
      variants.set(id, {
        id,
        name: name === node.name ? "Standard" : name,
        cents: checkedPrice(offer?.price, offer?.priceCurrency),
        availability: stock(offer?.availability)
      });
    }
    if (!variants.size) continue;
    const list = [...variants.values()];
    const candidate = Array.isArray(node.image) ? node.image[0] : node.image ?? node.hasVariant?.[0]?.image;
    const image = typeof candidate === "string" && candidate.startsWith("https://store.bblcdn.eu/") ? candidate : null;
    return normalizeDealerListing({ slug, name: node.name, category: classify(slug, node.name, list), image, variants: list });
  }
  return null;
}

async function fetchProduct(slug) {
  const url = europeanURL("/it/products/" + slug);
  const response = await fetchStore(url, "text/html");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let html = "";
  let detail = null;
  let previousOffset = 0;
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        html += decoder.decode();
        detail ??= parseProduct(html, slug);
        if (detail && (detail.category === "filament" || html.includes("gradientDiscountPrice"))) {
          const promos = quantityPromotions(html, detail.variants);
          detail.variants = detail.variants.map(variant => ({ ...variant, promo: promos[variant.id] ?? null }));
        }
        return detail;
      }
      size += value.byteLength;
      if (size > maxPageBytes) throw new Error("Scheda troppo grande");
      html += decoder.decode(value, { stream: true });
      if (detail) continue;
      const script = html.indexOf("application/ld+json", previousOffset);
      if (script !== -1 && html.indexOf("</script>", script) !== -1) {
        const product = parseProduct(html.slice(0, html.indexOf("</script>", script) + 9), slug);
        if (product) {
          if (product.category !== "filament" && !html.includes("Prezzo più basso per") && !html.includes("gradientDiscount")) return product;
          detail = product;
        }
        previousOffset = script + 19;
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

function placeholder(slug) {
  const name = productName(slug);
  return { slug, name, category: classify(slug, name), image: null, variants: [] };
}

function retryDelay(retryAfter) {
  const parsed = /^\d+$/.test(retryAfter ?? "")
    ? Number(retryAfter) * 1000
    : Date.parse(retryAfter ?? "") - Date.now();
  return Number.isFinite(parsed) ? Math.max(1000, parsed) : 60000;
}

async function atomicSave(data, file) {
  const temp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(temp, JSON.stringify(data) + "\n", { flag: "wx" });
    await rename(temp, file);
  } finally {
    await rm(temp, { force: true });
  }
}

async function previousData(file) {
  try {
    const parsed = JSON.parse(await readFile(file, "utf8"));
    if (parsed.version === 1 && Array.isArray(parsed.items)) {
      return { ...parsed, items: parsed.items.map(normalizeDealerListing) };
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Catalogo precedente illeggibile.");
  }
  return { version: 1, items: [] };
}

async function updateCatalog(file) {
  const previous = await previousData(file);
  const startedAt = new Date().toISOString();
  let slugs;
  let discoveryFailed = false;
  try {
    slugs = await discover();
    if (previous.items.length && slugs.length < previous.items.length * 0.75) {
      throw new Error("Sitemap insolitamente ridotta");
    }
  } catch (error) {
    discoveryFailed = true;
    console.warn("Sitemap UE non disponibile (" + (error.cause?.code ?? error.message) + "). Uso l’indice precedente.");
    if (!previous.items.length) {
      await atomicSave({ ...previous, status: "error", checkedAt: startedAt }, file);
      return 1;
    }
    slugs = previous.items.map(item => item.slug);
  }

  const previousItems = new Map(previous.items.map(item => [item.slug, item]));
  const items = slugs.map(slug => previousItems.get(slug) ?? placeholder(slug));
  const queue = items.map((item, position) => ({ position, lastRead: Date.parse(item.observedAt) || 0 }))
    .sort((a, b) => a.lastRead - b.lastRead);
  const deadline = Date.now() + maxRunTime;
  let nextRequestAt = 0;
  let interval = initialInterval;
  let limited = false;
  let updated = 0;
  let errors = 0;
  let forbidden = 0;
  let consecutiveErrors = 0;
  let unresolved = 0;
  let notFound = 0;
  let throttled = 0;
  let visited = 0;
  console.log(`Sitemap italiana: ${items.length} schede.`);

  for (const { position } of queue) {
    const item = items[position];
    if (Date.now() >= deadline) { limited = true; break; }
    let retried = false;
    while (true) {
      const wait = nextRequestAt - Date.now();
      if (wait > 0) await pause(wait);
      nextRequestAt = Date.now() + interval;
      try {
        const product = await fetchProduct(item.slug);
        consecutiveErrors = 0;
        if (product) {
          items[position] = { ...product, observedAt: new Date().toISOString() };
          updated++;
        } else {
          unresolved++;
        }
      } catch (error) {
        if (error.status === 429) {
          throttled++;
          const delay = retryDelay(error.retryAfter);
          if (!retried && throttled <= 2 && delay <= 10 * 60 * 1000 && Date.now() + delay < deadline) {
            retried = true;
            interval *= 2;
            nextRequestAt = Date.now() + delay;
            console.warn(`Limite dello store. Pausa di ${Math.ceil(delay / 1000)} secondi, poi richieste ogni ${interval / 1000} secondi.`);
            continue;
          }
          limited = true;
        }
        if (error.status === 404 || error.status === 410) {
          items[position] = { ...placeholder(item.slug), removed: true };
          notFound++;
        } else {
          errors++;
          consecutiveErrors++;
          if (errors <= 5) console.warn(`Scheda ${item.slug}: ${error.status ? "HTTP " + error.status : error.name}.`);
        }
        if (error.status === 403) forbidden++;
        if (forbidden >= 3 || consecutiveErrors >= 12) limited = true;
      }
      break;
    }
    visited++;
    if (visited % 100 === 0) console.log(`Schede elaborate: ${visited}/${items.length}.`);
    if (limited) break;
  }

  const visible = items.filter(item => !item.removed);
  const withData = visible.filter(item => item.variants.length);
  const status = discoveryFailed || errors || limited || unresolved ? (updated ? "partial" : "error") : "ok";
  await atomicSave({
    version: 1, status, checkedAt: new Date().toISOString(), indexed: slugs.length,
    updated, unresolved, errors, notFound, throttled, stopped: limited, discoveryFailed, items: visible
  }, file);
  console.log(`Catalogo UE: ${visible.length} schede, ${withData.reduce((count, item) => count + item.variants.length, 0)} varianti, ${updated} schede aggiornate, ${unresolved} senza dati strutturati, ${errors} errori, ${notFound} rimosse.`);
  return status === "ok" ? 0 : 1;
}

export { classify, fetchProduct, italianSlugs, parseProduct, quantityPromotions, retryDelay };

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const task = process.argv.includes("--reuse-snapshot")
    ? previousData(dataFile).then(data => {
      if (!data.items.length) throw new Error("Nessuna scheda nel catalogo precedente");
      return atomicSave(data, dataFile);
    }).then(() => 0)
    : updateCatalog(dataFile);
  process.exitCode = await task.catch(error => {
    console.error("Impossibile salvare il catalogo UE:", error.message);
    return 1;
  });
}
