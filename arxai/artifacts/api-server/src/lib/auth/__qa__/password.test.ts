// Password hashing: scrypt round-trip, legacy cost still verifies, tampering
// and malformed hashes fail closed. Pure; no database.
//
// Run: node --import tsx --test src/lib/auth/__qa__/password.test.ts (CI: test:fast-unit)

import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, scryptSync } from "node:crypto";
import { hashPassword, verifyPassword } from "../password.js";

test("hash round-trips, is salted, and records its cost", () => {
  const a = hashPassword("correct horse battery");
  const b = hashPassword("correct horse battery");
  assert.notEqual(a, b, "a fresh salt each time");
  assert.match(a, /^scrypt\$65536\$8\$1\$[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+$/);
  assert.equal(verifyPassword("correct horse battery", a), true);
  assert.equal(verifyPassword("correct horse batterY", a), false);
  assert.equal(verifyPassword("", a), false);
});

test("short passwords are refused at hashing", () => {
  assert.throws(() => hashPassword("1234567"), /at least 8/);
  assert.throws(() => hashPassword(undefined as unknown as string), /at least 8/);
});

test("an older, cheaper hash (N=2^14) still verifies", () => {
  const salt = randomBytes(16);
  const hash = scryptSync("legacy-password", salt, 64, { N: 16384, r: 8, p: 1 });
  const stored = ["scrypt", "16384", "8", "1", salt.toString("base64"), hash.toString("base64")].join("$");
  assert.equal(verifyPassword("legacy-password", stored), true);
  assert.equal(verifyPassword("other-password", stored), false);
});

test("tampered and malformed hashes fail closed, never throw", () => {
  const good = hashPassword("s3cret-pass");
  const parts = good.split("$");
  const flip = (i: number, v: string) => parts.map((p, j) => (j === i ? v : p)).join("$");
  for (const stored of [
    null, undefined, "", "plain-text", "bcrypt$10$abc", good.replace(/^scrypt/, "scrypy"),
    flip(1, "abc"), flip(1, "1000"), flip(5, Buffer.from("x".repeat(64)).toString("base64")),
    good + "$extra", parts.slice(0, 5).join("$"),
  ]) {
    assert.equal(verifyPassword("s3cret-pass", stored as string), false, String(stored).slice(0, 30));
  }
});
