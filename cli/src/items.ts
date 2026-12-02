/** "## " headings split a brief into items; what comes before the first is
 *  shared. Fewer than two headings: not a brief in items. */
export function splitItems(text: string): { shared: string; items: Array<{ title: string; detail: string }> } {
  const items: Array<{ title: string; detail: string }> = [];
  let shared = "";
  let cur: { title: string; lines: string[] } | null = null;
  for (const line of text.split("\n")) {
    const h = /^##\s+(.+?)\s*$/.exec(line);
    if (h) {
      if (cur) items.push({ title: cur.title, detail: cur.lines.join("\n").trim() });
      cur = { title: h[1], lines: [] };
    } else if (cur) cur.lines.push(line);
    else shared += `${line}\n`;
  }
  if (cur) items.push({ title: cur.title, detail: cur.lines.join("\n").trim() });
  return { shared: shared.trim(), items };
}
