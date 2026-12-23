export interface ReleaseAsset {
  name: string;
  browser_download_url: string;
  size: number;
  digest?: string;
}

export function hasBinaryAssets(release: any): boolean {
  return (
    Array.isArray(release?.assets) &&
    release.assets.some(
      (a: any) =>
        !a.name.startsWith("cudart-") &&
        /-bin-.*\.(zip|tar\.gz|tgz)$/.test(a.name),
    )
  );
}

function matchAsset(
  assets: ReleaseAsset[],
  variant: string,
): ReleaseAsset | null {
  return assets.find((a) => a.name.includes(`-bin-${variant}.`)) ?? null;
}

/**
 * Resolve a variant token to a concrete release asset.
 *
 * Most tokens map 1:1 to an asset name ("win-vulkan-x64", "win-cpu-x64", …). CUDA tokens are
 * carried as *major-only* ("win-cuda-12-x64" / "win-cuda-13-x64") because llama.cpp bumps the CUDA
 * minor version across releases (12.4, 13.1 → 13.3, …). A hardcoded minor would silently miss the
 * CUDA build and cascade all the way down to the slow CPU build. So for a major-only CUDA token we
 * pick the newest matching minor asset that actually exists in the release and report back its
 * concrete variant (e.g. "win-cuda-13.3-x64") so cudart download + .variant stay in sync.
 */
export function resolveAsset(
  assets: ReleaseAsset[],
  variant: string,
  kind: "server" | "cudart" = "server",
): { asset: ReleaseAsset; variant: string } | null {
  // Runtime archives share the same -bin-variant suffix and are listed first
  // by GitHub. They must never win the server selection (or vice versa).
  assets = assets.filter(
    (a) => a.name.startsWith("cudart-") === (kind === "cudart"),
  );
  const exact = matchAsset(assets, variant);
  if (exact) return { asset: exact, variant };

  const major = variant.match(/^(win|ubuntu)-cuda-(\d+)-(x64|arm64)$/);
  if (major) {
    const re = new RegExp(
      `-bin-(${major[1]}-cuda-${major[2]}\\.(\\d+)-${major[3]})\\.`,
    );
    let best: { asset: ReleaseAsset; variant: string; minor: number } | null =
      null;
    for (const a of assets) {
      const m = a.name.match(re);
      if (m) {
        const minor = parseInt(m[2], 10);
        if (!best || minor > best.minor)
          best = { asset: a, variant: m[1], minor };
      }
    }
    if (best) return { asset: best.asset, variant: best.variant };
  }
  return null;
}
