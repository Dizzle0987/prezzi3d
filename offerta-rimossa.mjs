export function removedOffer(error) {
  return error.status === 404 || error.status === 410
    ? { cents: null, availability: "out_of_stock", removed: true } : null;
}
