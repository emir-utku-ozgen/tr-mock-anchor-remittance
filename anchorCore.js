"use strict";

/**
 * Shared anchor business logic — EUR/TRY reference rate + EURC->TRY pricing.
 *
 * This is a vendored CommonJS copy of Ferry's canonical TypeScript modules
 * `lib/anchorCore/fxRate.ts` and `lib/anchorCore/pricing.ts`. The two anchor
 * deployments (Ferry's embedded Vercel routes and this standalone Render
 * Express server) share one behaviour by sharing this logic; see
 * docs/ANCHOR_ARCHITECTURE.md in the Ferry repo. Keep this file in lockstep
 * with the TypeScript source — a conformance test (anchorCore.test.js) asserts
 * the pricing math matches.
 *
 * Source of truth for the rate: Frankfurter (ECB daily reference rates). The
 * v2 single-pair endpoint is primary, v1 `latest` a same-source redundancy.
 * There is deliberately NO fixed-number fallback: if no fresh reference rate
 * is available, callers must refuse to quote (HTTP 503) rather than price at a
 * stale or invented rate. TRY is still a simulated Testnet asset — only the
 * rate is live.
 */

const CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_RATE_AGE_MS = 4 * 24 * 60 * 60 * 1000;
const MAX_FUTURE_SKEW_MS = 36 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 4000;

const STELLAR_DECIMALS = 7;
const DEFAULT_FEE_RATE = 0.005;

let cached = null;
let inflight = null;

function isPlausibleRate(rate) {
  return typeof rate === "number" && Number.isFinite(rate) && rate > 1 && rate < 1000;
}

function validatePublicationDate(rawDate, now) {
  if (typeof rawDate !== "string" || rawDate.length === 0) return null;
  const parsed = Date.parse(rawDate);
  if (Number.isNaN(parsed)) return null;
  if (parsed > now + MAX_FUTURE_SKEW_MS) return null;
  if (parsed < now - MAX_RATE_AGE_MS) return null;
  return new Date(parsed).toISOString();
}

async function getJson(url, fetchImpl) {
  const res = await fetchImpl(url, {
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    headers: { accept: "application/json" },
    cache: "no-store",
  });
  if (!res.ok) throw new Error(`${url} responded ${res.status}`);
  return res.json();
}

async function fromFrankfurterV2(fetchImpl, now) {
  const data = await getJson("https://api.frankfurter.dev/v2/rate/EUR/TRY", fetchImpl);
  if (data.base !== "EUR" || data.quote !== "TRY") {
    throw new Error(`Frankfurter v2 returned the wrong pair (base=${data.base}, quote=${data.quote})`);
  }
  if (!isPlausibleRate(data.rate)) throw new Error("Frankfurter v2 returned no plausible TRY rate");
  const asOf = validatePublicationDate(data.date, now);
  if (!asOf) throw new Error(`Frankfurter v2 returned a missing/stale date (${data.date})`);
  return { rate: data.rate, source: "frankfurter-v2", asOf, fetchedAt: new Date(now).toISOString() };
}

async function fromFrankfurterV1(fetchImpl, now) {
  const data = await getJson("https://api.frankfurter.dev/v1/latest?base=EUR&symbols=TRY", fetchImpl);
  if (data.base !== "EUR") throw new Error(`Frankfurter v1 returned the wrong base (${data.base})`);
  const rate = data.rates && data.rates.TRY;
  if (!isPlausibleRate(rate)) throw new Error("Frankfurter v1 returned no plausible TRY rate");
  const asOf = validatePublicationDate(data.date, now);
  if (!asOf) throw new Error(`Frankfurter v1 returned a missing/stale date (${data.date})`);
  return { rate, source: "frankfurter-v1", asOf, fetchedAt: new Date(now).toISOString() };
}

async function fetchReferenceRate(fetchImpl) {
  const now = Date.now();
  const errors = [];
  for (const source of [fromFrankfurterV2, fromFrankfurterV1]) {
    try {
      return { ok: true, rate: await source(fetchImpl, now) };
    } catch (err) {
      const message = err && err.message ? err.message : String(err);
      errors.push(message);
      console.warn(`[anchor-core] EUR/TRY reference source failed: ${message}`);
    }
  }
  const allStale = errors.length > 0 && errors.every((e) => e.includes("stale date"));
  console.error(`[anchor-core] No live EUR/TRY reference rate available — quoting is blocked. ${errors.join("; ")}`);
  return { ok: false, reason: allStale ? "stale" : "unavailable", detail: errors.join("; ") };
}

async function getEurTryReferenceRate(fetchImpl = fetch) {
  if (cached && Date.now() < cached.expiresAt) return { ok: true, rate: cached.value };
  if (!inflight) {
    inflight = fetchReferenceRate(fetchImpl)
      .then((result) => {
        cached = result.ok ? { value: result.rate, expiresAt: Date.now() + CACHE_TTL_MS } : null;
        return result;
      })
      .finally(() => {
        inflight = null;
      });
  }
  return inflight;
}

function resetEurTryRateCache() {
  cached = null;
  inflight = null;
}

function roundTo(value, decimals) {
  if (!Number.isFinite(value)) return NaN;
  const factor = Math.pow(10, decimals);
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function priceEurcToTry(input) {
  const { referenceRate, feeRate = DEFAULT_FEE_RATE } = input;
  const rate = referenceRate;
  const sellRaw = input.sellAmount !== undefined ? input.sellAmount : (input.buyAmount || 0) / rate;
  const sellAmount = roundTo(sellRaw, STELLAR_DECIMALS);
  const fee = roundTo(sellAmount * feeRate, STELLAR_DECIMALS);
  const netSell = roundTo(sellAmount - fee, STELLAR_DECIMALS);
  const buyAmount = roundTo(netSell * rate, STELLAR_DECIMALS);
  const totalPrice = buyAmount > 0 ? roundTo(sellAmount / buyAmount, 10) : 0;
  return {
    price: roundTo(rate, STELLAR_DECIMALS).toFixed(STELLAR_DECIMALS),
    totalPrice: totalPrice.toFixed(10),
    sellAmount: sellAmount.toFixed(STELLAR_DECIMALS),
    buyAmount: buyAmount.toFixed(STELLAR_DECIMALS),
    fee,
    feeString: fee.toFixed(STELLAR_DECIMALS),
  };
}

module.exports = {
  getEurTryReferenceRate,
  resetEurTryRateCache,
  priceEurcToTry,
  roundTo,
  CACHE_TTL_MS,
  MAX_RATE_AGE_MS,
  DEFAULT_FEE_RATE,
  STELLAR_DECIMALS,
};
