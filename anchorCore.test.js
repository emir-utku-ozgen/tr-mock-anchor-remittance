"use strict";

/**
 * Conformance tests for the vendored shared anchor core (anchorCore.js).
 * These assert the same behaviour Ferry's TypeScript lib/anchorCore tests
 * assert, so the two deployments cannot silently drift apart:
 *   - pricing math (buy = (sell - fee) * rate, fee-inclusive total_price)
 *   - float-safe rounding
 *   - FX validation: wrong pair / implausible rate / stale date rejected,
 *     v2 -> v1 fallback, NO fixed-number fallback, cache within TTL.
 */

const { test } = require("node:test");
const assert = require("node:assert");
const {
  priceEurcToTry,
  roundTo,
  getEurTryReferenceRate,
  resetEurTryRateCache,
  MAX_RATE_AGE_MS,
} = require("./anchorCore");

function makeFetch(handlers) {
  return async (url) => {
    for (const needle of Object.keys(handlers)) {
      if (url.includes(needle)) {
        const body = await handlers[needle]();
        if (body instanceof Error) throw body;
        return { ok: true, status: 200, json: async () => body };
      }
    }
    throw new Error(`unexpected url ${url}`);
  };
}

const today = () => new Date().toISOString().slice(0, 10);

test("roundTo avoids floating-point drift", () => {
  assert.strictEqual(roundTo(0.1 + 0.2, 7), 0.3);
  assert.strictEqual(roundTo(1.005, 2), 1.01);
});

test("priceEurcToTry: buy = (sell - fee) * rate", () => {
  const p = priceEurcToTry({ referenceRate: 55, sellAmount: 100 });
  assert.strictEqual(p.sellAmount, "100.0000000");
  assert.strictEqual(p.feeString, "0.5000000");
  assert.strictEqual(p.buyAmount, "5472.5000000");
  assert.strictEqual(p.price, "55.0000000");
});

test("priceEurcToTry: total_price round-trips within SEP-38 tolerance", () => {
  const p = priceEurcToTry({ referenceRate: 55.0372, sellAmount: 0.3 });
  const mult = 1e7;
  const lhs = Math.round((Number(p.sellAmount) / Number(p.totalPrice)) * mult) / mult;
  const rhs = Math.round(Number(p.buyAmount) * mult) / mult;
  assert.ok(Math.abs(lhs - rhs) < 1e-5, `${lhs} vs ${rhs}`);
});

test("getEurTryReferenceRate uses Frankfurter v2 on success", async () => {
  resetEurTryRateCache();
  const f = makeFetch({ "/v2/rate/EUR/TRY": () => ({ date: today(), base: "EUR", quote: "TRY", rate: 55.12 }) });
  const res = await getEurTryReferenceRate(f);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.rate.source, "frankfurter-v2");
  assert.strictEqual(res.rate.rate, 55.12);
});

test("getEurTryReferenceRate falls back to v1 when v2 fails", async () => {
  resetEurTryRateCache();
  const f = makeFetch({
    "/v2/rate/EUR/TRY": () => new Error("v2 down"),
    "/v1/latest": () => ({ base: "EUR", date: today(), rates: { TRY: 54.9 } }),
  });
  const res = await getEurTryReferenceRate(f);
  assert.strictEqual(res.ok, true);
  assert.strictEqual(res.rate.source, "frankfurter-v1");
});

test("getEurTryReferenceRate reports unavailable (no fixed fallback) when all fail", async () => {
  resetEurTryRateCache();
  const f = makeFetch({ "/v2/rate/EUR/TRY": () => new Error("x"), "/v1/latest": () => new Error("x") });
  const res = await getEurTryReferenceRate(f);
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, "unavailable");
});

test("getEurTryReferenceRate rejects wrong pair and implausible rate", async () => {
  resetEurTryRateCache();
  const f = makeFetch({
    "/v2/rate/EUR/TRY": () => ({ date: today(), base: "EUR", quote: "USD", rate: 1.1 }),
    "/v1/latest": () => ({ base: "EUR", date: today(), rates: { TRY: 0 } }),
  });
  const res = await getEurTryReferenceRate(f);
  assert.strictEqual(res.ok, false);
});

test("getEurTryReferenceRate flags a stale publication date", async () => {
  resetEurTryRateCache();
  const old = new Date(Date.now() - (MAX_RATE_AGE_MS + 86400000)).toISOString().slice(0, 10);
  const f = makeFetch({
    "/v2/rate/EUR/TRY": () => ({ date: old, base: "EUR", quote: "TRY", rate: 55 }),
    "/v1/latest": () => ({ base: "EUR", date: old, rates: { TRY: 55 } }),
  });
  const res = await getEurTryReferenceRate(f);
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, "stale");
});

test("getEurTryReferenceRate caches within TTL", async () => {
  resetEurTryRateCache();
  let calls = 0;
  const f = makeFetch({
    "/v2/rate/EUR/TRY": () => {
      calls += 1;
      return { date: today(), base: "EUR", quote: "TRY", rate: 55.5 };
    },
  });
  await getEurTryReferenceRate(f);
  await getEurTryReferenceRate(f);
  assert.strictEqual(calls, 1);
});
