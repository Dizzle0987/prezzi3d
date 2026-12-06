const store = "https://www.galaxus.it";
const shippingPath = "/it/guide/28";
const productIds = new Set([
  "63895389", "63895388", "69464806", "53993552", "53798907", "54230233",
  "69488131", "71219660", "69488130", "52436109", "69488128", "72095473",
  "72590947", "72095535", "69488129", "73916353", "68530508", "72590938",
  "72095494", "72590942", "69487428", "52436103", "37002427", "37002420",
  "46162442", "54588656", "52436089", "52436131", "54588654", "52436086",
  "52436163", "54588653", "52436152", "54588652", "52436164", "52436151",
  "56948509"
]);

export default {
  async fetch(request) {
    if (request.method !== "GET") return new Response(null, { status: 405 });
    const url = new URL(request.url);
    const productId = /^\/it\/s1\/product\/bambu-lab-[a-z0-9-]+-(\d+)$/.exec(url.pathname)?.[1];
    if (url.search || (url.pathname !== shippingPath && !productIds.has(productId))) {
      return new Response(null, { status: 404 });
    }

    try {
      const upstream = await fetch(store + url.pathname, {
        redirect: "manual",
        headers: { accept: "text/html", "accept-language": "it-IT,it;q=0.9" },
        signal: AbortSignal.timeout(18000)
      });
      if (!upstream.ok) {
        await upstream.body?.cancel();
        return new Response(null, { status: upstream.status >= 400 ? upstream.status : 502 });
      }
      if (!upstream.headers.get("content-type")?.startsWith("text/html")) {
        await upstream.body?.cancel();
        return new Response(null, { status: 502 });
      }
      return new Response(upstream.body, {
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff"
        }
      });
    } catch {
      return new Response(null, { status: 502 });
    }
  }
};
