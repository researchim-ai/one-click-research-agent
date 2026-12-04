export const QWEN4_MIN_BACKEND_BUILD = 12969;

/** Custom/unknown tags are checked by the backend at load time. */
export function isKnownUnsupportedQwen4Backend(tag?: string | null): boolean {
  return Boolean(
    tag && /^b\d+$/.test(tag) && Number(tag.slice(1)) < QWEN4_MIN_BACKEND_BUILD,
  );
}
