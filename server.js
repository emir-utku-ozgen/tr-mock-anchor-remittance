"use strict";

/**
 * Ferry mock anchor — a minimal SEP-1/10/12/38/31 server for the TRY side
 * of the EURC -> TRY corridor test, since no public TRY-issuing anchor
 * exists on Stellar Testnet. This is NOT a production anchor
 * implementation (no real KYC, no real banking rails, no persistence) —
 * see README.md for exactly what it does and does not simulate.
 *
 * Config is entirely environment variables (never hardcoded secrets, per
 * this repo's CLAUDE.md instruction). If the three secret vars below are
 * unset, this process generates and Friendbot-funds fresh Testnet
 * keypairs at startup and prints them once — save them into a local
 * .env (gitignored) if you want the same anchor identity across restarts.
 */

require("dotenv").config();
const express = require("express");
const jwt = require("jsonwebtoken");
const {
  Keypair,
  Networks,
  TransactionBuilder,
  Operation,
  Asset,
  Horizon,
  Memo,
  WebAuth,
} = require("@stellar/stellar-sdk");
const { isQuoteExpired, sumPaymentAmounts, isSettlementSufficient } = require("./settlement");
const { validateIban, maskIban } = require("./iban");
const { customerKey } = require("./customerKey");
const { publicBaseUrl } = require("./publicBaseUrl");
const { getEurTryReferenceRate, priceEurcToTry } = require("./anchorCore");

const PORT = Number(process.env.PORT || 4001);
const HOME_DOMAIN = process.env.HOME_DOMAIN || `localhost:${PORT}`;
const JWT_SECRET = process.env.JWT_SECRET || "ferry-mock-anchor-dev-secret-not-for-production";
const NETWORK_PASSPHRASE = Networks.TESTNET;
const HORIZON_URL = "https://horizon-testnet.stellar.org";

// The one non-mock ingredient here: Circle's real EURC issuer on Stellar
// Testnet, verified independently (Circle's own developer docs, plus
// on-chain corroboration — home_domain=circle.com, ~2,500 trustlines,
// billions in authorized supply — see CORRIDOR_VERIFICATION.md §5).
const EURC_ISSUER = "GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO";

// EUR/TRY pricing comes from a live ECB *reference* rate (anchorCore.js,
// via Frankfurter), shared with Ferry's embedded anchor. There is no fixed
// fallback rate: if no fresh reference rate is available the SEP-38 endpoints
// refuse to quote (503). TRY is still a simulated Testnet asset — only the
// rate is live.

// Testnet-friendly amount range: real Testnet EURC is scarce (Circle's own
// faucet gives small drips, and there's negligible DEX liquidity to
// acquire more — see CORRIDOR_VERIFICATION.md §5 / TESTNET_HASHES.md §8.3),
// so the minimum is set low enough that dust-sized real balances are
// actually usable end-to-end, not just in theory.
const MIN_EURC_AMOUNT = 0.0001;
const MAX_EURC_AMOUNT = 1000;

function amountOutOfRange(amount) {
  return !(amount >= MIN_EURC_AMOUNT && amount <= MAX_EURC_AMOUNT);
}

const server = new Horizon.Server(HORIZON_URL);

async function loadOrGenerateKeypair(envVar, label) {
  const secret = process.env[envVar];
  if (secret) return Keypair.fromSecret(secret);

  const kp = Keypair.random();
  console.log(`[mock-anchor] ${envVar} not set — generated a fresh ${label} keypair:`);
  console.log(`[mock-anchor]   public:  ${kp.publicKey()}`);
  console.log(`[mock-anchor]   secret:  ${kp.secret()}  (save this in mock-anchor/.env to reuse it)`);
  const res = await fetch(`https://friendbot.stellar.org/?addr=${kp.publicKey()}`);
  if (!res.ok) {
    console.warn(`[mock-anchor]   WARNING: Friendbot funding failed for ${label} (${res.status}) — fund it manually.`);
  } else {
    console.log(`[mock-anchor]   funded via Friendbot.`);
  }
  return kp;
}

// In-memory only — this is a mock anchor, not a durable service. Restarting
// the process forgets every customer, quote, and transaction, same
// intentional non-goal as Ferry's own lib/idempotency.ts / auditTrail.ts.
//
// Keyed by `${account}:${type}`, not by `account` alone. The sender and a
// SEP-31 receiver can be the *same* Stellar account here — Ferry's
// recipient claim link reuses the sender's own SEP-10 token rather than
// minting a receiver-scoped one (a known, stated simplification, see
// KEY_MANAGEMENT.md §2) — so keying on account alone let a sender's own
// already-ACCEPTED KYC record silently answer for the receiver's claim
// too, skipping the IBAN form entirely. Namespacing by role closes that.
const customers = new Map(); // "account:type" -> { status, fields } — see customerKey.js
const quotes = new Map(); // quote id -> { sell_asset, buy_asset, sell_amount, buy_amount, price, expires_at }
const transactions = new Map(); // tx id -> { status, quote_id, amount, sender, stellar_transaction_id?, payout_stellar_transaction_id? }

const SENDER_FIELDS = {
  first_name: { type: "string", description: "Sender's first name" },
  last_name: { type: "string", description: "Sender's last name" },
  email_address: { type: "string", description: "Sender's email address", optional: true },
};

const RECEIVER_FIELDS = {
  first_name: { type: "string", description: "Recipient's first name" },
  last_name: { type: "string", description: "Recipient's last name" },
  bank_name: { type: "string", description: "Recipient's bank name", optional: true },
  bank_account_number: { type: "string", description: "Recipient's IBAN" },
};

function requireBearerAccount(req, res, unauthorizedStatus = 401) {
  const auth = req.headers.authorization || "";
  const token = auth.startsWith("Bearer ") ? auth.slice(7) : null;
  if (!token) {
    res.status(unauthorizedStatus).json({ error: "Missing Bearer token" });
    return null;
  }
  try {
    const payload = jwt.verify(token, JWT_SECRET);
    return payload.sub;
  } catch {
    res.status(unauthorizedStatus).json({ error: "Invalid or expired token" });
    return null;
  }
}

/**
 * The receiving account can't accept a SEP-31 sender's EURC payment without
 * first trusting the asset — a real anchor's own onboarding would set this
 * up once, out of band. Found live: a run got all the way through SEP-10 →
 * SEP-38 → SEP-12 → SEP-31 creation before the sender's payment failed with
 * `op_no_trust`, because this had never been established for this account.
 * Checked and fixed idempotently on every boot so it can't recur — cheap
 * (one Horizon read, and a ChangeTrust submit only when actually missing).
 */
async function ensureTrustline(keypair, asset, label) {
  const account = await server.loadAccount(keypair.publicKey());
  const alreadyTrusts = account.balances.some(
    (b) => b.asset_code === asset.getCode() && b.asset_issuer === asset.getIssuer()
  );
  if (alreadyTrusts) return;

  console.log(`[mock-anchor] ${label} has no ${asset.getCode()} trustline yet — establishing one...`);
  const tx = new TransactionBuilder(account, { fee: "10000", networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(Operation.changeTrust({ asset }))
    .setTimeout(60)
    .build();
  tx.sign(keypair);
  const res = await server.submitTransaction(tx);
  console.log(`[mock-anchor] ${label} ${asset.getCode()} trustline established: ${res.hash}`);
}

async function main() {
  const signingKeypair = await loadOrGenerateKeypair("SIGNING_SECRET", "SEP-10 signing / receiving account");
  const tryIssuerKeypair = await loadOrGenerateKeypair("TRY_ISSUER_SECRET", "mock TRY issuer");
  const TRY = new Asset("TRY", tryIssuerKeypair.publicKey());

  await ensureTrustline(signingKeypair, new Asset("EURC", EURC_ISSUER), "receiving account");

  // Optional, off by default: an account to send a small demonstrative
  // TRY-asset payment to once a transaction completes. Real SEP-31 payouts
  // are a bank wire with no Stellar leg at all — this exists ONLY so a
  // verification run has a second, independently checkable testnet tx
  // hash for the "payout" side. See README.md "What's real vs. simulated".
  const payoutDemoAccount = process.env.MOCK_PAYOUT_DEMO_ACCOUNT || null;

  const app = express();
  app.use(express.json());
  // SEP-10's POST /auth is specified as JSON, but some clients (including
  // SDF's own stellar-anchor-tests suite) post it as a form body — accept
  // both rather than rejecting a spec-compliant-enough request.
  app.use(express.urlencoded({ extended: true }));

  // ---- SEP-1: stellar.toml ----
  // Endpoint URLs are derived per-request (publicBaseUrl) rather than
  // from the static HOME_DOMAIN config value — see publicBaseUrl.js for
  // why: HOME_DOMAIN silently defaulting to localhost:PORT on a real
  // deployment is exactly what produced unreachable http://localhost:4001
  // endpoints in a hosted stellar.toml.
  app.get("/.well-known/stellar.toml", (req, res) => {
    const base = publicBaseUrl(req.headers, HOME_DOMAIN);
    res.type("text/plain").send(`VERSION="2.7.0"
NETWORK_PASSPHRASE="${NETWORK_PASSPHRASE}"
SIGNING_KEY="${signingKeypair.publicKey()}"
WEB_AUTH_ENDPOINT="${base}/auth"
DIRECT_PAYMENT_SERVER="${base}/sep31"
ANCHOR_QUOTE_SERVER="${base}/sep38"
KYC_SERVER="${base}/sep12"

[DOCUMENTATION]
ORG_NAME="Ferry mock anchor (local test harness)"
ORG_DESCRIPTION="Not a licensed anchor. Simulates the TRY leg of a EUR(EURC)->TRY corridor for Testnet-only development. See mock-anchor/README.md."

[[CURRENCIES]]
code="EURC"
issuer="${EURC_ISSUER}"
is_asset_anchored=true
anchor_asset_type="fiat"
anchor_asset="EUR"
status="live"
desc="Circle's real EURC on Stellar Testnet — see CORRIDOR_VERIFICATION.md for issuer verification."

[[CURRENCIES]]
code="TRY"
issuer="${tryIssuerKeypair.publicKey()}"
is_asset_anchored=true
anchor_asset_type="fiat"
anchor_asset="TRY"
status="live"
desc="MOCK / SIMULATED representation of Turkish Lira. Not backed by any bank, not a real anchor. Exists only so this local test harness has a Stellar asset to quote and (optionally) demonstrate a payout with."
`);
  });

  // ---- SEP-10: Web Authentication ----
  app.get("/auth", (req, res) => {
    const account = req.query.account;
    if (!account) return res.status(400).json({ error: "`account` is required" });
    try {
      const transaction = WebAuth.buildChallengeTx(
        signingKeypair,
        account,
        HOME_DOMAIN,
        300,
        NETWORK_PASSPHRASE,
        HOME_DOMAIN,
        // A `memo` query param (e.g. one shared Stellar account used for two
        // different claim links) differentiates the resulting JWT `sub` below.
        req.query.memo || null
      );
      res.json({ transaction, network_passphrase: NETWORK_PASSPHRASE });
    } catch (err) {
      res.status(400).json({ error: `Failed to build challenge: ${err.message}` });
    }
  });

  app.post("/auth", (req, res) => {
    const { transaction } = req.body || {};
    if (!transaction) return res.status(400).json({ error: "`transaction` is required" });
    try {
      const { clientAccountID, memo } = WebAuth.readChallengeTx(
        transaction,
        signingKeypair.publicKey(),
        NETWORK_PASSPHRASE,
        HOME_DOMAIN,
        HOME_DOMAIN
      );
      // Simplification, stated plainly: a full SEP-10 implementation
      // verifies the submitted transaction is actually signed by
      // clientAccountID (or its configured signers) with sufficient
      // weight. This mock trusts readChallengeTx's structural validation
      // (right domain, right server key, right timebounds, correctly
      // shaped) without re-deriving on-chain signer thresholds — adequate
      // for a local Testnet-only harness, not for a real anchor.
      // `iss` must be a URI (SEP-10 §Token) — the auth endpoint itself is
      // the natural choice, and matches WEB_AUTH_ENDPOINT in stellar.toml.
      const iss = `${publicBaseUrl(req.headers, HOME_DOMAIN)}/auth`;
      // A memo-qualified `sub` (`account:memo`) is how one Stellar account
      // used across two separate sessions (e.g. two claim links) is kept
      // as two distinct SEP-12 customer records downstream.
      const sub = memo ? `${clientAccountID}:${memo}` : clientAccountID;
      const token = jwt.sign({ sub, iss }, JWT_SECRET, { expiresIn: "1h" });
      res.json({ token });
    } catch (err) {
      res.status(400).json({ error: `Invalid challenge transaction: ${err.message}` });
    }
  });

  // ---- SEP-38: Anchor RFQ (quotes) ----
  // A real SEP-31 payout has no Stellar leg at all — the idiomatic SEP-38
  // representation of TRY here is the off-chain `iso4217:TRY`. This mock
  // also issues an on-chain `stellar:TRY:<issuer>` token purely as an
  // optional demo artifact (see README.md "demonstration artifact"), so
  // both representations are accepted as equivalent for quoting.
  const TRY_STELLAR_ASSET = `stellar:TRY:${tryIssuerKeypair.publicKey()}`;
  const TRY_OFFCHAIN_ASSET = "iso4217:TRY";
  const isTryAsset = (asset) => asset === TRY_STELLAR_ASSET || asset === TRY_OFFCHAIN_ASSET;

  app.get("/sep38/info", (req, res) => {
    res.json({
      assets: [
        { asset: `stellar:EURC:${EURC_ISSUER}` },
        // Off-chain assets need a settlement method — the actual SEP-31
        // payout is a (simulated) bank wire, see README.md.
        { asset: TRY_OFFCHAIN_ASSET, buy_delivery_methods: [{ name: "WIRE", description: "Simulated Turkish bank wire (FAST/EFT)" }] },
        { asset: TRY_STELLAR_ASSET },
      ],
    });
  });

  // Shared 503 body for when no fresh EUR/TRY reference rate is available.
  const rateUnavailable = (res, fx) =>
    res.status(503).json({
      error: "rate_unavailable",
      message:
        fx.reason === "stale"
          ? "No sufficiently fresh EUR/TRY reference rate is available; refusing to quote."
          : "The EUR/TRY reference rate source is unreachable; refusing to quote.",
    });

  // Reference-rate provenance travels in X-Reference-Rate-* headers, never in
  // the SEP-38 response body (its schema forbids additional properties).
  const setReferenceHeaders = (res, rate, fxRate) => {
    res.set("X-Reference-Rate", rate.toFixed(7));
    res.set("X-Reference-Rate-Source", fxRate.source);
    res.set("X-Reference-Rate-As-Of", fxRate.asOf);
  };

  // Sends a stored quote with its internal _reference_* props stripped from
  // the body and surfaced as headers instead.
  const sendQuote = (res, quote, status = 200) => {
    const { _reference_rate, _reference_rate_source, _reference_rate_as_of, ...body } = quote;
    if (_reference_rate) res.set("X-Reference-Rate", _reference_rate);
    if (_reference_rate_source) res.set("X-Reference-Rate-Source", _reference_rate_source);
    if (_reference_rate_as_of) res.set("X-Reference-Rate-As-Of", _reference_rate_as_of);
    res.status(status).json(body);
  };

  app.get("/sep38/prices", async (req, res) => {
    const { sell_asset, sell_amount, buy_amount } = req.query;
    if (!sell_asset || (!sell_amount && !buy_amount)) {
      return res.status(400).json({ error: "sell_asset and one of sell_amount/buy_amount are required" });
    }
    // This mock only ever quotes one pairing (EURC -> TRY), so "prices for
    // every buy_asset available against sell_asset" is just that one row.
    if (sell_asset !== `stellar:EURC:${EURC_ISSUER}`) {
      return res.json({ buy_assets: [] });
    }
    const fx = await getEurTryReferenceRate();
    if (!fx.ok) return rateUnavailable(res, fx);
    const price = fx.rate.rate.toFixed(7);
    res.json({
      buy_assets: [
        // TRY is a fiat currency — 2 decimal places (kuruş), not EURC's 7.
        { asset: TRY_OFFCHAIN_ASSET, price, decimals: 2 },
        { asset: TRY_STELLAR_ASSET, price, decimals: 7 },
      ],
    });
  });

  app.get("/sep38/price", async (req, res) => {
    const { sell_asset, buy_asset, sell_amount, buy_amount } = req.query;
    if (!sell_asset || !buy_asset || (!sell_amount && !buy_amount)) {
      return res.status(400).json({ error: "sell_asset, buy_asset and one of sell_amount/buy_amount are required" });
    }
    if (sell_asset !== `stellar:EURC:${EURC_ISSUER}` || !isTryAsset(buy_asset)) {
      return res.status(404).json({ error: "sell_asset or buy_asset not found — this mock anchor only quotes EURC -> TRY" });
    }
    const fx = await getEurTryReferenceRate();
    if (!fx.ok) return rateUnavailable(res, fx);
    const rate = fx.rate.rate;
    const probeSell = sell_amount ? Number(sell_amount) : Number(buy_amount) / rate;
    if (amountOutOfRange(probeSell)) {
      // SEP-38's own error vocabulary for this — Ferry's TERMINAL_STATUSES
      // (components/TransferPanel.tsx) already recognizes too_small/too_large.
      return res.status(400).json({
        error: probeSell < MIN_EURC_AMOUNT ? "too_small" : "too_large",
        message: `sell_amount must be between ${MIN_EURC_AMOUNT} and ${MAX_EURC_AMOUNT} EURC`,
      });
    }
    const p = priceEurcToTry({
      referenceRate: rate,
      sellAmount: sell_amount ? Number(sell_amount) : undefined,
      buyAmount: buy_amount ? Number(buy_amount) : undefined,
    });
    // Reference-rate provenance goes in headers, not the body: the SEP-38
    // GET /price schema forbids additional body properties.
    setReferenceHeaders(res, rate, fx.rate);
    res.json({
      price: p.price,
      total_price: p.totalPrice,
      sell_amount: p.sellAmount,
      buy_amount: p.buyAmount,
      fee: { total: p.feeString, asset: `stellar:EURC:${EURC_ISSUER}`, details: [{ name: "Mock anchor fee", amount: p.feeString }] },
    });
  });

  app.post("/sep38/quote", async (req, res) => {
    // SEP-38 (like SEP-31) specifies 403, not 401, for a missing/invalid token.
    const account = requireBearerAccount(req, res, 403);
    if (!account) return;
    const { sell_asset, buy_asset, sell_amount, buy_amount } = req.body || {};
    if (sell_asset !== `stellar:EURC:${EURC_ISSUER}` || !isTryAsset(buy_asset)) {
      return res.status(404).json({ error: "sell_asset or buy_asset not found — this mock anchor only quotes EURC -> TRY" });
    }
    const fx = await getEurTryReferenceRate();
    if (!fx.ok) return rateUnavailable(res, fx);
    const rate = fx.rate.rate;
    const probeSell = sell_amount ? Number(sell_amount) : Number(buy_amount) / rate;
    if (amountOutOfRange(probeSell)) {
      return res.status(400).json({
        error: probeSell < MIN_EURC_AMOUNT ? "too_small" : "too_large",
        message: `sell_amount must be between ${MIN_EURC_AMOUNT} and ${MAX_EURC_AMOUNT} EURC`,
      });
    }
    const p = priceEurcToTry({
      referenceRate: rate,
      sellAmount: sell_amount ? Number(sell_amount) : undefined,
      buyAmount: buy_amount ? Number(buy_amount) : undefined,
    });
    const id = `mockq_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const quote = {
      id,
      expires_at: new Date(Date.now() + 5 * 60_000).toISOString(),
      price: p.price,
      total_price: p.totalPrice,
      sell_asset,
      buy_asset,
      sell_amount: p.sellAmount,
      buy_amount: p.buyAmount,
      fee: { total: p.feeString, asset: sell_asset, details: [{ name: "Mock anchor fee", amount: p.feeString }] },
      // Internal only — stripped from the body and sent as headers by
      // sendQuote(); the SEP-38 quote schema forbids additional body props.
      _reference_rate: rate.toFixed(7),
      _reference_rate_source: fx.rate.source,
      _reference_rate_as_of: fx.rate.asOf,
    };
    quotes.set(id, quote);
    // SEP-38 POST /quote returns 201 Created.
    sendQuote(res, quote, 201);
  });

  app.get("/sep38/quote/:id", (req, res) => {
    const account = requireBearerAccount(req, res, 403);
    if (!account) return;
    const quote = quotes.get(req.params.id);
    if (!quote) return res.status(404).json({ error: "quote not found" });
    sendQuote(res, quote);
  });

  // ---- SEP-12: Customer Info ----
  app.get("/sep12/customer", (req, res) => {
    const account = requireBearerAccount(req, res);
    if (!account) return;
    const type = req.query.type;
    const existing = customers.get(customerKey(account, type, req.query.transaction_id));
    if (existing) return res.json(existing);
    const fields = type === "sep31-receiver" ? RECEIVER_FIELDS : SENDER_FIELDS;
    res.json({ status: "NEEDS_INFO", fields });
  });

  app.put("/sep12/customer", (req, res) => {
    const account = requireBearerAccount(req, res);
    if (!account) return;
    const { type, transaction_id: transactionId } = req.body || {};

    // A receiver record specifically requires a well-formed IBAN before
    // it can be accepted — enforced here too, not only by Ferry's own
    // client-side check, so an anchor-side rejection of a malformed IBAN
    // is genuinely reproducible (previously untestable against any
    // available anchor — see TESTNET_HASHES.md's failure-scenarios table).
    let mockMaskedFields;
    if (type === "sep31-receiver") {
      const iban = req.body?.bank_account_number;
      if (!iban) {
        return res.status(400).json({ error: "bank_account_number (IBAN) is required for a sep31-receiver record" });
      }
      const result = validateIban(iban);
      if (!result.valid) {
        return res.status(400).json({ error: "invalid_iban", message: result.reason });
      }
      // So the claim page can show a real "you're verified" confirmation
      // (name + masked IBAN) on a *return* visit, not only immediately
      // after submitting — without this, GET only ever reported status,
      // never what was actually accepted. Only the masked IBAN is kept;
      // the raw value isn't retained anywhere past this validation step.
      mockMaskedFields = {
        first_name: req.body?.first_name,
        last_name: req.body?.last_name,
        bank_account_number_masked: maskIban(result.normalized),
      };
    }

    // Mock only: accepts an otherwise-valid submission and marks it
    // ACCEPTED immediately. No real identity verification happens here —
    // see README.md.
    customers.set(customerKey(account, type, transactionId), {
      status: "ACCEPTED",
      id: account,
      ...(mockMaskedFields ? { mock_masked_fields: mockMaskedFields } : {}),
    });
    // SEP-12 specifies 202 Accepted for a successful PUT.
    res.status(202).json({ id: account });
  });

  app.delete("/sep12/customer/:id", (req, res) => {
    const account = requireBearerAccount(req, res);
    if (!account) return;
    let deleted = false;
    for (const key of customers.keys()) {
      if (key.startsWith(`${req.params.id}:`) || key === req.params.id) {
        customers.delete(key);
        deleted = true;
      }
    }
    if (!deleted) return res.status(404).json({ error: "customer not found" });
    res.status(200).end();
  });

  // ---- SEP-31: Direct Payments ----
  app.get("/sep31/info", (req, res) => {
    // `quote_id` is a top-level POST /transactions parameter (SEP-38
    // integration), not a SEP-9-style "fields" entry — this anchor
    // requires no extra transaction fields beyond amount/asset_code/quote_id.
    res.json({
      receive: {
        EURC: {
          enabled: true,
          min_amount: MIN_EURC_AMOUNT,
          max_amount: MAX_EURC_AMOUNT,
        },
      },
    });
  });

  app.post("/sep31/transactions", (req, res) => {
    // SEP-31 (unlike SEP-12/38) specifies 403, not 401, for a missing/invalid token.
    const account = requireBearerAccount(req, res, 403);
    if (!account) return;
    const { amount, asset_code, quote_id } = req.body || {};
    if (asset_code !== "EURC") {
      return res.status(400).json({ error: `Asset [${asset_code}] not supported by this mock anchor — only EURC` });
    }
    const customer = customers.get(customerKey(account));
    if (!customer || customer.status !== "ACCEPTED") {
      return res.status(400).json({ error: "Sender KYC not accepted — complete SEP-12 first" });
    }
    const quote = quote_id ? quotes.get(quote_id) : null;
    if (quote_id && !quote) {
      return res.status(400).json({ error: "quote_id not found or already expired from this mock anchor's memory" });
    }
    if (quote && isQuoteExpired(quote)) {
      return res.status(400).json({
        error: "quote_expired",
        message: `Quote ${quote.id} expired at ${quote.expires_at} — request a fresh quote before creating a transaction`,
      });
    }
    // A quote already carries a validated sell_amount (checked at
    // /sep38/quote time); a raw `amount` with no quote_id hasn't been
    // checked yet, so validate it here too rather than trusting the caller.
    const effectiveAmount = Number(quote ? quote.sell_amount : amount);
    if (amountOutOfRange(effectiveAmount)) {
      return res.status(400).json({
        error: effectiveAmount < MIN_EURC_AMOUNT ? "too_small" : "too_large",
        message: `amount must be between ${MIN_EURC_AMOUNT} and ${MAX_EURC_AMOUNT} EURC`,
      });
    }
    const id = Math.random().toString(36).slice(2, 10); // short — fits as a Stellar text memo
    transactions.set(id, {
      id,
      status: "pending_receiver",
      quote_id,
      amount: quote ? quote.sell_amount : amount,
      sender: account,
      created_at: new Date().toISOString(),
    });
    console.log(`[mock-anchor] SEP-31 transaction ${id} created for ${account}, expecting EURC payment with memo "${id}"`);
    // SEP-31 specifies 201 Created for a successful POST /transactions.
    res.status(201).json({
      id,
      stellar_account_id: signingKeypair.publicKey(),
      stellar_memo_type: "text",
      stellar_memo: id,
    });
  });

  app.get("/sep31/transactions/:id", (req, res) => {
    const account = requireBearerAccount(req, res);
    if (!account) return;
    const tx = transactions.get(req.params.id);
    if (!tx) return res.status(404).json({ error: "Transaction not found" });
    res.json({ transaction: tx });
  });

  app.get("/health", (req, res) =>
    res.json({ ok: true, home_domain: HOME_DOMAIN, signing_key: signingKeypair.publicKey(), try_issuer: tryIssuerKeypair.publicKey() })
  );

  app.listen(PORT, () => {
    console.log(`[mock-anchor] listening on http://${HOME_DOMAIN}`);
    console.log(`[mock-anchor] SEP-10 signing / EURC receiving account: ${signingKeypair.publicKey()}`);
    console.log(`[mock-anchor] mock TRY issuer: ${tryIssuerKeypair.publicKey()}`);
  });

  // ---- Background: watch for the expected incoming EURC payment ----
  // A real anchor's own payment-processing service does exactly this kind
  // of ledger-watching (usually via Horizon's streaming API); a simple
  // poll is adequate for a local, single-instance mock.
  setInterval(async () => {
    const pending = [...transactions.values()].filter((t) => t.status === "pending_receiver");
    if (pending.length === 0) return;
    try {
      const payments = await server
        .payments()
        .forAccount(signingKeypair.publicKey())
        .order("desc")
        .limit(20)
        .call();
      for (const tx of pending) {
        const candidates = payments.records.filter(
          (p) =>
            p.type === "payment" &&
            p.to === signingKeypair.publicKey() &&
            p.asset_code === "EURC" &&
            p.asset_issuer === EURC_ISSUER
        );
        if (candidates.length === 0) continue;

        // Text memo isn't on the payment operation record itself — fetch
        // each candidate's parent transaction to find every payment that
        // actually targets this tx id (there can be more than one, e.g. a
        // sender topping up an initial short payment with the same memo).
        const matches = [];
        for (const candidate of candidates) {
          const parentTx = await candidate.transaction();
          if (parentTx.memo === tx.id) matches.push(candidate);
        }
        if (matches.length === 0) continue;

        const receivedAmount = sumPaymentAmounts(matches);
        tx.received_amount = receivedAmount.toFixed(7);
        tx.stellar_transaction_id = matches[matches.length - 1].transaction_hash;

        // Require the cumulative amount received under this memo to cover
        // the invoiced amount before reporting the transfer as settled — a
        // payment that matches on memo but falls short must not be marked
        // "completed". (Found live: TESTNET_HASHES.md §8.4 recorded a
        // transaction as "completed" after a payment of 0.0009 EURC against
        // a 10 EURC quote — this check is exactly what was missing.)
        const required = Number(tx.amount);
        if (!isSettlementSufficient(receivedAmount, required)) {
          console.warn(
            `[mock-anchor] transaction ${tx.id}: received ${receivedAmount.toFixed(7)} EURC so far, ` +
              `short of the invoiced ${required.toFixed(7)} EURC — leaving pending_receiver, not completing.`
          );
          continue;
        }

        tx.status = "completed";
        console.log(
          `[mock-anchor] transaction ${tx.id} settled: received ${receivedAmount.toFixed(7)} EURC ` +
            `(>= ${required.toFixed(7)} required) via ${tx.stellar_transaction_id}`
        );

        if (payoutDemoAccount) {
          try {
            const issuerAccount = await server.loadAccount(tryIssuerKeypair.publicKey());
            const payoutTx = new TransactionBuilder(issuerAccount, { fee: "10000", networkPassphrase: NETWORK_PASSPHRASE })
              .addOperation(
                Operation.payment({
                  destination: payoutDemoAccount,
                  asset: TRY,
                  amount: quotes.get(tx.quote_id)?.buy_amount || "1",
                })
              )
              .addMemo(Memo.text(tx.id))
              .setTimeout(60)
              .build();
            payoutTx.sign(tryIssuerKeypair);
            const payoutRes = await server.submitTransaction(payoutTx);
            tx.payout_stellar_transaction_id = payoutRes.hash;
            console.log(`[mock-anchor] demo TRY payout for ${tx.id} sent: ${payoutRes.hash}`);
          } catch (err) {
            console.warn(`[mock-anchor] demo TRY payout failed for ${tx.id}:`, err.response ? JSON.stringify(err.response.data) : err.message);
          }
        }
      }
    } catch (err) {
      console.warn("[mock-anchor] payment poll failed:", err.message);
    }
  }, 5000);
}

main().catch((err) => {
  console.error("[mock-anchor] fatal startup error:", err);
  process.exit(1);
});
