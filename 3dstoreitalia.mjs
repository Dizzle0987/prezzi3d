import { removedOffer } from "./offerta-rimossa.mjs";

const origin = "https://www.3dstoreitalia.com";
const productPages = {
  a1: "bambulab-a1-3d-printer",
  "a1-combo": "bambulab-a1-3d-printer",
  "a1-mini": "bambu-lab-a1-mini-stampante-3d",
  "ams-ht": "bambulab-ams-ht-sa008-eu",
  "a1-hotend": "bambu-hotend-a1-series",
  "pla-refill": "bambulab-pla-basic",
  "pla-bobina": "bambulab-pla-basic"
};
// These listings match by manufacturer code and verified shop variant ID.
// The seller's barcode differs from 3DJake's or is empty for these variants.
const verifiedVariants = {
  "a1-combo": { id: "50055373685079", gtin: "6975337038801" },
  "pla-refill-10400": { id: "50078739267927", gtin: "" },
  "pla-refill-10402": { id: "50078738743639", gtin: "6975337030225" }
};

export function storeItaliaPage(product) {
  if (product.italia) {
    const url = URL.parse(product.italia.url);
    return url?.origin === origin && url.pathname.startsWith("/products/") ? url.pathname : null;
  }
  const handle = productPages[product.group ?? product.id];
  return handle ? "/products/" + handle : null;
}

function freeShippingEnd(html) {
  const notice = html.match(/<strong>\s*Spedizione gratuita in Italia\s*<\/strong>\s*per ordini fino al\s*<time datetime="(\d{4}-\d{2}-\d{2})">/i);
  return notice?.[1] ?? null;
}

export function readStoreItaliaOffers(html, page, products, checkedPrice, stock) {
  const variants = [];
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let node;
    try { node = JSON.parse(json); } catch { continue; }
    if (node?.brand?.name !== "Bambu Lab") continue;
    if (node["@type"] === "ProductGroup" && Array.isArray(node.hasVariant)) variants.push(...node.hasVariant);
    if (node["@type"] === "Product") variants.push(node);
  }
  const freeUntil = freeShippingEnd(html);
  const updates = {};
  for (const product of products) {
    const expected = verifiedVariants[product.id];
    const identity = product.italia ?? product.jake;
    const candidates = variants.filter(variant => variant.sku?.toUpperCase() === identity.mpn.toUpperCase() &&
      String(variant.gtin ?? "") === (expected?.gtin ?? identity.ean));
    if (candidates.length !== 1) continue;
    const offer = candidates[0].offers;
    const cents = checkedPrice(offer?.price, offer?.priceCurrency);
    const availability = stock(offer?.availability);
    if (cents === null || availability === "unknown" || typeof offer.url !== "string") continue;
    const url = URL.parse(offer.url);
    const id = url?.searchParams.get("variant");
    if (url?.origin !== origin || url.pathname !== page || !/^\d+$/.test(id ?? "") ||
        (expected && id !== expected.id) || (product.italia && url.href !== product.italia.url)) continue;
    const shipping = freeUntil && product.category === "printers" ? { freeUntil } : null;
    updates[product.id] = { cents, availability, shipping, url: origin + page + "?variant=" + id };
  }
  return updates;
}

export async function syncStoreItalia(products, readPage, checkedPrice, stock) {
  const pages = new Map();
  for (const product of products) {
    const page = storeItaliaPage(product);
    if (!page) continue;
    if (!pages.has(page)) pages.set(page, []);
    pages.get(page).push(product);
  }
  const updates = {};
  for (const [page, group] of pages) {
    try {
      const html = await readPage(origin + page, origin);
      const offers = readStoreItaliaOffers(html, page, group, checkedPrice, stock);
      Object.assign(updates, offers);
      for (const product of group) {
        if (!offers[product.id]) console.warn(`3D Store Italia  ${product.id}  variante non riconosciuta`);
      }
    } catch (error) {
      const removed = removedOffer(error);
      if (removed) for (const {id} of group) updates[id] = removed;
      console.warn(`3D Store Italia  ${page}  ${error.status ? "HTTP " + error.status : error.cause?.code ?? error.message}`);
      if (error.status === 403 || error.status === 429) break;
    }
  }
  return updates;
}
