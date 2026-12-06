import { removedOffer } from "./offerta-rimossa.mjs";
import { setTimeout as pause } from "node:timers/promises";

const origin = "https://www.crea3d.com";
const shippingURL = origin + "/it/content/2-spedizione-e-reso";

function readJSON(raw) {
  try { return JSON.parse(raw); } catch { return null; }
}

function readStoreContext(html) {
  const context = readJSON(html.match(/\bvar prestashop = ([^\r\n]+);/)?.[1]);
  return context?.country?.iso_code === "IT" && context.currency?.iso_code === "EUR" ? context : null;
}

function readShipping(html, checkedPrice) {
  const minimum = checkedPrice(readStoreContext(html)?.cart?.minimalPurchase, "EUR");
  return minimum && /<strong>\s*La spedizione è gratuita per tutti gli ordini con destinazione Italia\s*<\/strong>/i.test(html)
    ? { minimumNetCents: minimum } : null;
}

function quantityTiers(product, offerPrice) {
  if (!Array.isArray(product.quantity_discounts)) return [];
  return product.quantity_discounts.flatMap(tier => {
    const quantity = Number(tier.from_quantity);
    const reduction = Number(tier.real_value);
    if (!Number.isSafeInteger(quantity) || quantity < 2 || tier.reduction_type !== "percentage" ||
        !Number.isInteger(reduction) || reduction < 1 || reduction >= 100 ||
        tier.initial_price_raw !== offerPrice ||
        Math.abs(tier.discounted_unit_price_raw - offerPrice * (100 - reduction) / 100) >= 0.00001) return [];
    return [[quantity, reduction]];
  }).sort((a, b) => a[0] - b[0]);
}

export function selectedCreaReference(product) {
  const attributes = Object.values(product?.attributes ?? {});
  if (attributes.some(attribute => attribute.group === "Estensione garanzia" && attribute.name !== "No")) return null;
  const references = new Set(attributes.map(attribute => attribute.reference).filter(Boolean));
  if (!references.size) return product?.reference ?? null;
  return references.size === 1 ? [...references][0] : null;
}

export function readCreaOffer(html, expected, shipping, checkedPrice, stock) {
  const context = readStoreContext(html);
  if (context?.configuration?.display_prices_tax_incl !== false) return null;
  const raw = html.match(/\bdata-product="([^"]+)"/)?.[1];
  if (!raw) return null;
  const product = readJSON(raw.replace(/&quot;/g, '"').replace(/&#0?39;/g, "'").replace(/&amp;/g, "&"));
  if (selectedCreaReference(product) !== expected.mpn || product.tax_name !== "IVA IT 22%" || product.rate !== 22) return null;
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    const node = readJSON(json);
    if (node?.["@type"] !== "Product" || node.brand?.name !== "Bambu Lab") continue;
    const offer = node.offers;
    const url = URL.parse(offer?.url);
    const target = new URL(expected.url);
    const netCents = checkedPrice(offer?.price, offer?.priceCurrency);
    const availability = stock(offer?.availability);
    const path = url?.pathname.match(/\/\d+(?:-(\d+))?-[^/]+\.html$/);
    if (url?.origin !== origin || url.pathname !== target.pathname || !path ||
        Number(path[1] ?? 0) !== Number(product.id_product_attribute) ||
        !netCents || netCents !== checkedPrice(product.price_tax_exc, "EUR") || availability === "unknown") continue;
    const shippingRate = offer.shippingDetails?.shippingRate;
    const freeShipping = shippingRate?.currency === "EUR" && /^0(?:\.0+)?$/.test(String(shippingRate.value));
    return { cents: Math.round(netCents * (100 + product.rate) / 100), netCents, vatPercent: product.rate,
      availability, shipping: freeShipping ? shipping : null, tiers: quantityTiers(product, netCents / 100), url: url.href };
  }
  return null;
}

export async function syncCrea(products, readPage, checkedPrice, stock) {
  if (!products.length) return {};
  const updates = {};
  let shipping;
  try {
    shipping = readShipping(await readPage(shippingURL, origin), checkedPrice);
  } catch (error) {
    console.warn(`Crea3D  spedizione in Italia  ${error.status ?? error.message}`);
  }
  const pending = [...products];
  let stopped = false;
  async function worker() {
    while (!stopped && pending.length) {
      const {id, crea} = pending.shift();
      try {
        if (new URL(crea.url).origin !== origin) continue;
        const offer = readCreaOffer(await readPage(crea.url, origin), crea, shipping, checkedPrice, stock);
        if (offer) updates[id] = offer;
        else console.warn(`Crea3D  ${id}  offerta non riconosciuta`);
      } catch (error) {
        const removed = removedOffer(error);
        if (removed) updates[id] = removed;
        console.warn(`Crea3D  ${id}  ${error.status ?? error.message}`);
        if (error.status === 403 || error.status === 429) stopped = true;
      }
      if (!stopped && pending.length) await pause(650);
    }
  }
  await Promise.all([worker(), worker()]);
  return updates;
}
