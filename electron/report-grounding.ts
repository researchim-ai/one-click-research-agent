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
  const cited = evidence.split("\n").filter(row => links.some(link => row.includes(link)))
  const supported = new Set(cited.flatMap(factors))
  for (const factor of factors(text)) {
    if (!supported.has(factor)) throw new Error("Unsupported multiplier or range: " + factor)
  }
  // Decimal and percentage intervals also need a single source interval.
  // Never infer an envelope from results on different datasets or models.
  const ranges = (s:string) => {
    const plain = s.replace(/\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g, "")
    return [...plain.matchAll(/(?<![\p{L}\d.,])(\d+(?:[.,]\d+)?)\s*(%?)\s*[-–—]\s*(\d+(?:[.,]\d+)?)(?!\d|[.,]\d)\s*(%?)/gu)]
      .filter(m=>m[2] || m[4] || /[.,]/.test(m[1]+m[3]))
      .map(m=>(m[1]+"-"+m[3]+(m[2]||m[4])).replace(/,/g,"."))
  }
  const intervals = new Set(cited.flatMap(ranges))
  for (const range of ranges(text)) {
    if (!intervals.has(range)) throw new Error("Unsupported numeric range: "+range)
  }
}

export function parseGroundedSynthesis(
  response: string,
  evidence: string,
): { tldr: string[]; conclusion: string; comparisons?: unknown[] } {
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
  return { tldr, conclusion, ...(Array.isArray(obj.comparisons) ? {comparisons:obj.comparisons} : {}) };
}

// Prefer qualitative explanations. Accept explicit percentages and bit depths
// only when the same unit occurs in this pair. Never mine digits from URLs,
// model names, or other studies. Reject derived ranges and unlabelled values.
function groundedReason(reason: string, observations: string) {
  if (!/\d/.test(reason)) return true
  if (/\d\s*%?\s*[-–—]\s*\d/.test(reason)) return false
  const units = /(?<![\p{L}\d.,])(\d+(?:[.,]\d+)?)\s*(%|[- ]?(?:bits?|бит[а-я]*)(?!\p{L}))/giu
  const key = (n:string,u:string) => n.replace(',','.')+(u==='%'?'%':'bit')
  const known = new Set([...observations.matchAll(units)].map(m=>key(m[1],m[2])))
  const remainder = reason.replace(/(\d+) (и|and) (?=\d+[- ]?(?:бит|bit))/giu,'$1 bit $2 ')
    .replace(units,(full,n,u)=>known.has(key(n,u))?'':full)
  return !/\d/.test(remainder)
}

// Resolve only single-source observations actually supplied to this inference.
// The model selects a pair and explains it. Values and links come from the ledger.
export function comparisonBlock(input: unknown, evidence: string, ru: boolean, distinctWorks?: (a:string,b:string)=>boolean): string[] {
  if (!Array.isArray(input)) return []
  const claims = new Map<string, {text:string; claim:string; source:string; url:string}>()
  for (const line of evidence.split('\n')) {
    const m = line.match(/^\[[^\]]+\] \[(C-[\w-]+)\] (.+) \[([a-f0-9]{10})\]\((https?:\/\/[^\s)]+)\)$/)
    if (!m || /\]\(|https?:\/\//i.test(m[2])) continue
    claims.set(m[1], {claim:m[2], text: m[2]+' ['+m[3]+']('+m[4]+')', source:m[3], url:m[4].split('#')[0]})
  }
  const lines: string[] = []
  const seen = new Set<string>()
  for (const pair of input.slice(0,12)) {
    const a=claims.get(pair?.left), b=claims.get(pair?.right)
    if (!a || !b || a.source===b.source || a.url===b.url || distinctWorks?.(a.source,b.source)===false) continue
    const key=[a.source,b.source].sort().join('/')
    const reason=typeof pair.reason==='string' ? pair.reason.replace(/\s+/g,' ').trim() : ''
    if (seen.has(key) || reason.length<12 || reason.length>480 || /[<>\[\]`]|https?:|www\./i.test(reason)) continue
    if (!groundedReason(reason, a.claim+'\n'+b.claim)) continue
    const label=pair.relation==='different_settings' ? (ru?'Разные условия':'Different settings')
      : pair.relation==='divergent' ? (ru?'Возможное расхождение':'Possible disagreement')
      : pair.relation==='consistent' ? (ru?'Сходные результаты':'Consistent findings') : ''
    if (!label) continue
    lines.push('**'+label+'**. '+reason, '', '- '+a.text, '- '+b.text, '')
    seen.add(key)
    if (seen.size===3) break
  }
  return lines.length ? [ru?'## Сопоставление результатов':'## Comparing results','',...lines] : []
}
