const origin = "https://www.3ditalyshop.it";
const standardVatPercent = 22;

export function readDiTalyOffer(html, expected, checkedPrice, stock) {
  const mpn = expected.ditaly.mpn ?? expected.jake?.mpn;
  if (!mpn) return null;
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let node;
    try { node = JSON.parse(json); } catch { continue; }
    if (!Array.isArray(node?.["@graph"])) continue;
    for (const product of node["@graph"]) {
      if (product["@type"] !== "Product" || product.url !== expected.ditaly.url ||
          product.sku?.trim().toUpperCase() !== mpn.toUpperCase()) continue;
      if (!Array.isArray(product.offers) || product.offers.length !== 1) continue;
      const [offer] = product.offers;
      if (offer.url !== product.url || !Array.isArray(offer.priceSpecification)) continue;
      const specifications = offer.priceSpecification.filter(spec => spec["@type"] === "UnitPriceSpecification");
      if (specifications.length !== 1) continue;
      const [spec] = specifications;
      const unit = checkedPrice(spec.price, spec.priceCurrency);
      const availability = stock(offer.availability);
      if (unit === null || availability === "unknown" || typeof spec.valueAddedTaxIncluded !== "boolean") continue;
      const netCents = spec.valueAddedTaxIncluded ? null : unit;
      const cents = netCents === null ? unit : Math.round(netCents * (100 + standardVatPercent) / 100);
      return { cents, netCents, vatPercent: standardVatPercent, availability, url: product.url };
    }
  }
  return null;
}

export async function syncDiTaly(products, readPage, checkedPrice, stock) {
  const pending = [...products];
  const updates = {};
  let stopped = false;
  async function worker() {
    while (!stopped && pending.length) {
      const product = pending.shift();
      const {url} = product.ditaly;
      const target = new URL(url);
      if (target.origin !== origin || !target.pathname.startsWith("/prodotto/")) continue;
      try {
        const offer = readDiTalyOffer(await readPage(url, origin), product, checkedPrice, stock);
        if (offer) updates[product.id] = offer;
        else console.warn(`3DiTALY Shop  ${product.id}  offerta non riconosciuta`);
      } catch (error) {
        console.warn(`3DiTALY Shop  ${product.id}  ${error.status ? "HTTP " + error.status : error.cause?.code ?? error.message}`);
        if (error.status === 403 || error.status === 429) stopped = true;
      }
    }
  }
  await Promise.all([worker(), worker()]);
  return updates;
}
