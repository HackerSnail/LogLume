/** Preserve UTF-16 match boundaries, and keep even a very late match
 * near the left edge. The caller retains the full sample for search/title. */
export function markedPreview(code: Element, text: string, [start, end]: [number, number]): void {
  const mark = document.createElement("mark");
  mark.textContent = text.slice(start, end);
  const lead = Array.from(text.slice(0, start).replaceAll("\t", " "));
  let width = 0;
  let first = lead.length;
  while (first > 0) {
    width += lead[first - 1].charCodeAt(0) < 256 ? 1 : 2;
    if (width > 14) break;
    first--;
  }
  code.append((first ? "…" : "") + lead.slice(first).join(""), mark, text.slice(end));
}
