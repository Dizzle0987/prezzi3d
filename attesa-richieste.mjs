export function retryDelay(retryAfter) {
  const parsed = /^\d+$/.test(retryAfter ?? "")
    ? Number(retryAfter) * 1000
    : Date.parse(retryAfter ?? "") - Date.now();
  return Number.isFinite(parsed) ? Math.max(1000, parsed) : 60000;
}
