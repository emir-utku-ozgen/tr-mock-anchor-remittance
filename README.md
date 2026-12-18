# TR Mock Anchor (Remittance)

A minimal, standalone SEP-1/10/12/38/31 server simulating the TRY side of a EUR (EURC) → TRY remittance corridor on Stellar Testnet, because **no public TRY-issuing anchor exists on Stellar Testnet**.

This code was extracted (with its original commit history) from [Ferry](https://github.com/emir-utku-ozgen/Ferry), a non-custodial Stellar remittance orchestrator that uses this anchor as the TRY-side counterparty for its SEP-31 corridor demo. See [`CORRIDOR_VERIFICATION.md` §5](https://github.com/emir-utku-ozgen/Ferry/blob/main/CORRIDOR_VERIFICATION.md) in the Ferry repo for the full transparency statement this anchor exists to support. This repository is entirely original work — it is not a fork of, or based on, any third-party anchor project.

## What this is — and, just as importantly, what it isn't

This is **not** a production anchor implementation, and not a stand-in for the [official Stellar Anchor Platform](https://developers.stellar.org/docs/category/anchor-platform). It's a purpose-built, ~350-line Express server implementing exactly enough of five SEPs to run a real, honest EURC→TRY quote-and-payment flow against something on Testnet:

| SEP | Implemented | Not implemented |
|---|---|---|
| SEP-1 (`stellar.toml`) | Yes — signing key, endpoints, currency metadata | — |
| SEP-10 (Web Auth) | Yes, using `@stellar/stellar-sdk`'s own `WebAuth.buildChallengeTx` / `readChallengeTx` for correctness | Full on-chain signer-weight verification (see the code comment above the `/auth` POST handler) |
| SEP-12 (KYC) | Yes — a minimal in-memory record per account | Real identity verification of any kind. Every submission is accepted immediately. |
| SEP-38 (Quotes) | Yes — EURC→TRY only, at a fixed, clearly-illustrative rate | A live FX feed. `MOCK_EURC_TRY_RATE` in `server.js` is a constant, not a market price — see "On the FX rate" below for why. |
| SEP-31 (Direct Payments) | Yes — transaction creation, plus a background poller that detects the sender's real EURC payment | SEP-24 (hosted deposit/withdrawal) — not needed for this corridor's SEP-31 path, so deliberately out of scope |

Everything is **in-memory**. Restarting the process forgets every customer record, quote, and transaction — intentional, stating scope limits plainly rather than hiding them.

## The one thing that's genuinely real: EURC

The EUR leg of the corridor is **Circle's actual EURC** on Stellar Testnet (issuer `GB3Q6QDZYTHWT7E5PVS3W7FUT5GVAFC5KSZFFLPU25GO7VTC3NM2ZTVO`, verified independently — see [`CORRIDOR_VERIFICATION.md` §5.1](https://github.com/emir-utku-ozgen/Ferry/blob/main/CORRIDOR_VERIFICATION.md) in the Ferry repo). A sender using this mock anchor sends a real, transferable Testnet asset. Only the TRY side — the asset code, the issuer, the "anchor" itself — is simulated.

## On the FX rate

[Reflector](https://reflector.network)'s **testnet** FX oracle only quotes ARS, BRL and MXN — TRY (along with CLP, COP, PEN) is only available on its **mainnet** FX oracle. Bridging that would mean running a separate relayer/proxy contract mirroring mainnet prices onto testnet, which is disproportionate for a demo anchor. `MOCK_EURC_TRY_RATE` is therefore a fixed, illustrative constant rather than a live oracle feed.

## The "TRY payout" is a demonstration artifact, not a real payout

A real SEP-31 receiving anchor pays out fiat via a bank wire once it receives the sender's on-chain payment — that payout has **no Stellar transaction at all**. This mock harness has no bank rail to simulate that with. So, purely to give a verification run a second checkable testnet transaction hash (one per leg of the corridor), it can *optionally* send a small amount of its own mock `TRY` asset on-chain once a transaction completes. This only happens if `MOCK_PAYOUT_DEMO_ACCOUNT` is set in `.env` — it's off by default, and even when on, it's explicitly a demo artifact, not a claim that real SEP-31 payouts produce a Stellar transaction. Don't read a `payout_stellar_transaction_id` on a completed transaction as "how real TRY delivery works."

## Running it

```bash
npm install
cp .env.example .env   # optional — leave secrets blank to auto-generate + Friendbot-fund fresh keys on boot
npm start
```

On first boot with no `SIGNING_SECRET` / `TRY_ISSUER_SECRET` set, the server generates fresh Testnet keypairs, funds them via Friendbot, and prints them once — copy them into `.env` if you want the same anchor identity across restarts. `HOME_DOMAIN` defaults to `localhost:4001`, matching `PORT`.

## Pointing a client at it

Any Stellar wallet or SDK that discovers anchors via `stellar.toml` can use this server directly — point it at `HOME_DOMAIN`'s `/.well-known/stellar.toml`. For Ferry specifically, set these in Ferry's own environment (not this repo's `.env`):

```
NEXT_PUBLIC_ANCHOR_DOMAIN=<this-server's-domain>
ANCHOR_ALLOWLIST=<this-server's-domain>
```

See [Ferry's `docs/RUNBOOK.md` §2](https://github.com/emir-utku-ozgen/Ferry/blob/main/docs/RUNBOOK.md) for the full config reference on the Ferry side.

## Why a custom mock instead of the real Anchor Platform

The official reference Anchor Platform is a real, production-grade multi-service stack (Postgres, Kafka, a business-logic callback server you implement yourself) — genuinely valuable for a team building a production anchor, but disproportionate for demonstrating a EURC→TRY flow on Testnet. This mock is small enough to read start to finish in a few minutes, has no external service dependencies beyond Stellar Testnet itself, and is committed here specifically so this test is reproducible rather than a one-off.

## License

MIT — see [`LICENSE`](LICENSE).
