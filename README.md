# Compliance & Financial Validation API

Compliance checks as a paid API on Cloudflare Workers. Payments via **x402 v2**: **$0.004 USDC on Base** (`eip155:8453`, USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`, amount `4000`, 6 decimals) to `0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512`, verified/settled through the **Circle facilitator** (`https://api.circle.com/v1/facilitator/x402`, auth via the `CIRCLE_API_KEY` Worker secret).

Same architecture as `web-tools-api` / `indo-data-api` / `bsc-mint-radar` (branch `workers`): Hono + `@x402/hono` + `ExactEvmScheme`, with the `withPayToInBody` wrapper that fixes the SDK's 402 payload so `payTo` appears both in the base64url `PAYMENT-REQUIRED` header and the JSON body mirror.

## Paid endpoints

| Endpoint | Params | What it does |
|---|---|---|
| `GET /v1/ofac` | `?name=` | **OFAC SDN screening**: fetches the U.S. Treasury SDN.CSV (`https://www.treasury.gov/ofac/downloads/sdn.csv`, 302 → official S3; verified live: ~19.6k rows, columns `ent_num, SDN_Name, SDN_Type, Program, …, Remarks`), parses to name+type+program (+ `a.k.a.`/`f.k.a.` aliases from Remarks), then fuzzy matches the query via normalized Levenshtein + token-subset over names and aliases. `found=true` when top similarity ≥ **0.85**. Dataset cached **24 h** (separate cache from the 10-min result cache). |
| `GET /v1/iban` | `?iban=` | **IBAN validation**: strips spaces, checks ISO 13616 structure, recomputes the **mod-97 checksum locally** (no network), enforces per-country lengths for **80+ countries** (lengths from the ISO 13616 registry). Returns `{valid, country, bankHint, reason}`. |
| `GET /v1/vat` | `?vat=` | **EU VAT validation**: format check (EU member-state prefixes) + **live VIES REST check** — `POST https://ec.europa.eu/taxation_customs/vies/rest-api/check-vat-number` with `{countryCode, vatNumber}` (verified live: 200 + JSON with `valid`, `requestDate`). When VIES is unreachable → falls back to format-only with `liveCheck: false` and `valid: false`. |
| `GET /v1/screen` | `?name=` | **Combined verdict** from OFAC similarity alone: `MATCH` (score ≥ 0.90), `REVIEW` (≥ 0.85), else `CLEAR`, with reasons and a normalized-name hint. No PEP list by design. |

## Free endpoints

- `GET /health` — status, paid endpoint list, price, network.
- `GET /openapi.json` — OpenAPI 3.1 with `x-payment-info` on all 4 paid paths.
- `GET /.well-known/x402` — x402 v2 manifest listing the 4 paid resources.

## Behavior contract

- **Validation split around the payment gate**: bare/missing param → `402` with the full price payload (payTo in both the base64url header and the JSON body); present-but-invalid param (e.g. query > **200 chars**) → honest `400` with no `PAYMENT-REQUIRED` header.
- **Caches**: OFAC SDN dataset — **24 h TTL**; per-query results — **10 min TTL** (`X-Cache: hit|miss`). Two independent in-memory Maps.
- **Upstream fetch discipline**: 15 s timeout, 30 MB body cap; upstream HTTP errors / network failures / non-JSON → clean `502 upstream_error | upstream_unavailable`.
- No secrets in code: `CIRCLE_API_KEY` is a Worker secret (`npx wrangler secret put CIRCLE_API_KEY`).

## Honest limitations — read before relying on this

- **OFAC screening is fuzzy name matching, NOT identity verification.** It compares name strings (with aliases); it cannot confirm that a query refers to the same person/entity as an SDN entry, and it will miss transliteration variants not present in the list. Match scores are string similarity, not probability of guilt.
- **The SDN dataset is cached 24 hours — it is NOT realtime.** OFAC updates the list without notice; a screening result reflects the copy fetched at most 24 h ago.
- **`/v1/screen` is a name-similarity verdict only** (MATCH/REVIEW/CLEAR from the OFAC score plus a normalized-name hint). There is **no PEP list**, no adverse media, no watchlist beyond OFAC SDN. `CLEAR` does not mean "not sanctioned" — it means "no sufficiently similar OFAC name".
- **VIES** is the official European Commission API, but it reports what member states publish (trader name/address are often `---`); some member states expose limited data. A VIES-down fallback returns `valid: false` + `liveCheck: false` — a format pass alone proves nothing.
- **This API does NOT replace a KYC/AML vendor** (ComplyAdvantage, Refinitiv World-Check, LexisNexis, etc.). Those cover PEPs, adverse media, hundreds of lists, entity resolution and audit trails; this covers OFAC SDN names + IBAN arithmetic + VIES lookups.
- **No legal guarantee.** Nothing here is legal advice or a compliance determination. Sanctions obligations sit with you and your counsel.
- IBAN `bankHint` is the first 8 BBAN characters, which is a bank/branch code slice in most countries but has no country-specific meaning guarantee; "valid" means the checksum and structure are correct — **not that the account exists or is yours**.

## Deploy

```bash
npm install
npx wrangler login
npx wrangler secret put CIRCLE_API_KEY   # facilitator verify/settle auth
npx wrangler deploy
```

## Tests

```bash
npm test   # vitest — 36 tests, all fixtures in-process (no network)
```
