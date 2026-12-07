'use strict';

const { createCipheriv, createDecipheriv, createHash, randomBytes } = require('node:crypto');

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function sha256Hex(value) {
  return createHash('sha256').update(String(value)).digest('hex');
}

function getEncryptionKey(secret) {
  return createHash('sha256').update(String(secret)).digest();
}

function encryptLicenseCode(code, secret) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getEncryptionKey(secret), iv);
  const encrypted = Buffer.concat([cipher.update(code, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}.${tag.toString('hex')}.${encrypted.toString('hex')}`;
}

function decryptLicenseCode(payload, secret) {
  const parts = String(payload || '').split('.');
  if (parts.length !== 3) return '';
  const [ivHex, tagHex, dataHex] = parts;
  const decipher = createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(secret),
    Buffer.from(ivHex, 'hex')
  );
  decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
  const plain = Buffer.concat([
    decipher.update(Buffer.from(dataHex, 'hex')),
    decipher.final()
  ]);
  return plain.toString('utf8');
}

function generateLicenseCode(product) {
  const prefix = product === 'outpost' ? 'OUT' : 'CLU';
  const raw = randomBytes(10).toString('hex').toUpperCase(); // 80 bits entropy -> 20 hex chars
  return `${prefix}-${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}`;
}

function maskLicenseCode(code) {
  const parts = String(code).split('-');
  if (parts.length < 3) return '••••';
  return `${parts[0]}-••••-••••-••••-${parts[parts.length - 1]}`;
}

function createSupabaseStore({ supabaseUrl, secretKey, encryptionSecret }) {
  const baseUrl = String(supabaseUrl || '').replace(/\/+$/, '');
  const restUrl = baseUrl.endsWith('/rest/v1') ? baseUrl : `${baseUrl}/rest/v1`;

  async function request(pathname, { method = 'GET', body, prefer } = {}) {
    const headers = {
      apikey: secretKey,
      Authorization: `Bearer ${secretKey}`,
      'Content-Type': 'application/json'
    };
    if (prefer) headers.Prefer = prefer;

    const response = await fetch(`${restUrl}${pathname}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined
    });

    const text = await response.text();
    let parsed = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = text;
    }

    if (!response.ok) {
      const err = new Error(
        (parsed && (parsed.message || parsed.error_description || parsed.hint)) ||
          `Supabase HTTP ${response.status}`
      );
      err.status = response.status;
      err.code = parsed?.code;
      throw err;
    }
    return parsed;
  }

  return {
    async findAccount(product, email) {
      const e = encodeURIComponent(normalizeEmail(email));
      const p = encodeURIComponent(product);
      const rows = await request(
        `/product_accounts?product=eq.${p}&email=eq.${e}&select=product,email,password_salt,password_hash&limit=1`
      );
      return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    },

    async createAccount(product, email, saltHex, hashHex) {
      try {
        await request('/product_accounts', {
          method: 'POST',
          prefer: 'return=minimal',
          body: {
            product,
            email: normalizeEmail(email),
            password_salt: saltHex,
            password_hash: hashHex
          }
        });
        return true;
      } catch (err) {
        if (err.status === 409 || err.code === '23505') return false;
        throw err;
      }
    },

    async createSession(tokenHash, product, email, expiresAtIso) {
      await request('/product_sessions', {
        method: 'POST',
        prefer: 'return=minimal',
        body: {
          token_hash: tokenHash,
          product,
          email: normalizeEmail(email),
          expires_at: expiresAtIso
        }
      });
    },

    async findSession(tokenHash, product) {
      const th = encodeURIComponent(tokenHash);
      const p = encodeURIComponent(product);
      const nowIso = encodeURIComponent(new Date().toISOString());
      const rows = await request(
        `/product_sessions?token_hash=eq.${th}&product=eq.${p}&expires_at=gt.${nowIso}&select=email,product,expires_at&limit=1`
      );
      return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
    },

    async deleteSession(tokenHash) {
      const th = encodeURIComponent(tokenHash);
      await request(`/product_sessions?token_hash=eq.${th}`, {
        method: 'DELETE',
        prefer: 'return=minimal'
      });
    },

    async findLicenseByPaymentId(paymentId) {
      const pid = encodeURIComponent(paymentId);
      const rows = await request(
        `/product_licenses?payment_id=eq.${pid}&select=id,product,email,code_masked,code_encrypted,status,activated_at,expires_at,created_at&limit=1`
      );
      if (!Array.isArray(rows) || rows.length === 0) return null;
      const row = rows[0];
      return {
        ...row,
        code: decryptLicenseCode(row.code_encrypted, encryptionSecret)
      };
    },

    async listLicensesForOwner(product, email) {
      const p = encodeURIComponent(product);
      const e = encodeURIComponent(normalizeEmail(email));
      const rows = await request(
        `/product_licenses?product=eq.${p}&email=eq.${e}&status=eq.active&order=created_at.desc&select=id,product,email,code_masked,code_encrypted,status,activated_at,expires_at,created_at,payment_id&limit=50`
      );
      if (!Array.isArray(rows)) return [];
      return rows.map((row) => ({
        ...row,
        code: decryptLicenseCode(row.code_encrypted, encryptionSecret)
      }));
    },

    async getActiveLicenseForOwner(product, email) {
      const all = await this.listLicensesForOwner(product, email);
      const now = Date.now();
      return (
        all.find((row) => !row.expires_at || new Date(row.expires_at).getTime() > now) || null
      );
    },

    async issueLicenseForPayment({
      product,
      email,
      paymentId,
      orderId,
      amountMinor,
      currency
    }) {
      const existing = await this.findLicenseByPaymentId(paymentId);
      if (existing) return existing;

      const code = generateLicenseCode(product);
      const normalized = code.toUpperCase();
      const codeHash = sha256Hex(normalized);
      const codeMasked = maskLicenseCode(normalized);
      const codeEncrypted = encryptLicenseCode(normalized, encryptionSecret);
      // Do NOT set expires_at on purchase: Outpost's 30-day timer starts only on first redemption in the app.
      const expiresAt = null;

      try {
        const inserted = await request('/product_licenses', {
          method: 'POST',
          prefer: 'return=representation',
          body: {
            product,
            email: normalizeEmail(email),
            code_hash: codeHash,
            code_masked: codeMasked,
            code_encrypted: codeEncrypted,
            payment_provider: 'razorpay',
            payment_id: paymentId,
            order_id: orderId || null,
            amount_minor: amountMinor,
            currency,
            status: 'active',
            max_activations: 2,
            expires_at: expiresAt
          }
        });
        const row = Array.isArray(inserted) ? inserted[0] : inserted;
        return { ...row, code: normalized };
      } catch (err) {
        if (err.status === 409 || err.code === '23505') {
          return this.findLicenseByPaymentId(paymentId);
        }
        throw err;
      }
    }
  };
}

module.exports = {
  createSupabaseStore,
  decryptLicenseCode,
  encryptLicenseCode,
  generateLicenseCode,
  maskLicenseCode,
  sha256Hex
};
