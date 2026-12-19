/**
 * Strips credentials from text bound for logs, the state DB or `status`:
 * bearer tokens, JWTs, and `token=`, `password=` and signature parameters such as the
 * ones on Karakeep asset URLs and presigned storage URLs.
 */
export function redact(text: string): string {
  return text
    .replace(/(Bearer\s+)[^\s"',]+/gi, "$1[redacted]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[redacted-jwt]")
    .replace(
      /(\b(?:token|access_token|refresh_token|apikey|api_key|password|signature|x-amz-signature|x-amz-credential|sig)=)[^&\s"']+/gi,
      "$1[redacted]",
    );
}

export function errorMessage(e: unknown): string {
  return redact(e instanceof Error ? e.message : String(e));
}
