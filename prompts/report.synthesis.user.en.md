Research topic: "{{topic}}".
Below are supported evidence claims (from read sources).
Synthesize across all of it STRICTLY in English:
1) "tldr" — 1–6 concise, cited key takeaways about the topic overall (each ≤ 25 words);
2) "conclusion" — a coherent, cited conclusion (1–3 short paragraphs, at most 150 words): main trends, what is established, open problems and directions.
Rely only on the provided claims; do not invent.
Return ONLY JSON: {"tldr": ["...", "..."], "conclusion": "..."}.

Claims:
{{evidence}}
Every factual takeaway and the conclusion must cite the supplied evidence. Exact short source IDs such as [0123456789] are accepted: the application restores their URLs from the supplied registry. Do not confuse source IDs with claim IDs C-… or invent IDs/URLs. A limited set of claims cannot establish field-wide consensus or absence of other evidence. Keep conflicts, uncertainty and scope visible; return fewer takeaways if needed. Do not add text outside the JSON.
