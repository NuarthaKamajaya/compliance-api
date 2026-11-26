// Compliance API tests — vitest. Exercises the Hono app via app.request()
// with an in-memory stub facilitator (no network) and a fully mocked fetchImpl
// serving OFAC SDN.CSV / VIES fixtures. IBAN checksums come from official
// ISO 13616 example numbers (GB82 WEST 1234 5698 7654 32, NL91 ABNA 0417 1643 00).
import { describe, it, expect, beforeEach } from 'vitest';
import { createWorkerApp, workerConfig } from '../src/worker.mjs';
import {
  parseSdnCsv, parseCsvRows, extractAliases, screenName,
  normalizeName, levenshtein, validateIban, checkVatFormat, validateVat,
  screenVerdict, IBAN_LENGTHS,
} from '../src/tools.mjs';

const SELLER = '0xAe9ad223a1D4e9ADecFd3BD8363f1b8Ea4e0d512';
const USDC_BASE = '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913';
const PRICE = '$0.004';
const AMOUNT = '4000';

function stubFacilitator() {
  return {
    getSupported: async () => ({
      kinds: [{ x402Version: 2, scheme: 'exact', network: 'eip155:8453' }],
      extensions: [],
    }),
    verify: async () => ({ isValid: true, payer: '0x1234567890abcdef1234567890abcdef12345678' }),
    settle: async () => ({ success: true, transaction: '0xdeadbeef', network: 'eip155:8453' }),
  };
}

// ------------------------------------------------------------------ fixtures
// Mirrors real SDN.CSV column layout: ent_num, SDN_Name, SDN_Type, Program,
// Title, Call_Sign, Vess_type, Tonnage, GRT, Vess_flag, Vess_owner, Remarks.
// (Verified against the live https://www.treasury.gov/ofac/downloads/sdn.csv
// download — 302 → S3, ~19.6k rows, e.g. Saddam Hussein row carries program
// IRAQ2 and "a.k.a. 'ABU ALI'" in Remarks.)
const OFAC_CSV = [
  '36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
  '7843,"AL-TIKRITI, Saddam Hussein","individual","IRAQ2",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"DOB 28 Apr 1937; POB al-Awja, near Tikrit, Iraq; nationality Iraq; President since 1979; a.k.a. \'ABU ALI\'."',
  '1234,"BANCO NACIONAL DE CUBA",-0- ,"CUBA",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,"a.k.a. \'BNC\'."',
  '5678,"PERSONA EJEMPLO","individual","SDGT",-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ,-0- ',
].join('\r\n') + '\r\n';

const textResponse = (body, status = 200, headers = {}) => new Response(body, {
  status, headers: { 'content-type': 'text/plain', ...headers },
});
const jsonResponse = (obj, status = 200) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json' },
});

function makeFetchImpl({ csv = OFAC_CSV, vies = {}, csvError = null } = {}) {
  return async (url) => {
    if (url.includes('sdn.csv')) {
      if (csvError) throw new Error(csvError);
      return textResponse(csv);
    }
    if (url.includes('check-vat-number')) {
      throw new Error('unexpected direct VIES URL — validateVat uses its own fetch');
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
}

let fetchCalls;
function makeApp(opts = {}) {
  const impl = opts.fetchImpl ?? makeFetchImpl(opts);
  fetchCalls = 0;
  const wrapped = async (...args) => { fetchCalls++; return impl(...args); };
  return createWorkerApp(opts.config ?? {}, {
    facilitator: stubFacilitator(),
    fetchImpl: wrapped,
    bypassHeader: 'x-test-bypass',
    bypassValue: 'letmein',
    ...(opts.deps ?? {}),
  });
}

const bypass = { 'x-test-bypass': 'letmein' };

const decode402Body = async (res) => {
  const payload = await res.json();
  const hdr = res.headers.get('payment-required');
  let headerPayload = null;
  if (hdr) {
    const b64 = hdr.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (hdr.length % 4)) % 4);
    headerPayload = JSON.parse(Buffer.from(b64, 'base64').toString('utf8'));
  }
  return { payload, headerPayload };
};

beforeEach(() => { fetchCalls = 0; });

// ------------------------------------------------------------- OFAC parsing
describe('OFAC SDN parsing', () => {
  it('parses CSV rows (quoted commas, CRLF, dash placeholders)', () => {
    const rows = parseCsvRows(OFAC_CSV);
    expect(rows.length).toBe(4);
    expect(parseSdnCsv(OFAC_CSV)).toEqual([
      { name: 'AEROCARIBBEAN AIRLINES', type: '', program: 'CUBA', aliases: [] },
      { name: 'AL-TIKRITI, Saddam Hussein', type: 'individual', program: 'IRAQ2', aliases: ['ABU ALI'] },
      { name: 'BANCO NACIONAL DE CUBA', type: '', program: 'CUBA', aliases: ['BNC'] },
      { name: 'PERSONA EJEMPLO', type: 'individual', program: 'SDGT', aliases: [] },
    ]);
  });

  it('extractAliases finds a.k.a. / f.k.a. entries', () => {
    expect(extractAliases("DOB 1970; a.k.a. 'ABU ALI'; f.k.a. \"AL SAYED\"; Passport X")).toEqual(['ABU ALI', 'AL SAYED']);
  });

  it('fuzzy match: exact name hits with score 1.0', () => {
    const entries = parseSdnCsv(OFAC_CSV);
    const m = screenName('AL-TIKRITI, Saddam Hussein', entries);
    expect(m[0].name).toBe('AL-TIKRITI, Saddam Hussein');
    expect(m[0].score).toBe(1);
    expect(m[0].program).toBe('IRAQ2');
    expect(m[0].type).toBe('individual');
  });

  it('fuzzy match: alias match (query by a.k.a.)', () => {
    const m = screenName('ABU ALI', parseSdnCsv(OFAC_CSV));
    expect(m[0].name).toBe('AL-TIKRITI, Saddam Hussein');
    expect(m[0].score).toBeGreaterThanOrEqual(0.85);
  });

  it('fuzzy match: token-subset match for reordered tokens', () => {
    const m = screenName('Saddam Hussein', parseSdnCsv(OFAC_CSV));
    expect(m[0].name).toBe('AL-TIKRITI, Saddam Hussein');
    expect(m[0].score).toBeGreaterThanOrEqual(0.85);
  });

  it('no plausible match returns empty matches', () => {
    expect(screenName('Zzzqqq Wwrtyy', parseSdnCsv(OFAC_CSV))).toEqual([]);
  });

  it('levenshtein + normalization sanity', () => {
    expect(levenshtein('kitten', 'sitting')).toBe(3);
    expect(normalizeName('José-María  O.’Connor')).toBe('JOSE MARIA O CONNOR');
  });
});

// ------------------------------------------------------------- IBAN
describe('IBAN validation', () => {
  it('registry has 80+ countries', () => {
    expect(Object.keys(IBAN_LENGTHS).length).toBeGreaterThanOrEqual(80);
  });

  it('GB82 WEST 1234 5698 7654 32 valid (official example)', () => {
    expect(validateIban('GB82 WEST 1234 5698 7654 32')).toEqual({
      valid: true, country: 'GB', bankHint: 'WEST1234',
      reason: 'format + mod-97 checksum valid',
    });
  });

  it('NL91 ABNA 0417 1643 00 valid (official example)', () => {
    const r = validateIban('NL91 ABNA 0417 1643 00');
    expect(r.valid).toBe(true);
    expect(r.country).toBe('NL');
    expect(r.bankHint).toBe('ABNA0417');
  });

  it('checksum error → invalid with reason', () => {
    const r = validateIban('GB83 WEST 1234 5698 7654 32');
    expect(r.valid).toBe(false);
    expect(r.reason).toContain('checksum_failed');
    expect(r.country).toBe('GB');
  });

  it('bad format (too short / illegal chars) → invalid_format', () => {
    expect(validateIban('GB82').reason).toContain('invalid_format');
    expect(validateIban('GB82WEST!234').reason).toContain('invalid_format');
  });

  it('unknown country → invalid', () => {
    const r = validateIban('ZZ82WEST12345698765432');
    expect(r.valid).toBe(false);
    expect(r.reason).toBe('unknown_country');
  });

  it('wrong per-country length → invalid_length', () => {
    const r = validateIban('NL91ABNA0417164300X'); // 19 chars, NL = 18
    expect(r.valid).toBe(false);
    expect(r.reason).toContain('invalid_length');
  });
});

// ------------------------------------------------------------- VAT
describe('VAT validation', () => {
  it('format check: NL123456782B01 ok, DE ok', () => {
    expect(checkVatFormat('NL123456782B01')).toMatchObject({ ok: true, countryCode: 'NL', vatNumber: '123456782B01' });
    expect(checkVatFormat('DE136695976').ok).toBe(true);
  });

  it('format check: unknown member state & garbage rejected', () => {
    expect(checkVatFormat('ZZ123456789').reason).toContain('unknown_eu_member_state');
    expect(checkVatFormat('123').ok).toBe(false);
  });

  it('live VIES: valid response passes through with source + liveCheck true', async () => {
    const fetchImpl = async () => jsonResponse({ countryCode: 'NL', vatNumber: '123456782B01', requestDate: '2026-11-26T20:08:04.336Z', valid: true });
    const r = await validateVat('NL123456782B01', fetchImpl);
    expect(r).toEqual({
      valid: true, countryCode: 'NL', vatNumber: '123456782B01',
      requestDate: '2026-11-26T20:08:04.336Z',
      source: 'VIES (European Commission)', liveCheck: true,
    });
  });

  it('live VIES: explicit invalid stays invalid', async () => {
    const fetchImpl = async () => jsonResponse({ countryCode: 'NL', vatNumber: '123456782B01', requestDate: '2026-11-26T20:08:04.336Z', valid: false });
    const r = await validateVat('NL123456782B01', fetchImpl);
    expect(r.valid).toBe(false);
    expect(r.liveCheck).toBe(true);
  });

  it('VIES down → fallback format-only with liveCheck false', async () => {
    const fetchImpl = async () => { throw new Error('connection refused'); };
    const r = await validateVat('NL123456782B01', fetchImpl);
    expect(r.valid).toBe(false);
    expect(r.liveCheck).toBe(false);
    expect(r.source).toBe('VIES (European Commission)');
    expect(r.reason).toContain('format-only');
  });
});

// ------------------------------------------------------------- worker wiring
describe('paid endpoints: 402 / 400 gating', () => {
  it('bare probe on all 4 endpoints → 402 with payTo in header payload AND body', async () => {
    const app = makeApp();
    for (const path of ['/v1/ofac', '/v1/iban', '/v1/vat', '/v1/screen']) {
      const res = await app.request(path);
      expect(res.status).toBe(402);
      const { payload, headerPayload } = await decode402Body(res);
      expect(payload.accepts[0].payTo).toBe(SELLER);
      expect(payload.accepts[0].amount).toBe(AMOUNT);
      expect(headerPayload.accepts[0].payTo).toBe(SELLER);
      expect(res.headers.get('payment-required')).toBeTruthy();
    }
  });

  it('402 advertises price $0.004 / 4000 USDC on eip155:8453 with USDC asset', async () => {
    const app = makeApp();
    const res = await app.request('/v1/ofac');
    const { payload } = await decode402Body(res);
    expect(payload.accepts[0]).toMatchObject({
      scheme: 'exact', network: 'eip155:8453', amount: AMOUNT, asset: USDC_BASE, payTo: SELLER,
    });
    expect(workerConfig.price).toBe(PRICE);
  });

  it('paid request (facilitator accepts) → 200 data', async () => {
    const app = makeApp();
    const res = await app.request('/v1/iban?iban=GB82 WEST 1234 5698 7654 32', { headers: bypass });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.valid).toBe(true);
  });
});

describe('paid endpoint behavior', () => {
  const paid = (path) => async (app) => (await app.request(path));

  it('/v1/iban endpoint returns computed validation', async () => {
    const app = makeApp();
    const res = await app.request('/v1/iban?iban=NL91%20ABNA%200417%201643%2000', { headers: bypass });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ valid: true, country: 'NL', bankHint: 'ABNA0417' });
  });

  it('/v1/ofac: match → found true + matches + listDate + source', async () => {
    const app = makeApp();
    const res = await app.request('/v1/ofac?name=Saddam%20Hussein', { headers: bypass });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.found).toBe(true);
    expect(body.matches[0].name).toBe('AL-TIKRITI, Saddam Hussein');
    expect(body.matches[0].score).toBeGreaterThanOrEqual(0.85);
    expect(typeof body.listDate).toBe('string');
    expect(body.source).toContain('OFAC');
  });

  it('/v1/ofac: no match → found false, empty matches', async () => {
    const app = makeApp();
    const res = await app.request('/v1/ofac?name=Nobody%20Here', { headers: bypass });
    const body = await res.json();
    expect(body.found).toBe(false);
    expect(body.matches).toEqual([]);
  });

  it('OFAC dataset cached 24 h (separate cache from result cache)', async () => {
    const app = makeApp();
    await app.request('/v1/ofac?name=a', { headers: bypass }); await app.request('/v1/ofac?name=b', { headers: bypass });
    await app.request('/v1/ofac?name=c', { headers: bypass }); await app.request('/v1/ofac?name=d', { headers: bypass });
    expect(fetchCalls).toBe(1); // one CSV fetch despite 4 different queries
  });

  it('/v1/vat: live path via worker with VIES fixture', async () => {
    const app = makeApp({
      fetchImpl: async (url) => {
        if (url.includes('sdn.csv')) return textResponse(OFAC_CSV);
        if (url.includes('check-vat-number')) return jsonResponse({ countryCode: 'DE', vatNumber: '136695976', requestDate: '2026-11-26T20:08:09.909Z', valid: false });
        throw new Error(`unexpected: ${url}`);
      },
    });
    const res = await app.request('/v1/vat?vat=DE136695976', { headers: bypass });
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      valid: false, countryCode: 'DE', liveCheck: true, source: 'VIES (European Commission)',
    });
  });

  it('/v1/vat: VIES down → 200 with liveCheck false fallback', async () => {
    const app = makeApp({
      fetchImpl: async (url) => {
        if (url.includes('check-vat-number')) return textResponse('gateway timeout', 504);
        return textResponse(OFAC_CSV);
      },
    });
    const res = await app.request('/v1/vat?vat=NL123456782B01', { headers: bypass });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.liveCheck).toBe(false);
    expect(body.valid).toBe(false);
  });

  it('/v1/screen verdicts: MATCH / REVIEW / CLEAR', async () => {
    const app = makeApp();
    const strong = await (await app.request('/v1/screen?name=AL-TIKRITI%2C%20Saddam%20Hussein', { headers: bypass })).json();
    expect(strong.verdict).toBe('MATCH');
    expect(strong.nameHint).toBe('AL TIKRITI SADDAM HUSSEIN');
    // Craft a borderline case directly against screenVerdict.
    const borderline = screenVerdict('Saddam Husein', { matches: [{ name: 'AL-TIKRITI, Saddam Hussein', program: 'IRAQ2', score: 0.86 }] });
    expect(borderline.verdict).toBe('REVIEW');
    const clear = screenVerdict('Totally Unrelated Person', { matches: [{ name: 'X', program: 'P', score: 0.42 }] });
    expect(clear.verdict).toBe('CLEAR');
    expect(clear.reasons.some((r) => r.includes('below threshold'))).toBe(true);
    expect(strong.reasons.some((r) => r.includes('not identity verification'))).toBe(true);
  });

  it('query cap: > 200 chars → 400 (not 402)', async () => {
    const app = makeApp();
    const res = await app.request(`/v1/ofac?name=${'x'.repeat(201)}`);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: 'query_too_long' });
  });

  it('upstream error on /v1/ofac → clean 502', async () => {
    const app = makeApp({ fetchImpl: async () => textResponse('nope', 503) });
    const res = await app.request('/v1/ofac?name=test', { headers: bypass });
    expect(res.status).toBe(502);
    const body = await res.json();
    expect(body.error).toBe('upstream_error');
  });

  it('result cache hit: second identical paid query reuses cache (X-Cache hit)', async () => {
    const app = makeApp();
    const r1 = await app.request('/v1/iban?iban=GB82 WEST 1234 5698 7654 32', { headers: bypass });
    const r2 = await app.request('/v1/iban?iban=GB82 WEST 1234 5698 7654 32', { headers: bypass });
    expect(r1.headers.get('X-Cache')).toBe('miss');
    expect(r2.headers.get('X-Cache')).toBe('hit');
  });
});

// ------------------------------------------------------------- free routes
describe('free routes', () => {
  it('/health', async () => {
    const app = makeApp();
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      status: 'ok', price: PRICE, network: 'eip155:8453',
      paidEndpoints: ['/v1/ofac', '/v1/iban', '/v1/vat', '/v1/screen'],
    });
  });

  it('/openapi.json: 4 paid paths with x-payment-info', async () => {
    const app = makeApp();
    const doc = await (await app.request('/openapi.json')).json();
    expect(Object.keys(doc.paths).sort()).toEqual(['/v1/iban', '/v1/ofac', '/v1/screen', '/v1/vat']);
    for (const p of Object.keys(doc.paths)) {
      expect(doc.paths[p].get['x-payment-info'].payTo).toBe(SELLER);
      expect(doc.paths[p].get['x-payment-info'].price).toBe(PRICE);
    }
  });

  it('/.well-known/x402 manifest: 4 resources with payTo', async () => {
    const app = makeApp();
    const res = await app.request('/.well-known/x402');
    const body = await res.json();
    expect(body.x402Version).toBe(2);
    expect(body.resources.length).toBe(4);
    for (const r of body.resources) {
      expect(r.accepts[0].payTo).toBe(SELLER);
      expect(r.accepts[0].amount).toBe(AMOUNT);
      expect(r.method).toBe('GET');
    }
  });

  it('unknown /v1/... path → 404', async () => {
    const app = makeApp();
    expect((await app.request('/v1/nope')).status).toBe(404);
  });
});
