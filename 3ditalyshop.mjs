import { removedOffer } from "./offerta-rimossa.mjs";

const origin = "https://www.3ditalyshop.it";
const standardVatPercent = 22;

function productCode(product) {
  return (product.ditaly.mpn ?? product.jake?.mpn ?? "").trim().toUpperCase();
}

function priceWithVat(unit, includesVat, availability, url) {
  const netCents = includesVat ? null : unit;
  const cents = includesVat ? unit : Math.round(unit * (100 + standardVatPercent) / 100);
  return { cents, netCents, vatPercent: standardVatPercent, availability, url };
}

export function readDiTalyStoreOffer(items, expected) {
  const matches = items.filter(item => item?.sku?.trim().toUpperCase() === productCode(expected) &&
    item.permalink === expected.ditaly.url);
  if (matches.length !== 1) return null;
  const [item] = matches;
  const price = item.prices;
  if (item.type !== "simple" || item.has_options !== false ||
      typeof item.is_in_stock !== "boolean" || typeof item.is_on_backorder !== "boolean" ||
      price?.currency_code !== "EUR" || price.currency_minor_unit !== 2 ||
      typeof price.price !== "string" || !/^\d+$/.test(price.price)) return null;
  const unit = Number(price.price);
  if (!Number.isSafeInteger(unit) || unit <= 0 || unit > 10_000_000) return null;

  const priceText = String(item.price_html ?? "").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
  const tax = priceText.match(/\bIVA (inclusa|esclusa)\b/i)?.[1]?.toLowerCase();
  if (!tax) return null;
  const availability = item.is_on_backorder ? "preorder" : item.is_in_stock ? "in_stock" : "out_of_stock";
  return priceWithVat(unit, tax === "inclusa", availability, item.permalink);
}

export function readDiTalyOffer(html, expected, checkedPrice, stock) {
  const mpn = productCode(expected);
  if (!mpn) return null;
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let node;
    try { node = JSON.parse(json); } catch { continue; }
    if (!Array.isArray(node?.["@graph"])) continue;
    for (const product of node["@graph"]) {
      if (product["@type"] !== "Product" || product.url !== expected.ditaly.url ||
          product.sku?.trim().toUpperCase() !== mpn) continue;
      if (!Array.isArray(product.offers) || product.offers.length !== 1) continue;
      const [offer] = product.offers;
      if (offer.url !== product.url || !Array.isArray(offer.priceSpecification)) continue;
      const specifications = offer.priceSpecification.filter(spec => spec["@type"] === "UnitPriceSpecification");
      if (specifications.length !== 1) continue;
      const [spec] = specifications;
      const unit = checkedPrice(spec.price, spec.priceCurrency);
      const availability = stock(offer.availability);
      if (unit === null || availability === "unknown" || typeof spec.valueAddedTaxIncluded !== "boolean") continue;
      return priceWithVat(unit, spec.valueAddedTaxIncluded, availability, product.url);
    }
  }
  return null;
}

export async function syncDiTaly(products, readPage, readJSON, checkedPrice, stock) {
  const targets = products.filter(product => {
    const url = URL.parse(product.ditaly.url);
    return url?.origin === origin && url.pathname.startsWith("/prodotto/") && productCode(product);
  });
  const updates = {};
  const pending = [];
  for (let offset = 0; offset < targets.length; offset += 25) {
    const batch = targets.slice(offset, offset + 25);
    const endpoint = new URL("/wp-json/wc/store/v1/products", origin);
    endpoint.searchParams.set("sku", [...new Set(batch.map(productCode))].join(","));
    endpoint.searchParams.set("per_page", batch.length);
    let items;
    try {
      items = await readJSON(endpoint.href, origin);
    } catch (error) {
      console.warn(`3DiTALY Shop  Store API  ${error.status ? "HTTP " + error.status : error.cause?.code ?? error.message}`);
      if (error.status === 403 || error.status === 429) return updates;
    }
    for (const product of batch) {
      const offer = Array.isArray(items) ? readDiTalyStoreOffer(items, product) : null;
      if (offer) updates[product.id] = offer;
      else pending.push(product);
    }
  }
  console.log(`3DiTALY Shop  Store API  ${Object.keys(updates).length}/${targets.length}`);
  let stopped = false;
  async function worker() {
    while (!stopped && pending.length) {
      const product = pending.shift();
      const {url} = product.ditaly;
      try {
        const offer = readDiTalyOffer(await readPage(url, origin), product, checkedPrice, stock);
        if (offer) updates[product.id] = offer;
        else console.warn(`3DiTALY Shop  ${product.id}  offerta non riconosciuta`);
      } catch (error) {
        const removed = removedOffer(error);
        if (removed) updates[product.id] = removed;
        console.warn(`3DiTALY Shop  ${product.id}  ${error.status ? "HTTP " + error.status : error.cause?.code ?? error.message}`);
        if (error.status === 403 || error.status === 429) stopped = true;
      }
    }
  }
  await Promise.all([worker(), worker()]);
  return updates;
}
