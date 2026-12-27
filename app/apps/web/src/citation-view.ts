type CitationCandidate = { id?: unknown; title?: string };

/**
 * Keep the model's original numbering when showing sources.
 *
 * Retrieval may return several candidates, but only the K labels written in
 * the answer are actual references. Re-numbering a filtered list would make
 * [K2] look like [K1], so carry the original number alongside the citation.
 */
export function citedCitations<T extends CitationCandidate>(content: unknown, citations: T[] | undefined) {
  const used = [...String(content || "").matchAll(/\[K(\d+)\]/g)]
    .map(match => Number(match[1]))
    .filter((value, index, all) => value > 0 && all.indexOf(value) === index);
  return used.flatMap(k => citations?.[k - 1] ? [{ k, cite: citations[k - 1] }] : []);
}
