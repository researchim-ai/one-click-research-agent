/** Keep complete claims and give every plan section a turn before taking more from one. */
export function synthesisEvidence<T>(
  groups: T[][],
  format: (row: T) => string,
  maxChars = 8000,
): string {
  const queues = groups.map((g) => [...g]),
    selected: string[] = [];
  let used = 0;
  while (queues.some((g) => g.length)) {
    for (const queue of queues) {
      if (!queue.length) continue;
      const line = format(queue.shift()!);
      if (used + line.length + 1 > maxChars) continue;
      selected.push(line);
      used += line.length + 1;
    }
  }
  const total = groups.reduce((n, g) => n + g.length, 0);
  return `Evidence scope: ${selected.length} of ${total} supplied claims fit this synthesis. A subset cannot establish exhaustive coverage or absence of other findings.\n\n${selected.join("\n")}`;
}

/** Fail closed on invented links or uncited takeaways; this is not an entailment check. */
export function hasGroundedSynthesisCitations(
  tldr: string[],
  conclusion: string,
  evidence: string,
): boolean {
  const links = (text: string) =>
    text.match(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g) ?? [];
  const allowed = new Set(links(evidence));
  if (!allowed.size || !tldr.length) return false;
  // A known link elsewhere must not hide an unresolved/invented source ID.
  if (
    [...tldr, conclusion].some((text) =>
      /\[[^\]\n]*\b[a-f0-9]{10}\b[^\]\n]*\](?!\()/i.test(text)
      || /\[C-[^\]\n]+\](?!\()/i.test(text),
    )
  )
    return false;
  if (!tldr.every((text) => links(text).some((link) => allowed.has(link))))
    return false;
  if (conclusion && !links(conclusion).some((link) => allowed.has(link)))
    return false;
  return [...tldr, conclusion].every((text) =>
    links(text).every((link) => allowed.has(link)),
  );
}

/** Restore only unambiguous IDs/URLs from the evidence supplied to this call.
 * No URL guessing, registry widening or conversion of bare claim IDs into sources.
 */
export function restoreSynthesisCitationLinks(
  text: string,
  evidence: string,
): string {
  const byId = new Map<string, Set<string>>();
  const byUrl = new Map<string, Set<string>>();
  for (const match of evidence.matchAll(
    /\[([a-f0-9]{10})\]\((https?:\/\/[^\s)]+)\)/g,
  )) {
    const links = byId.get(match[1]) ?? new Set<string>();
    links.add(match[0]);
    byId.set(match[1], links);
    const urlLinks = byUrl.get(match[2]) ?? new Set<string>();
    urlLinks.add(match[0]);
    byUrl.set(match[2], urlLinks);
  }
  // A correct explicit URL may have a descriptive or claim-ID display label.
  // Canonicalize it only when that exact URL identifies one supplied source.
  // An invented source ID must not be hidden by this display-label repair.
  const labeled = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (original, label: string, url: string) => {
    if (/^[a-f0-9]{10}$/i.test(label)) return original;
    const links = byUrl.get(url);
    return links?.size === 1 ? [...links][0] : original;
  });
  return labeled.replace(/\[([a-f0-9]{10})\](?!\()/g, (original, id: string) => {
    const links = byId.get(id);
    return links?.size === 1 ? [...links][0] : original;
  });
}

// Keep a multiplier or a range tied to a single cited evidence row. Separate
// measurements on different hardware cannot justify an invented range.
function checkMultipliers(text: string, evidence: string) {
  const links = text.match(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g) ?? []
  const factors = (s: string) => {
    const plain = s.replace(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g, "")
    return [...plain.matchAll(/(\d+(?:[.,]\d+)?)(?:\s*[-–—]\s*(\d+(?:[.,]\d+)?))?\s*(?:×|[xх](?![\p{L}\d])|(?:раз(?:а)?|times)(?!\p{L}))/giu)]
      .map(m => [m[1],m[2]].filter(Boolean).join("-").replace(/,/g, "."))
  }
  const supported = new Set(evidence.split("\n").filter(row => links.some(link => row.includes(link))).flatMap(factors))
  for (const factor of factors(text)) {
    if (!supported.has(factor)) throw new Error("Unsupported multiplier or range: " + factor)
  }
}

export function parseGroundedSynthesis(
  response: string,
  evidence: string,
): { tldr: string[]; conclusion: string } {
  const start = response.indexOf("{"),
    end = response.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("Missing synthesis JSON");
  const obj = JSON.parse(response.slice(start, end + 1));
  const tldr = Array.isArray(obj?.tldr)
    ? obj.tldr
        .filter((x: unknown) => typeof x === "string")
        .map((x: string) =>
          restoreSynthesisCitationLinks(
            x.replace(/\s+/g, " ").trim(),
            evidence,
          ),
        )
        .filter(Boolean)
        .slice(0, 6)
    : [];
  const conclusion =
    typeof obj?.conclusion === "string"
      ? restoreSynthesisCitationLinks(obj.conclusion.trim(), evidence)
      : "";
  if (!conclusion || !hasGroundedSynthesisCitations(tldr, conclusion, evidence))
    throw new Error("Missing, renamed or unknown source citations");
  for (const item of [...tldr, conclusion]) checkMultipliers(item, evidence)
  return { tldr, conclusion };
}
