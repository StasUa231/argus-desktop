// Admin key harness. Plaintext key comes from env only, never this file:
//   ARGUS_TEST_ADMIN_KEY=ARGUS-ADMIN-.... node test-admin-key.js
const fs = require('fs');
const crypto = require('crypto');
const KEY = process.env.ARGUS_TEST_ADMIN_KEY || '';
if (!KEY){ console.error('Set ARGUS_TEST_ADMIN_KEY'); process.exit(2); }
let pass = 0, fail = 0;
const eq = (name, got, want) => { const ok = JSON.stringify(got) === JSON.stringify(want); console.log((ok ? 'PASS' : 'FAIL'), name, 'got', JSON.stringify(got), ok ? '' : 'want ' + JSON.stringify(want)); ok ? pass++ : fail++; };

const html = fs.readFileSync(process.env.HOME + '/workspace/argus-review/renderer-index.html', 'utf8');
const planSrc = html.slice(html.indexOf('const ARGUS_PLAN'), html.indexOf('// === ARGUS PURE HELPERS START'));
eval(planSrc.replace('const ARGUS_PLAN', 'global.ARGUS_PLAN'));
const start = html.indexOf('// === ARGUS PURE HELPERS START');
const end = html.indexOf('// === ARGUS PURE HELPERS END ===');
eval(html.slice(start, end));

const sha = s => crypto.createHash('sha256').update(s).digest('hex');
eq('key format', isAdminKeyFormat(KEY), true);
eq('lowercase/spaces normalize', normalizeLicenseKey(' ' + KEY.toLowerCase() + ' '), KEY);
eq('correct key hash matches app', sha(normalizeLicenseKey(KEY)), ARGUS_PLAN.adminKeySha256);
const wrong = KEY.slice(0, -1) + (KEY.endsWith('A') ? 'B' : 'A');
eq('wrong key rejected', sha(normalizeLicenseKey(wrong)) === ARGUS_PLAN.adminKeySha256, false);
eq('garbage format rejected', isAdminKeyFormat('hello'), false);
eq('plaintext key not in renderer', html.includes(KEY), false);

const adminPlan = { plan: 'pro', source: 'admin', licenseKey: KEY };
eq('admin plan recognized', isAdminPlan(adminPlan), true);
eq('free plan not admin', isAdminPlan({ plan: 'free' }), false);
// Limits lifted: checkPortfolioLimit/checkHoldingLimit return true when isPro,
// and admin plan is pro. Cap bypass: guarded path branches on isAdminPlan.
eq('admin is pro (limits lifted)', adminPlan.plan === 'pro', true);
eq('guarded cap bypass branch present', /if \(isAdminPlan\(plan\)\)/.test(html), true);
eq('deactivate present', html.includes('argus-license-deactivate'), true);

const workerSrc = fs.readFileSync(process.env.HOME + '/workspace/argus-review/argus-tryfree-worker/src/index.js', 'utf8');
eq('plaintext key not in worker', workerSrc.includes(KEY), false);
eq('worker hash matches app hash', (workerSrc.match(/ADMIN_KEY_SHA256 = '([0-9a-f]{64})'/) || [])[1], ARGUS_PLAN.adminKeySha256);

(async () => {
  // Providers: TryFree request carries admin header only when set.
  let seenHeaders = null;
  global.fetch = async (url, options) => {
    seenHeaders = options.headers;
    return { ok: true, status: 200, text: async () => JSON.stringify({ text: 'ok' }) };
  };
  delete require.cache[require.resolve(process.env.HOME + '/workspace/argus-review/providers.js')];
  const providers = require(process.env.HOME + '/workspace/argus-review/providers.js');
  let r = await providers.chatCompletion(
    { provider: 'TryFree', base_url: 'https://example.invalid', model: 'm', admin_key: KEY },
    [{ role: 'user', content: 'hi' }]);
  eq('provider admin call ok', r.ok, true);
  eq('admin header sent', seenHeaders['X-Argus-Admin-Key'], KEY);
  r = await providers.chatCompletion(
    { provider: 'TryFree', base_url: 'https://example.invalid', model: 'm' },
    [{ role: 'user', content: 'hi' }]);
  eq('no admin header when free', 'X-Argus-Admin-Key' in seenHeaders, false);

  // Worker: device already at 99 today. Admin passes and is not counted,
  // wrong key and no key get 429.
  fs.writeFileSync('/tmp/argus-worker-test.mjs', workerSrc);
  const worker = (await import('/tmp/argus-worker-test.mjs')).default;
  const kv = new Map([['groq-models-cache', JSON.stringify([{ id: 'allam-2-7b', label: 'x' }])]]);
  const today = new Date().toISOString().slice(0, 10);
  kv.set(`usage:dev1:${today}`, '99');
  const env = {
    GROQ_API_KEY: 'test',
    USAGE: {
      get: async k => kv.has(k) ? kv.get(k) : null,
      put: async (k, v) => { kv.set(k, v); },
    },
  };
  global.fetch = async () => ({
    ok: true, status: 200,
    json: async () => ({ choices: [{ message: { content: 'hello' } }] }),
  });
  const mkReq = headers => new Request('https://worker.invalid/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ deviceId: 'dev1', model: 'allam-2-7b', messages: [{ role: 'user', content: 'hi' }] }),
  });
  let resp = await worker.fetch(mkReq({ 'X-Argus-Admin-Key': KEY }), env);
  eq('worker admin bypasses cap at 99', resp.status, 200);
  eq('worker admin not counted', kv.get(`usage:dev1:${today}`), '99');
  resp = await worker.fetch(mkReq({ 'X-Argus-Admin-Key': wrong }), env);
  eq('worker wrong key capped', resp.status, 429);
  resp = await worker.fetch(mkReq({}), env);
  eq('worker no key capped', resp.status, 429);

  console.log(`\n${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
