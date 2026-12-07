/**
 * Related links that share themselves out evenly.
 *
 * Taking the first eight matches pointed every page at the same eight, leaving
 * most keyword pages with a single inbound link. Starting from the page's own
 * position and wrapping round gives every page in a group the same number.
 * Mirrors asb-ascend/src/lib/relatedPages.ts.
 */
export const relatedPages = (pages, page, matches, count = 8) => {
  const index = pages.findIndex((item) => item.slug === page.slug);
  const ring = [...pages.slice(index + 1), ...pages.slice(0, Math.max(index, 0))];
  // Two slots always go to the next pages, so a one-page town is linked as well.
  const close = ring.filter(matches).slice(0, count - 2);
  const fill = ring.filter((item) => !close.includes(item)).slice(0, count - close.length);
  return [...close, ...fill];
};
