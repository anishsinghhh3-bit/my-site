'use strict';

const { spawn } = require('node:child_process');
const { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { createReadStream, existsSync, readFileSync, realpathSync, statSync } = require('node:fs');
const { createServer } = require('node:http');
const path = require('node:path');
const { promisify } = require('node:util');
const { createSupabaseStore } = require('./supabase-db');

let metric = () => {};
try {
  ({ metric } = require('@vercel/functions'));
} catch {
  // Optional outside Vercel Functions
}

const root = realpathSync(__dirname);

function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return;
  const lines = readFileSync(filePath, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    const val = line.slice(eqIdx + 1).trim();
    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile(path.join(root, '.env'));

const args = process.argv.slice(2);
const port = Number(args.find((arg) => arg !== '--open') ?? process.env.PORT ?? 4173);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  throw new Error('Choose a port from 1 to 65535.');
}

const supabaseUrl = process.env.SUPABASE_URL;
const supabaseSecretKey = process.env.SUPABASE_SECRET_KEY;
const encryptionSecret = process.env.LICENSE_ENCRYPTION_SECRET;

if (!supabaseUrl || !supabaseSecretKey || !encryptionSecret) {
  throw new Error('Missing SUPABASE_URL, SUPABASE_SECRET_KEY, or LICENSE_ENCRYPTION_SECRET in .env');
}

const store = createSupabaseStore({
  supabaseUrl,
  secretKey: supabaseSecretKey,
  encryptionSecret
});

const passwordHash = promisify(scrypt);
const testSalt = randomBytes(16);
const testHash = randomBytes(64);
const sessionSeconds = 7 * 24 * 60 * 60;
const defaultUrl = `http://127.0.0.1:${port}`;
const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
for (const rawHost of [
  process.env.PUBLIC_HOST,
  process.env.VERCEL_URL,
  process.env.VERCEL_BRANCH_URL,
  process.env.VERCEL_PROJECT_PRODUCTION_URL
]) {
  if (!rawHost) continue;
  for (const part of String(rawHost).split(',')) {
    const trimmed = part.trim().toLowerCase();
    if (trimmed) allowedHosts.add(trimmed);
  }
}

function isAllowedHost(host) {
  if (!host) return false;
  if (allowedHosts.has(host)) return true;
  if (process.env.VERCEL === '1' && host.endsWith('.vercel.app')) return true;
  return false;
}

const COOKIES = {
  cluelessly: 'cluelessly_session',
  outpost: 'outpost_session'
};

const PRODUCTS = {
  cluelessly: {
    id: 'cluelessly',
    name: 'Cluelessly',
    description: 'Cluelessly for Windows — One-time License',
    amountMinor: Number(process.env.CLUELESSLY_AMOUNT_MINOR || 50000),
    currency: (process.env.RAZORPAY_CURRENCY || 'INR').toUpperCase(),
    staticLink: (process.env.RAZORPAY_PAYMENT_LINK_CLUELESSLY || '').trim()
  },
  outpost: {
    id: 'outpost',
    name: 'Outpost',
    description: 'Outpost for Windows — 30-Day Pass (starts on activation)',
    amountMinor: Number(process.env.OUTPOST_AMOUNT_MINOR || 60000),
    currency: (process.env.RAZORPAY_CURRENCY || 'INR').toUpperCase(),
    staticLink: (process.env.RAZORPAY_PAYMENT_LINK_OUTPOST || '').trim()
  }
};

const topLevelFiles = new Set([
  'index.html', 'outpost.html', 'account.html', 'checkout.html',
  'site.css', 'site.js', 'outpost.css', 'outpost.js', 'account.css', 'accounts.js',
  'favicon.ico', 'favicon.png'
]);
const contentTypes = {
  '.avif': 'image/avif',
  '.css': 'text/css; charset=utf-8',
  '.exe': 'application/octet-stream',
  '.gif': 'image/gif',
  '.html': 'text/html; charset=utf-8',
  '.ico': 'image/x-icon',
  '.jpeg': 'image/jpeg',
  '.jpg': 'image/jpeg',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
};

// Sliding-window rate limiter per IP+bucket to prevent brute-force attacks
const rateBuckets = new Map();
function checkRateLimit(key, maxHits = 20, windowMs = 10 * 60 * 1000) {
  const now = Date.now();
  const entry = rateBuckets.get(key);
  if (!entry || now - entry.start > windowMs) {
    rateBuckets.set(key, { start: now, count: 1 });
    return true;
  }
  entry.count += 1;
  return entry.count <= maxHits;
}

function clientIp(request) {
  const forwarded = request.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return String(request.socket?.remoteAddress || '127.0.0.1');
}

function json(response, status, value) {
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(value));
}

function redirect(response, destination) {
  response.writeHead(303, { Location: destination });
  response.end();
}

function normalizeProduct(value) {
  return value === 'outpost' ? 'outpost' : 'cluelessly';
}

function parseProductStrict(value) {
  if (value === 'cluelessly' || value === 'outpost') return value;
  return null;
}

function sessionToken(request, product) {
  const cname = COOKIES[product];
  const regex = new RegExp(`(?:^|;\\s*)${cname}=([a-f0-9]{64})(?:;|$)`);
  return request.headers.cookie?.match(regex)?.[1];
}

function tokenHash(token) {
  return createHash('sha256').update(token).digest('hex');
}

async function currentAccount(request, product) {
  const token = sessionToken(request, product);
  if (!token) return null;
  return store.findSession(tokenHash(token), product);
}

function sessionCookie(response, product, token, lifetime) {
  const cname = COOKIES[product];
  const secure = process.env.COOKIE_SECURE === 'true' || process.env.VERCEL === '1' ? '; Secure' : '';
  response.setHeader(
    'Set-Cookie',
    `${cname}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${lifetime}${secure}`
  );
}

async function startSession(request, response, product, email) {
  const token = randomBytes(32).toString('hex');
  const oldToken = sessionToken(request, product);
  const expiresAtIso = new Date(Date.now() + sessionSeconds * 1000).toISOString();
  await store.createSession(tokenHash(token), product, email, expiresAtIso);
  if (oldToken) {
    await store.deleteSession(tokenHash(oldToken)).catch(() => {});
  }
  sessionCookie(response, product, token, sessionSeconds);
}

async function readBody(request, maxBytes = 16384) {
  if (typeof request.body === 'string') {
    return Buffer.byteLength(request.body, 'utf8') > maxBytes ? null : request.body;
  }
  if (Buffer.isBuffer(request.body)) {
    return request.body.length > maxBytes ? null : request.body.toString('utf8');
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > maxBytes) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readJsonBody(request, maxBytes = 8192) {
  if (request.headers['content-type']?.split(';')[0] !== 'application/json') return null;
  if (request.body !== undefined && typeof request.body === 'object' && request.body !== null && !Buffer.isBuffer(request.body)) {
    return request.body;
  }
  const raw = await readBody(request, maxBytes);
  if (raw === null) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function parseCredentials(body) {
  if (!body || typeof body.email !== 'string' || typeof body.password !== 'string') return null;
  const product = parseProductStrict(body.product);
  if (!product) return null;
  const email = body.email.trim().toLowerCase();
  const { password } = body;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return null;
  if (password.length < 8 || password.length > 128) return null;
  return { product, email, password };
}

async function authenticate(request, response, create) {
  if (!checkRateLimit(`auth:${clientIp(request)}`, 20)) {
    return json(response, 429, { error: 'Too many attempts. Wait a few minutes and try again.' });
  }
  const body = await readJsonBody(request, 4096);
  const credentials = parseCredentials(body);
  if (!credentials) {
    return json(response, 400, { error: 'Enter a valid email, product, and password (8–128 characters).' });
  }

  const { product, email, password } = credentials;
  const account = create ? null : await store.findAccount(product, email);
  const salt = create ? randomBytes(16) : Buffer.from(account?.password_salt || '', 'hex');
  const effectiveSalt = salt.length === 16 ? salt : testSalt;
  const hash = await passwordHash(password, effectiveSalt, 64, {
    N: 32768,
    r: 8,
    p: 1,
    maxmem: 64 * 1024 * 1024
  });

  if (create) {
    const inserted = await store.createAccount(product, email, effectiveSalt.toString('hex'), hash.toString('hex'));
    if (!inserted) {
      return json(response, 409, {
        error: `An account for ${PRODUCTS[product].name} with this email already exists. Try signing in.`
      });
    }
  } else {
    const expectedHash = account ? Buffer.from(account.password_hash, 'hex') : testHash;
    if (!account || expectedHash.length !== hash.length || !timingSafeEqual(hash, expectedHash)) {
      return json(response, 401, { error: 'The email or password is incorrect.' });
    }
  }

  await startSession(request, response, product, email);
  metric('account.auth', 1, { action: create ? 'signup' : 'signin', product, outcome: 'success' });
  return json(response, create ? 201 : 200, { email, product });
}

function razorpayAuthHeader() {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  if (!keyId || !keySecret) return null;
  return 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
}

function timingSafeHexEqual(aHex, bHex) {
  const a = Buffer.from(String(aHex || ''), 'hex');
  const b = Buffer.from(String(bHex || ''), 'hex');
  if (a.length === 0 || a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

async function fetchRazorpayPayment(paymentId) {
  const auth = razorpayAuthHeader();
  if (!auth) throw new Error('Razorpay API keys are not configured in .env');
  const res = await fetch(`https://api.razorpay.com/v1/payments/${encodeURIComponent(paymentId)}`, {
    headers: { Authorization: auth }
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.description || `Razorpay returned HTTP ${res.status}`);
  }
  return data;
}

async function createDynamicRazorpayPaymentLink(productCfg, email, originUrl) {
  const auth = razorpayAuthHeader();
  if (!auth) return null;

  const referenceId = `${productCfg.id.slice(0, 3).toUpperCase()}-${Date.now()}-${randomBytes(3).toString('hex')}`;
  const res = await fetch('https://api.razorpay.com/v1/payment_links', {
    method: 'POST',
    headers: {
      Authorization: auth,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      amount: productCfg.amountMinor,
      currency: productCfg.currency,
      description: productCfg.description,
      reference_id: referenceId,
      customer: { email },
      notify: { email: true, sms: false },
      notes: {
        product: productCfg.id,
        email
      },
      callback_url: `${originUrl}/checkout.html?product=${productCfg.id}`,
      callback_method: 'get'
    })
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    throw new Error(data?.error?.description || `Razorpay payment link failed (HTTP ${res.status})`);
  }
  return data.short_url;
}

function publicFile(pathname) {
  const segments = pathname.slice(1).split('/');
  if (segments.length === 1 && topLevelFiles.has(segments[0])) return segments[0];

  const [folder, ...names] = segments;
  const extension = path.extname(names.at(-1) || '').toLowerCase();
  if (!names.length || names.some((name) => !/^[\w-][\w. -]*$/.test(name) || /[ .]$/.test(name))) return null;
  if (folder === 'assets' && contentTypes[extension] && !['.html', '.exe', '.js'].includes(extension)) {
    return path.join(folder, ...names);
  }
  if (folder === 'downloads' && extension === '.exe') return path.join(folder, ...names);
  return null;
}

function serveFile(request, response, pathname) {
  const relativeFile = publicFile(pathname);
  if (!relativeFile) return json(response, 404, { error: 'Page not found.' });

  let file;
  let size;
  try {
    file = realpathSync(path.join(root, relativeFile));
    if (!file.startsWith(`${root}${path.sep}`)) throw new Error('Outside the site directory');
    const stat = statSync(file);
    if (!stat.isFile()) throw new Error('Not a file');
    size = stat.size;
  } catch {
    return json(response, 404, { error: 'File not found.' });
  }

  const extension = path.extname(relativeFile).toLowerCase();
  const headers = { 'Content-Type': contentTypes[extension], 'Content-Length': size };
  if (extension === '.exe') headers['Content-Disposition'] = `attachment; filename="${path.basename(relativeFile)}"`;
  response.writeHead(200, headers);
  if (request.method === 'HEAD') {
    response.end();
    return;
  }

  const stream = createReadStream(file);
  stream.on('error', () => response.destroy());
  response.on('close', () => stream.destroy());
  stream.pipe(response);
}

async function handle(request, response) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('X-Content-Type-Options', 'nosniff');
  response.setHeader('X-Frame-Options', 'DENY');
  response.setHeader('Referrer-Policy', 'same-origin');
  response.setHeader('Content-Security-Policy', [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
    "font-src 'self' https://fonts.gstatic.com",
    "img-src 'self' data:",
    "connect-src 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'self'"
  ].join('; '));

  const host = request.headers.host?.toLowerCase();
  if (!isAllowedHost(host)) return json(response, 403, { error: 'Use a valid website address.' });

  const forwardedProto = String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  const originUrl = `${forwardedProto === 'https' || process.env.VERCEL === '1' ? 'https' : 'http'}://${host}`;

  let pathname;
  let product;
  try {
    const url = new URL(request.url, originUrl);
    pathname = decodeURIComponent(url.pathname);
    product = normalizeProduct(url.searchParams.get('product'));
  } catch {
    return json(response, 400, { error: 'Invalid URL.' });
  }

  // Signed Razorpay Webhook (works for both static Payment Links & dynamic Payment Links when live)
  if (request.method === 'POST' && pathname === '/api/razorpay/webhook') {
    const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
    if (!webhookSecret) return json(response, 503, { error: 'Webhook secret not configured.' });
    const rawBody = await readBody(request, 65536);
    const sig = String(request.headers['x-razorpay-signature'] || '');
    const expectedSig = createHmac('sha256', webhookSecret).update(rawBody || '').digest('hex');
    if (!timingSafeHexEqual(sig, expectedSig)) {
      return json(response, 401, { error: 'Invalid webhook signature.' });
    }
    try {
      const event = JSON.parse(rawBody);
      const payment = event?.payload?.payment?.entity;
      const link = event?.payload?.payment_link?.entity;
      if (payment && (event.event === 'payment.captured' || event.event === 'payment_link.paid')) {
        const notes = { ...(link?.notes || {}), ...(payment.notes || {}) };
        const p = parseProductStrict(notes.product);
        const email = String(notes.email || payment.email || '').trim().toLowerCase();
        if (p && email) {
          await store.issueLicenseForPayment({
            product: p,
            email,
            paymentId: payment.id,
            orderId: payment.order_id,
            amountMinor: payment.amount,
            currency: payment.currency || 'INR'
          });
        }
      }
      return json(response, 200, { ok: true });
    } catch (err) {
      return json(response, 400, { error: err.message });
    }
  }

  if (request.method === 'POST' && (pathname.startsWith('/api/account/') || pathname.startsWith('/api/checkout/'))) {
    const reqOrigin = request.headers.origin;
    if (reqOrigin && reqOrigin !== originUrl) {
      return json(response, 403, { error: 'Cross-origin requests are blocked.' });
    }

    if (pathname === '/api/account/signup') return authenticate(request, response, true);
    if (pathname === '/api/account/signin') return authenticate(request, response, false);
    if (pathname === '/api/account/signout') {
      const body = await readJsonBody(request, 1024);
      const p = parseProductStrict(body?.product) || product;
      const token = sessionToken(request, p);
      if (token) await store.deleteSession(tokenHash(token)).catch(() => {});
      sessionCookie(response, p, '', 0);
      return json(response, 200, { ok: true });
    }

    if (pathname === '/api/checkout/payment-link') {
      const body = await readJsonBody(request, 1024);
      const p = parseProductStrict(body?.product);
      if (!p) return json(response, 400, { error: 'Invalid product.' });
      const account = await currentAccount(request, p);
      if (!account) return json(response, 401, { error: 'Sign in to continue.' });

      if (p === 'cluelessly') {
        const existing = await store.getActiveLicenseForOwner(p, account.email);
        if (existing) {
          return json(response, 200, { alreadyPaid: true, license: { code: existing.code, expiresAt: existing.expires_at } });
        }
      }

      const cfg = PRODUCTS[p];
      if (cfg.staticLink) {
        metric('checkout.payment_link', 1, { product: p, mode: 'static' });
        return json(response, 200, { url: cfg.staticLink, mode: 'static' });
      }
      if (razorpayAuthHeader()) {
        const dynamicUrl = await createDynamicRazorpayPaymentLink(cfg, account.email, originUrl);
        metric('checkout.payment_link', 1, { product: p, mode: 'dynamic' });
        return json(response, 200, { url: dynamicUrl, mode: 'dynamic' });
      }
      return json(response, 503, {
        error: `Razorpay payment link is not configured yet. Add RAZORPAY_PAYMENT_LINK_${p.toUpperCase()} or RAZORPAY_KEY_ID/SECRET in .env.`
      });
    }

    if (pathname === '/api/checkout/verify-callback') {
      const body = await readJsonBody(request, 4096);
      const p = parseProductStrict(body?.product);
      if (!p) return json(response, 400, { error: 'Invalid product.' });
      const account = await currentAccount(request, p);
      if (!account) return json(response, 401, { error: 'Sign in to continue.' });

      const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
      if (!keySecret) return json(response, 503, { error: 'RAZORPAY_KEY_SECRET is not configured in .env.' });

      const {
        razorpay_payment_id,
        razorpay_payment_link_id,
        razorpay_payment_link_reference_id,
        razorpay_payment_link_status,
        razorpay_signature
      } = body || {};

      if (
        !razorpay_payment_id ||
        !razorpay_payment_link_id ||
        !razorpay_payment_link_reference_id ||
        !razorpay_payment_link_status ||
        !razorpay_signature
      ) {
        return json(response, 400, { error: 'Incomplete Razorpay payment verification parameters.' });
      }

      const payload = `${razorpay_payment_link_id}|${razorpay_payment_link_reference_id}|${razorpay_payment_link_status}|${razorpay_payment_id}`;
      const expectedSig = createHmac('sha256', keySecret).update(payload).digest('hex');
      if (!timingSafeHexEqual(razorpay_signature, expectedSig)) {
        return json(response, 400, { error: 'Payment signature verification failed.' });
      }
      if (razorpay_payment_link_status !== 'paid') {
        return json(response, 400, { error: `Payment status is "${razorpay_payment_link_status}", not paid.` });
      }

      const payment = await fetchRazorpayPayment(razorpay_payment_id);
      if (payment.status !== 'captured' && payment.status !== 'authorized') {
        return json(response, 400, { error: 'Payment has not been captured by Razorpay.' });
      }
      const cfg = PRODUCTS[p];
      if (Number(payment.amount) < cfg.amountMinor) {
        return json(response, 400, { error: 'Paid amount is less than the product price.' });
      }

      const issued = await store.issueLicenseForPayment({
        product: p,
        email: account.email,
        paymentId: payment.id,
        orderId: payment.order_id,
        amountMinor: payment.amount,
        currency: payment.currency || cfg.currency
      });

      return json(response, 200, {
        code: issued.code,
        maskedCode: issued.code_masked,
        expiresAt: issued.expires_at
      });
    }

    if (pathname === '/api/checkout/verify-payment-id') {
      if (!checkRateLimit(`verifypay:${clientIp(request)}`, 12)) {
        return json(response, 429, { error: 'Too many verification attempts. Please wait a few minutes.' });
      }
      const body = await readJsonBody(request, 1024);
      const p = parseProductStrict(body?.product);
      if (!p) return json(response, 400, { error: 'Invalid product.' });
      const account = await currentAccount(request, p);
      if (!account) return json(response, 401, { error: 'Sign in to continue.' });

      const paymentId = String(body?.paymentId || '').trim();
      if (!/^pay_[A-Za-z0-9]{8,32}$/.test(paymentId)) {
        return json(response, 400, { error: 'Enter a valid Razorpay Payment ID (starts with pay_).' });
      }

      const existing = await store.findLicenseByPaymentId(paymentId);
      if (existing) {
        if (existing.product === p && existing.email === account.email) {
          return json(response, 200, {
            code: existing.code,
            maskedCode: existing.code_masked,
            expiresAt: existing.expires_at
          });
        }
        return json(response, 409, { error: 'This payment ID has already been claimed.' });
      }

      const payment = await fetchRazorpayPayment(paymentId);
      if (payment.status !== 'captured') {
        return json(response, 400, { error: `Payment status is "${payment.status}". Only captured payments can be claimed.` });
      }
      const cfg = PRODUCTS[p];
      if (Number(payment.amount) < cfg.amountMinor) {
        return json(response, 400, { error: 'Paid amount does not match this product price.' });
      }
      if (payment.notes?.product && payment.notes.product !== p) {
        return json(response, 400, { error: 'This payment belongs to the other product.' });
      }
      if (payment.email && payment.email.toLowerCase() !== account.email) {
        return json(response, 403, { error: 'Payment email does not match the signed-in account email.' });
      }

      const issued = await store.issueLicenseForPayment({
        product: p,
        email: account.email,
        paymentId: payment.id,
        orderId: payment.order_id,
        amountMinor: payment.amount,
        currency: payment.currency || cfg.currency
      });

      return json(response, 200, {
        code: issued.code,
        maskedCode: issued.code_masked,
        expiresAt: issued.expires_at
      });
    }

    return json(response, 404, { error: 'Page not found.' });
  }

  if (!['GET', 'HEAD'].includes(request.method)) return json(response, 405, { error: 'Method not allowed.' });

  if (pathname === '/api/account') {
    const account = await currentAccount(request, product);
    if (!account) return json(response, 401, { error: 'Sign in to continue.' });
    const licenses = await store.listLicensesForOwner(product, account.email);
    const activeLicense =
      licenses.find((row) => !row.expires_at || new Date(row.expires_at).getTime() > Date.now()) || null;
    const cfg = PRODUCTS[product];
    return json(response, 200, {
      email: account.email,
      product,
      paymentReady: Boolean(cfg.staticLink || razorpayAuthHeader()),
      staticPaymentLink: cfg.staticLink || null,
      hasRazorpayApi: Boolean(razorpayAuthHeader()),
      license: activeLicense
        ? {
            code: activeLicense.code,
            maskedCode: activeLicense.code_masked,
            activatedAt: activeLicense.activated_at,
            expiresAt: activeLicense.expires_at
          }
        : null,
      licenses: licenses.map((row) => ({
        code: row.code,
        maskedCode: row.code_masked,
        activatedAt: row.activated_at,
        expiresAt: row.expires_at,
        createdAt: row.created_at
      }))
    });
  }

  if (pathname === '/checkout.html' && !(await currentAccount(request, product))) {
    return redirect(response, `/account.html?mode=signin&product=${product}`);
  }
  if (pathname === '/account.html' && (await currentAccount(request, product))) {
    return redirect(response, `/checkout.html?product=${product}`);
  }
  return serveFile(request, response, pathname === '/' ? '/index.html' : pathname);
}

if (require.main === module) {
  const server = createServer((request, response) => {
    handle(request, response).catch((error) => {
      console.error(error.message);
      if (response.headersSent) response.destroy();
      else {
        const msg =
          String(error.message || '').includes('product_accounts') || error.status === 404
            ? 'Database tables are not set up yet. Run supabase/schema.sql in your Supabase SQL Editor.'
            : 'Something went wrong. Try again in a moment.';
        json(response, 500, { error: msg });
      }
    });
  });

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE') console.error(`Port ${port} is busy. Restart with a different port, such as node server.js 4174 --open.`);
    else console.error(error.message);
    process.exitCode = 1;
  });

  server.listen(port, '127.0.0.1', () => {
    console.log(`Cluelessly website is running at ${defaultUrl}`);
    if (!args.includes('--open')) return;

    let command = 'xdg-open';
    let browserArgs = [defaultUrl];
    if (process.platform === 'darwin') command = 'open';
    if (process.platform === 'win32') {
      command = 'powershell.exe';
      browserArgs = ['-NoProfile', '-NonInteractive', '-Command', `Start-Process -FilePath '${defaultUrl}'`];
    }

    const browser = spawn(command, browserArgs, { detached: true, stdio: 'ignore', windowsHide: true });
    browser.on('error', () => console.log(`Open ${defaultUrl} in your browser.`));
    browser.unref();
  });
}

module.exports = { handle };
