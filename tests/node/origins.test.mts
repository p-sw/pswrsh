// Unit tests for parsePublicOrigin (src/server/origins.ts): how PSWRSH_PUBLIC_ORIGIN is read.
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DEFAULT_PUBLIC_ORIGIN, parsePublicOrigin } from "../../src/server/origins.ts";

describe("parsePublicOrigin", () => {
  test("unset -> the default public origin", () => {
    assert.equal(parsePublicOrigin(undefined), DEFAULT_PUBLIC_ORIGIN);
  });

  for (const value of ["", "   "]) {
    test(`${JSON.stringify(value)} -> no public origin`, () => assert.equal(parsePublicOrigin(value), null));
  }

  for (const [value, expected] of [
    ["https://ssh.example.com", "https://ssh.example.com"],
    ["https://ssh.example.com/", "https://ssh.example.com"],
    ["  https://ssh.example.com  ", "https://ssh.example.com"],
    ["https://ssh.example.com:8443", "https://ssh.example.com:8443"],
    ["http://ssh.example.com", "http://ssh.example.com"],
  ] as const) {
    test(`${JSON.stringify(value)} -> ${expected}`, () => assert.equal(parsePublicOrigin(value), expected));
  }

  // Each of these would never equal a browser's Origin header, so it is refused rather than
  // silently allowing nothing.
  for (const value of [
    "ssh.example.com",
    "https://ssh.example.com/path",
    "https://ssh.example.com?x=1",
    "https://ssh.example.com:443",
    "https://SSH.example.com",
    "https://user@ssh.example.com",
    "ftp://ssh.example.com",
    "not a url",
  ]) {
    test(`${JSON.stringify(value)} -> throws`, () => assert.throws(() => parsePublicOrigin(value), /PSWRSH_PUBLIC_ORIGIN/));
  }
});
