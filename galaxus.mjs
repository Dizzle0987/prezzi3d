import { setTimeout as pause } from "node:timers/promises";

const origin = "https://www.galaxus.it";
const shippingURL = origin + "/it/guide/28";

export function readGalaxusTariff(html, checkedPrice) {
  const text = html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<[^>]+>/g, " ").replace(/&#x27;|&#39;|&apos;/gi, "'")
    .replace(/&nbsp;/gi, " ").replace(/\s+/g, " ");
  const threshold = text.match(/A partire da un valore d'ordine di ([\d.,]+)\s*€,\s*tutti i prodotti e gli ordini vengono spediti gratuitamente in Italia/i);
  const regular = text.match(/Per ordini inferiori a ([\d.,]+)\s*€,\s*le spese di spedizione ammontano a ([\d.,]+)\s*€/i);
  const freeFrom = checkedPrice(threshold?.[1], "EUR");
  const standard = checkedPrice(regular?.[2], "EUR");
  return freeFrom && standard && freeFrom === checkedPrice(regular?.[1], "EUR") ? { freeFrom, standard } : null;
}

export function readGalaxusOffer(html, expected, tariff, checkedPrice, stock) {
  const json = html.match(/<script\b[^>]*\bid=["']__NEXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i)?.[1];
  if (!json) return null;
  let page;
  try { page = JSON.parse(json); } catch { return null; }
  const product = page.props?.pageProps?.preloadedQuery?.rawResponse?.data?.product;
  const mpn = product?.manufacturerProductIdentifier?.toUpperCase().replace(/^BL-/, "");
  if (!product || product.brand?.name !== "Bambu Lab" || product.articleType !== "PHYSICAL" ||
      String(product.databaseId) !== expected.id || String(product.gtin ?? "") !== expected.ean ||
      (expected.mpn && mpn !== expected.mpn) || typeof product.relativeUrl !== "string" ||
      !/^\/it\/s[15]\/product\//.test(product.relativeUrl)) return null;
  const url = new URL(product.relativeUrl, origin);
  if (url.origin !== origin || !url.pathname.endsWith("-" + expected.id)) return null;
  if (product.canAddToCart === false && product.priceHistory?.summary?.reason === "CURRENTLY_NOT_AVAILABLE") {
    return { cents: null, availability: "out_of_stock", shipping: null, url: url.href };
  }
  // The standard Italian tariff is applied to Galaxus retail offers.
  if (product.offer?.shopOfferType !== "RETAIL" || product.merchant || !product.canAddToCart) return null;
  const cents = checkedPrice(product.price?.amountInclusive, product.price?.currency);
  if (cents === null) return null;
  const stockType = product.availability?.realTimeAvailability?.mail?.stockStatus?.__typename;
  let availability = stockType === "RealTimeAvailabilityStockStatusOrdered" ? "preorder" : "unknown";
  if (stockType === "RealTimeAvailabilityStockStatusOnStock" || stockType === "RealTimeAvailabilityStockStatusOnSupplierStock") {
    availability = "in_stock";
  }
  if (availability === "unknown") {
    for (const [, data] of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
      let node;
      try { node = JSON.parse(data); } catch { continue; }
      if (node?.["@type"] === "Product" && String(node.sku) === expected.id &&
          checkedPrice(node.offers?.price, node.offers?.priceCurrency) === cents) {
        availability = stock(node.offers.availability);
        break;
      }
    }
  }
  if (availability === "unknown") return null;
  const minimum = product.orderQuantities?.minimum;
  return { cents, availability, shipping: tariff, minimum: Number.isSafeInteger(minimum) && minimum > 1 ? minimum : 1, url: url.href };
}

export async function syncGalaxus(products, readPage, checkedPrice, stock, previousTariff) {
  const results = {};
  const pending = [...products];
  let stopped = false;
  let guideDenied = false;
  let tariff;
  const reportFailure = (label, error) => {
    console.warn(`Galaxus Italia  ${label}  ${error.status ? "HTTP " + error.status : error.cause?.code ?? error.message}`);
  };
  async function readWithRetry(url) {
    try {
      return await readPage(url, origin);
    } catch (error) {
      if (![502, 503, 504].includes(error.status) || error.retryAfter) throw error;
      await pause(2000);
      if (stopped) throw error;
      return readPage(url, origin);
    }
  }
  try {
    tariff = readGalaxusTariff(await readWithRetry(shippingURL), checkedPrice);
    if (tariff) tariff.observedAt = new Date().toISOString();
    else console.warn("Galaxus Italia  tariffa standard italiana non riconosciuta");
  } catch (error) {
    reportFailure("spedizione", error);
    if (error.status === 429) stopped = true;
    guideDenied = error.status === 403;
  }
  tariff ??= previousTariff ?? null;
  async function worker(limit = Infinity) {
    while (!stopped && pending.length && limit-- > 0) {
      const {id, galaxus} = pending.shift();
      try {
        if (new URL(galaxus.url).origin !== origin) continue;
        const offer = readGalaxusOffer(await readWithRetry(galaxus.url), galaxus, tariff, checkedPrice, stock);
        if (offer) results[id] = offer;
        else console.warn(`Galaxus Italia  ${id}  offerta diretta non riconosciuta`);
      } catch (error) {
        if (error.status === 403 || error.status === 429) stopped = true;
        reportFailure(id, error);
      }
      if (!stopped && pending.length) await pause(650);
    }
  }
  // Verify a single product page before proceeding when the shipping guide denies access.
  if (guideDenied) await worker(1);
  await Promise.all([worker(), worker()]);
  return results;
}
