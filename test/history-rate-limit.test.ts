import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("historical fetch and rate limits without contacting a bank", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bankmcp-history-"));
  const old = { DATA_DIR: process.env.DATA_DIR, EB_APP_ID: process.env.EB_APP_ID, EB_PRIVATE_KEY: process.env.EB_PRIVATE_KEY, EB_API_BASE: process.env.EB_API_BASE };
  const oldFetch = globalThis.fetch;
  const oldNow = Date.now;
  let now = Date.UTC(2026, 11, 7, 12);
  try {
    process.env.DATA_DIR = dir;
    process.env.EB_APP_ID = "00000000-0000-4000-8000-000000000001";
    process.env.EB_PRIVATE_KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    process.env.EB_API_BASE = "https://bank.invalid";
    Date.now = () => now;
    const { eb, EnableBankingError, sessionLost } = await import("../src/enablebanking.ts");
    const calls: URL[] = [];
    let response: () => Response = () => Response.json({ transactions: [], continuation_key: "next" });
    globalThis.fetch = async (input, _init) => {
      calls.push(new URL(input instanceof Request ? input.url : input));
      return response();
    };
    await t.test("default fetch preserves requested range and omits strategy", async () => {
      await eb.getTransactionPage("one", { dateFrom: "2026-01-01", dateTo: "2026-12-07" });
      const url = calls.at(-1)!;
      assert.equal(url.searchParams.get("date_from"), "2026-01-01");
      assert.equal(url.searchParams.get("date_to"), "2026-12-07");
      assert.equal(url.searchParams.has("strategy"), false);
    });
    await t.test("longest uses lower date hint, no upper date and continues even if page is empty", async () => {
      const page = await eb.getTransactionPage("one", { dateFrom: "2026-01-01", dateTo: "2026-12-07", strategy: "longest" });
      assert.deepEqual(page.transactions, []);
      assert.equal(page.continuation_key, "next");
      assert.equal(calls.at(-1)!.searchParams.get("strategy"), "longest");
      assert.equal(calls.at(-1)!.searchParams.get("date_from"), "2026-01-01");
      assert.equal(calls.at(-1)!.searchParams.has("date_to"), false);
      await eb.getTransactionPage("one", { strategy: "longest", continuationKey: page.continuation_key });
      assert.equal(calls.at(-1)!.searchParams.get("continuation_key"), "next");
      assert.equal(calls.at(-1)!.searchParams.has("date_from"), false);
    });
    await t.test("429 respects Retry-After, blocks repeated network calls, preserves consent and scopes to endpoint", async () => {
      response = () => Response.json({ error: "ASPSP_RATE_LIMIT_EXCEEDED" }, { status: 429, headers: { "Retry-After": "120" } });
      await assert.rejects(eb.getTransactionPage("one"), (err: unknown) => err instanceof EnableBankingError && err.rateLimited && !err.consentGone && err.retryAfterSeconds === 120);
      const n = calls.length;
      assert.equal(await sessionLost("test-session", new EnableBankingError(429, JSON.stringify({ error: "ASPSP_RATE_LIMIT_EXCEEDED" }))), undefined);
      assert.equal(calls.length, n, "rate limiting must not trigger a consent-status request");
      await assert.rejects(eb.getTransactionPage("one"), (err: unknown) => err instanceof EnableBankingError && err.rateLimited);
      assert.equal(calls.length, n);
      response = () => Response.json({ balances: [] });
      await eb.getBalances("one");
      assert.equal(calls.length, n + 1);
      response = () => Response.json({ transactions: [] });
      await eb.getTransactionPage("two");
      assert.equal(calls.length, n + 2);
      now += 121000;
      await eb.getTransactionPage("one");
      assert.equal(calls.length, n + 3);
    });
    await t.test("date-form Retry-After and six-hour fallback", async () => {
      response = () => Response.json({}, { status: 429, headers: { "Retry-After": new Date(now + 60000).toUTCString() } });
      await assert.rejects(eb.getTransactionPage("three"), (err: unknown) => err instanceof EnableBankingError && err.retryAfterSeconds === 60);
      let n = calls.length;
      await assert.rejects(eb.getTransactionPage("three"));
      assert.equal(calls.length, n);
      response = () => Response.json({}, { status: 429 });
      await assert.rejects(eb.getTransactionPage("four"));
      n = calls.length;
      now += 5 * 3600000;
      await assert.rejects(eb.getTransactionPage("four"), (err: unknown) => err instanceof EnableBankingError && err.retryAfterSeconds === 3600);
      assert.equal(calls.length, n);
      now += 3600000;
      response = () => Response.json({ transactions: [] });
      await eb.getTransactionPage("four");
      assert.equal(calls.length, n + 1);
    });
  } finally {
    globalThis.fetch = oldFetch;
    Date.now = oldNow;
    for (const [k,v] of Object.entries(old)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  }
});
