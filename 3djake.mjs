import { removedOffer } from "./offerta-rimossa.mjs";
import { setTimeout as pause } from "node:timers/promises";

const origin = "https://www.3djake.it";
const shippingURL = origin + "/info/spedizione-consegna-ordine";
const italianMonths = [
  "gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno",
  "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"
];
const romeDay = new Intl.DateTimeFormat("sv-SE", {
  year: "numeric", month: "2-digit", day: "2-digit", timeZone: "Europe/Rome"
});

function cents(value) {
  const match = /^(\d+)(?:[.,](\d{1,2}))?$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const amount = Number(match[1]) * 100 + Number((match[2] ?? "").padEnd(2, "0"));
  return Number.isSafeInteger(amount) && amount <= 10_000_000 ? amount : null;
}

function plainText(html) {
  return html.replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

function restockDate(html) {
  const notice = html.match(/<p\b[^>]*\bclass="[^"]*\bp-delivery__stock\b[^"]*"[^>]*>([\s\S]*?)<\/p>/i)?.[1];
  if (!notice) return null;
  const match = /^In magazzino dal giorno (\d{1,2}) ([a-z]+)(?: (\d{4}))?$/i.exec(plainText(notice));
  if (!match) return null;
  const day = Number(match[1]);
  const month = italianMonths.indexOf(match[2].toLowerCase()) + 1;
  if (!month || day < 1 || day > 31) return null;
  const today = romeDay.format(new Date());
  const monthDay = `${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  const year = match[3] ?? Number(today.slice(0, 4)) + Number(monthDay < today.slice(5));
  const date = `${year}-${monthDay}`;
  const parsed = new Date(`${date}T00:00:00.000Z`);
  return date >= today && Number.isFinite(parsed.getTime()) && parsed.getUTCDate() === day ? date : null;
}

export function readJakeTariff(html) {
  const table = [...html.matchAll(/<table\b[^>]*>[\s\S]*?<\/table>/gi)]
    .map(([markup]) => plainText(markup))
    .find(text => /Valore della merce/i.test(text) && /Costi di spedizione/i.test(text));
  const match = table?.match(/\bItalia\s+da €\s*([\d.,]+)\s+gratis\s+da €\s*0,00\s+€\s*([\d.,]+)/i);
  const freeFrom = cents(match?.[1]);
  const standard = cents(match?.[2]);
  return freeFrom > 0 && standard > 0 ? { freeFrom, standard } : null;
}

export function readJakeOffer(html, expected, tariff, stock) {
  for (const [, json] of html.matchAll(/<script\b[^>]*\btype=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    let node;
    try { node = JSON.parse(json); } catch { continue; }
    if (node?.["@type"] !== "Product" || node.brand?.name !== "Bambu Lab" ||
        (expected.ean && String(node.gtin13) !== expected.ean) || node.sku !== "BL-" + expected.mpn) continue;
    const offer = node.offers;
    const price = cents(offer?.price);
    const availability = stock(offer?.availability);
    if (!(price > 0) || offer?.priceCurrency !== "EUR" || availability === "unknown") continue;
    if (new URL(offer.url, origin).href !== expected.url) continue;

    const details = offer.shippingDetails;
    const rate = details?.shippingRate;
    const surchargeText = html.match(/<[^>]+class="[^"]*p-delivery__msg--goods[^"]*"[^>]*>([\s\S]*?)<\/div>/i)?.[1];
    const extra = surchargeText
      ? cents(plainText(surchargeText).match(/Merci ingombranti:\s.*?€\s*([\d.,]+)\s*\/\s*pezzo/i)?.[1])
      : 0;
    const expectedRate = tariff && extra !== null ? (price >= tariff.freeFrom ? 0 : tariff.standard) + extra : null;
    const shipping = expectedRate !== null && details?.shippingDestination?.addressCountry === "IT" &&
      rate?.currency === "EUR" && cents(rate.value) === expectedRate ? { ...tariff, surcharge: extra } : null;
    const restock = availability === "preorder" || availability === "out_of_stock" ? restockDate(html) : null;
    return { cents: price, availability, shipping, ...(restock ? { restockDate: restock } : {}) };
  }
  return null;
}

export async function syncJake(products, readPage, stock) {
  const updates = {};
  const pending = [...products];
  if (!pending.every(({jake}) => new URL(jake.url).origin === origin)) throw new Error("Mercato 3DJake non valido");
  let tariff;
  let stopped = false;
  const reportFailure = (url, error) => {
    console.warn(`3DJake  ${new URL(url).pathname}  ${error.status ? "HTTP " + error.status : error.cause?.code ?? error.message}`);
    if (error.status === 403 || error.status === 429) stopped = true;
  };
  try {
    tariff = readJakeTariff(await readPage(shippingURL, origin));
    if (!tariff) console.warn("3DJake  tariffa standard italiana non riconosciuta");
  } catch (error) {
    reportFailure(shippingURL, error);
  }
  async function worker() {
    while (!stopped && pending.length) {
      const {id, jake} = pending.shift();
      try {
        const offer = readJakeOffer(await readPage(jake.url, origin), jake, tariff, stock);
        if (offer) updates[id] = offer;
        if (!offer || !offer.shipping) console.warn(`3DJake  ${id}  ${offer ? "spedizione da verificare" : "offerta non riconosciuta"}`);
      } catch (error) {
        const removed = removedOffer(error);
        if (removed) updates[id] = removed;
        reportFailure(jake.url, error);
      }
      if (!stopped && pending.length) await pause(650);
    }
  }
  await Promise.all(Array.from({length: 3}, worker));
  return updates;
}
