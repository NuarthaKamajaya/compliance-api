// Cloudflare Worker entry — Compliance & Financial Validation API.
// Hono + @x402/hono (x402 v2, Circle facilitator) + @x402/evm ExactEvmScheme.
// Same architecture as web-tools-api / indo-data-api / bsc-mint-radar
// (branch `workers`), including the payTo-in-402 wrapper.
import { Hono } from 'hono';
import { paymentMiddleware, x402ResourceServer } from '@x402/hono';
import { HTTPFacilitatorClient } from '@x402/core/server';
import { ExactEvmScheme } from '@x402/evm/exact/server';
import { buildOpenApi } from './openapi.mjs';
import {
  OFAC_SDN_URL, OFAC_SOURCE,
  fetchBoundedText, parseSdnCsv, screenName,
  validateIban, validateVat, screenVerdict,
  MATCH_THRESHOLD,
} from './tools.mjs';

export const workerConfig = {
  network: 'eip155:8453',
  sellerAddress: '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512',
  price: '$0.004',
  amount: '4000', // $0.004 in USDC (6 decimals)
  usdcAddress: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913', // USDC on Base
  facilitatorUrl: 'https://facilitator.payai.network',
  resultCacheTtlMs: 600000, // 10 min per-query result cache
  datasetCacheTtlMs: 86400000, // 24 h OFAC SDN dataset cache
  maxQueryChars: 200,
  publicBaseUrl: 'https://compliance-api.kamajaya-agents.workers.dev',
};

const PAID_PATHS = ['/v1/ofac', '/v1/iban', '/v1/vat', '/v1/screen'];

/** Simple TTL cache. Key = string. */
function createCache(ttlMs) {
  const map = new Map();
  return {
    async get(key, loader) {
      const hit = map.get(key);
      if (hit && Date.now() - hit.at < ttlMs) return { value: hit.value, state: 'hit' };
      const value = await loader();
      map.set(key, { value, at: Date.now() });
      if (map.size > 100) map.delete(map.keys().next().value);
      return { value, state: 'miss' };
    },
    get size() { return map.size; },
    has(key) {
      const hit = map.get(key);
      return !!hit && Date.now() - hit.at < ttlMs;
    },
  };
}

/**
 * Build the Hono app.
 * @param {object} [config] overrides merged over workerConfig
 * @param {object} [deps] injectable for tests: fetchImpl, facilitator,
 *   bypassHeader/bypassValue
 */
// Custom facilitator — plain fetch (HTTPFacilitatorClient 525 di workerd, plain fetch OK)
function plainFacilitator(baseUrl, fallbackUrls = []) {
  const bases = [baseUrl, ...fallbackUrls].filter(Boolean);
  const post = async (path, payload) => {
    let lastErr;
    for (const base of bases) {
      try {
        const r = await fetch(base + path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(25000),
        });
        const data = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(`facilitator ${path} failed (${r.status})`);
        return data;
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr ?? new Error(`facilitator ${path} failed`);
  };
  return {
    async getSupported() {
      let lastErr;
      for (const base of bases) {
        try {
          const r = await fetch(base + '/supported', { signal: AbortSignal.timeout(15000) });
          if (!r.ok) throw new Error(`facilitator supported failed (${r.status})`);
          return r.json();
        } catch (e) {
          lastErr = e;
        }
      }
      throw lastErr ?? new Error('facilitator supported failed');
    },
    async verify(paymentPayload, paymentRequirements) {
      return post('/verify', { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
    },
    async settle(paymentPayload, paymentRequirements) {
      return post('/settle', { x402Version: paymentPayload.x402Version, paymentPayload, paymentRequirements });
    },
  };
}

export function createWorkerApp(config = {}, deps = {}) {
  const cfg = { ...workerConfig, ...config };
  const fetchImpl = deps.fetchImpl ?? fetch;

  const facilitator = deps.facilitator ?? plainFacilitator(cfg.facilitatorUrl, ['https://facilitator.ultravioletadao.xyz', 'https://x402.dexter.cash']);
  const resourceServer = new x402ResourceServer(facilitator)
    .register(cfg.network, new ExactEvmScheme());
  let initPromise = null;
  const ensureInit = () => {
    if (!initPromise) {
      initPromise = resourceServer.initialize();
      initPromise.catch(() => { initPromise = null; });
    }
    return initPromise;
  };

  const acceptsWire = {
    scheme: 'exact',
    network: cfg.network,
    amount: cfg.amount,
    asset: cfg.usdcAddress,
    payTo: cfg.sellerAddress,
    maxTimeoutSeconds: 300,
    extra: { name: 'USD Coin', version: '2' },
  };
  const unpaidBody = () => ({
    contentType: 'application/json',
    body: { x402Version: 2, error: 'Payment required', accepts: [acceptsWire] },
  });
  const routeCfg = (description) => ({
    accepts: {
      scheme: 'exact',
      price: cfg.price,
      network: cfg.network,
      payTo: cfg.sellerAddress,
    },
    description,
    mimeType: 'application/json',
    unpaidResponseBody: unpaidBody,
  });
  const paymentMw = paymentMiddleware(
    {
      'GET /v1/ofac': routeCfg('Compliance API — OFAC SDN sanctions screening (fuzzy name match incl. aliases)'),
      'GET /v1/iban': routeCfg('Compliance API — IBAN validation (format + mod-97 checksum + per-country length)'),
      'GET /v1/vat': routeCfg('Compliance API — EU VAT validation (format + live VIES check, European Commission)'),
      'GET /v1/screen': routeCfg('Compliance API — combined screening verdict CLEAR/MATCH/REVIEW from OFAC similarity'),
    },
    resourceServer,
    undefined,
    undefined,
    deps.syncFacilitatorOnStart ?? false,
  );

  // Two separate caches with different TTLs: the OFAC SDN dataset (fetched
  // once per 24 h) and per-query result payloads (10 min).
  const resultCache = createCache(cfg.resultCacheTtlMs);
  const datasetCache = createCache(cfg.datasetCacheTtlMs);

  const app = new Hono();

  // ---- Free routes ----
  app.get('/health', (c) => c.json({
    status: 'ok',
    version: '1.0.0',
    runtime: 'cloudflare-workers',
    paidEndpoints: PAID_PATHS,
    price: cfg.price,
    network: cfg.network,
  }));

  app.get('/openapi.json', (c) => c.json(buildOpenApi(cfg)));

  app.get('/.well-known/x402', (c) => {
    const base = c.env?.PUBLIC_ORIGIN ?? cfg.publicBaseUrl;
    const resource = (path, description) => ({
      resource: `${base}${path}`,
      method: 'GET',
      description,
      accepts: [acceptsWire],
    });
    return c.json({
      x402Version: 2,
      resources: [
        resource('/v1/ofac', 'OFAC SDN sanctions screening: fuzzy name match (normalized Levenshtein + token subset + aliases) over the U.S. Treasury SDN list — dataset cached 24 h'),
        resource('/v1/iban', 'IBAN validation: strip spaces, format check, ISO 13616 mod-97 checksum, per-country length (80+ countries) — pure computation'),
        resource('/v1/vat', 'EU VAT number validation: format check + live VIES REST check (European Commission); falls back to format-only with liveCheck:false when VIES is down'),
        resource('/v1/screen', 'Combined screening verdict CLEAR/MATCH/REVIEW from OFAC name similarity + normalized-name hint'),
      ],
    });
  });

  // ---- Paid routes ----
  // Validation BEFORE the payment gate: bare unpaid probe (no param) → 402 so
  // crawlers read the price; present-but-invalid param → honest 400.
  // Validation split around the payment gate: bare/missing param → fall
  // through to the gate → 402 (crawlers read the price); present-but-invalid
  // (e.g. > 200 chars) → honest 400 before payment.
  const validQuery = (raw) => {
    if (raw === undefined || raw === null || raw === '') return { bare: true };
    if (raw.length > cfg.maxQueryChars) {
      return { error: true, body: { error: 'query_too_long', message: `Query capped at ${cfg.maxQueryChars} characters` } };
    }
    return { value: raw };
  };

  app.use('/v1/*', async (c, next) => {
    const p = c.req.path;
    if (PAID_PATHS.includes(p)) {
      const key = p === '/v1/iban' ? 'iban' : p === '/v1/vat' ? 'vat' : 'name';
      const v = validQuery(c.req.query(key));
      if (v.error) return c.json(v.body, 400);
      const raw = v.value ?? null;
      // Present-but-malformed → honest 400 pre-gate (bare/absent → 402 at the gate).
      if (raw !== null && raw !== '') {
        if (p === '/v1/iban' && !/^[A-Za-z]{2}[0-9]{2}[A-Za-z0-9]{11,30}$/.test(raw.replace(/\s+/g, ''))) {
          return c.json({ error: 'invalid_iban_format', message: 'IBAN must match ^[A-Z]{2}[0-9]{2}[A-Z0-9]{11,30}$ after stripping spaces' }, 400);
        }
        if (p === '/v1/vat' && !/^[A-Za-z0-9+\-.\s]{5,15}$/.test(raw)) {
          return c.json({ error: 'invalid_vat_format', message: 'VAT number must be 5–15 alphanumeric characters' }, 400);
        }
      }
      c.set('queryValue', raw);
    } else if (!PAID_PATHS.includes(p)) {
      return c.json({ error: 'not_found' }, 404);
    }
    if (deps.bypassHeader) {
      const v = c.req.header(deps.bypassHeader);
      if (v && (!deps.bypassValue || v === deps.bypassValue)) return next();
    }
    await ensureInit();
    return paymentMw(c, next);
  });

  const cachedJson = async (c, key, loader) => {
    try {
      const { value, state } = await resultCache.get(key, loader);
      c.header('X-Cache', state);
      return c.json(value);
    } catch (e) {
      return c.json({ error: e.code ?? 'upstream_unavailable', message: e.message }, e.status ?? 502);
    }
  };

  /** OFAC dataset (24 h cache) → parsed entries + listDate. */
  const loadSdnEntries = async (env) => {
    const { value, state } = await datasetCache.get('sdn', async () => {
      let csv = null;
      try { csv = env?.OFAC ? await env.OFAC.get('sdn.csv') : null; } catch { /* KV miss → fallback */ }
      if (!csv) csv = await fetchBoundedText(OFAC_SDN_URL, fetchImpl);
      const entries = parseSdnCsv(csv);
      if (!entries.length) {
        throw Object.assign(new Error('OFAC SDN parse yielded zero entries'), {
          code: 'upstream_error', status: 502,
        });
      }
      return { entries, listDate: new Date().toISOString().slice(0, 10) };
    });
    return { ...value, cacheState: state };
  };

  app.get('/v1/ofac', (c) => cachedJson(c, `ofac:${c.get('queryValue')}`, async () => {
    const { entries, listDate, cacheState } = await loadSdnEntries(c.env);
    const matches = screenName(c.get('queryValue'), entries);
    return {
      found: matches.length > 0 && matches[0].score >= MATCH_THRESHOLD,
      query: c.get('queryValue'),
      matches,
      listDate,
      source: OFAC_SOURCE,
      datasetCache: cacheState,
    };
  }));

  app.get('/v1/iban', (c) => cachedJson(c, `iban:${c.get('queryValue')}`, () => ({
    ...validateIban(c.get('queryValue')),
    source: 'ISO 13616 mod-97 (computed locally)',
  })));

  app.get('/v1/vat', (c) => cachedJson(c, `vat:${c.get('queryValue')}`, () =>
    validateVat(c.get('queryValue'), fetchImpl)));

  app.get('/v1/screen', (c) => cachedJson(c, `screen:${c.get('queryValue')}`, async () => {
    const { entries, listDate } = await loadSdnEntries(c.env);
    const ofacResult = { matches: screenName(c.get('queryValue'), entries) };
    const verdict = screenVerdict(c.get('queryValue'), ofacResult);
    return { ...verdict, query: c.get('queryValue'), listDate, source: OFAC_SOURCE };
  }));

  return app;
}

// CIRCLE_API_KEY is a Worker secret (`npx wrangler secret put CIRCLE_API_KEY`) —
// never stored in this repo.
const authFor = (apiKey) => () => ({
  verify: { Authorization: `Bearer ${apiKey}` },
  settle: { Authorization: `Bearer ${apiKey}` },
});

// Directory crawlers (PayAPI/agent402/minia2a) read payTo from the 402 JSON
// body, but the SDK payload omits it — rewrite the final 402 response here
// (bsc-mint-radar commit 8f3f34e pattern: fix both the base64url
// PAYMENT-REQUIRED header payload and the JSON body mirror).
const withPayToInBody = async (response, sellerAddress) => {
  if (!response || response.status !== 402) return response;
  try {
    const headers = new Headers(response.headers);
    const hdr = headers.get('payment-required');
    if (hdr) {
      try {
        const b64 = hdr.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (hdr.length % 4)) % 4);
        const decoded = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
        let changed = false;
        for (const a of decoded?.accepts ?? []) {
          if (a.payTo !== sellerAddress) { a.payTo = sellerAddress; changed = true; }
        }
        if (changed) {
          const bin = Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64');
          headers.set('payment-required', bin.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''));
        }
      } catch { /* header stays as-is */ }
    }
    const payload = await response.json();
    let changed = false;
    for (const a of payload?.accepts ?? []) {
      if (a.payTo !== sellerAddress) { a.payTo = sellerAddress; changed = true; }
    }
    headers.delete('content-length');
    return new Response(JSON.stringify(payload), { status: 402, headers });
  } catch {
    return response;
  }
};

export default {
  async fetch(request, env, ctx) {
    const app = createWorkerApp({
      ...(env.SELLER_ADDRESS ? { sellerAddress: env.SELLER_ADDRESS } : {}),
      ...(env.FACILITATOR_URL ? { facilitatorUrl: env.FACILITATOR_URL } : {}),
      ...(env.PUBLIC_BASE_URL ? { publicBaseUrl: env.PUBLIC_BASE_URL } : {}),
    }, {
      facilitatorAuth: env.CIRCLE_API_KEY ? authFor(env.CIRCLE_API_KEY) : undefined,
    });
    const seller = env.SELLER_ADDRESS || '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512';
    return withPayToInBody(await app.fetch(request, env, ctx), seller);
  },
};
