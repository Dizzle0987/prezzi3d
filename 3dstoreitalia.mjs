import { removedOffer } from "./offerta-rimossa.mjs";
import { setTimeout as pause } from "node:timers/promises";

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

async function syncCollectionOffers(products, readPage, readJSON, checkedPrice) {
  if (!products.length) return {};
  const updates = {};
  const catalog = new Map();
  const collections = ["bambulab-products", "ricambi-bambu-lab-originali", "bambulab-accessories", "bambulab-filaments"];
  try {
    const market = await readPage(origin + "/collections/bambulab-products", origin);
    if (!/Shopify\.currency\s*=\s*\{"active":"EUR"/.test(market)) throw new Error("Mercato italiano non riconosciuto");
    for (const handle of collections) {
      for (let page = 1; page <= 6; page++) {
        const url = `${origin}/collections/${handle}/products.json?limit=250&page=${page}`;
        const data = await readJSON(url, origin);
        if (!Array.isArray(data?.products)) throw new Error("Formato del catalogo non riconosciuto");
        for (const product of data.products) {
          if (!/^Bambu\s*Lab$/i.test(product.vendor)) continue;
          for (const variant of product.variants ?? []) {
            catalog.set(`/products/${product.handle}?variant=${variant.id}`, variant);
          }
        }
        if (data.products.length < 250) break;
      }
    }
  } catch (error) {
    console.warn(`3D Store Italia  catalogo pubblico  ${error.status ?? error.message}`);
  }
  for (const product of products) {
    const expected = product.italia;
    const url = URL.parse(expected.url);
    if (url?.origin !== origin) continue;
    const variant = catalog.get(url.pathname + url.search);
    const cents = checkedPrice(variant?.price, "EUR");
    if (!cents || variant.sku?.toUpperCase() !== expected.mpn.toUpperCase() || typeof variant.available !== "boolean") continue;
    updates[product.id] = { cents, availability: variant.available ? "in_stock" : "out_of_stock", shipping: null, url: expected.url };
  }
  return updates;
}

export async function syncStoreItalia(products, readPage, checkedPrice, stock, readJSON) {
  const fromCollections = products.filter(product => product.italia?.feed);
  const updates = await syncCollectionOffers(fromCollections, readPage, readJSON, checkedPrice);
  const pages = new Map();
  for (const product of products) {
    if (product.italia?.feed && updates[product.id] && product.category !== "printers") continue;
    const page = storeItaliaPage(product);
    if (!page) continue;
    if (!pages.has(page)) pages.set(page, []);
    pages.get(page).push(product);
  }
  for (const [page, group] of pages) {
    try {
      const html = await readPage(origin + page, origin);
      const offers = readStoreItaliaOffers(html, page, group, checkedPrice, stock);
      Object.assign(updates, offers);
      for (const product of group) {
        if (!updates[product.id]) console.warn(`3D Store Italia  ${product.id}  variante non riconosciuta`);
      }
    } catch (error) {
      const removed = removedOffer(error);
      if (removed) for (const {id} of group) updates[id] = removed;
      console.warn(`3D Store Italia  ${page}  ${error.status ? "HTTP " + error.status : error.cause?.code ?? error.message}`);
      if (error.status === 403 || error.status === 429) break;
    }
    await pause(900);
  }
  return updates;
}
