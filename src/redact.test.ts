import { expect, test } from "bun:test";
import { redact } from "./redact";

test("redact: removes bearer tokens, JWTs and signed-URL query secrets", () => {
  const raw =
    "GET https://k.example.com/api/assets/x?token=abc123&w=1 failed; " +
    "Authorization: Bearer sk-secret-value; jwt eyJhbGciOi.eyJzdWIiOi.c2lnbmF0dXJl; " +
    "put https://s3.example.com/b?X-Amz-Signature=deadbeef&X-Amz-Expires=60";
  const out = redact(raw);
  for (const secret of ["abc123", "sk-secret-value", "eyJhbGciOi", "deadbeef"]) {
    expect(out).not.toContain(secret);
  }
  expect(out).toContain("w=1");
  expect(out).toContain("X-Amz-Expires=60");
});
