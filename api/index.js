'use strict';

let metric = () => {};
try {
  ({ metric } = require('@vercel/functions'));
} catch {
  // Optional outside Vercel Functions
}

const { handle } = require('../server');

function normalizeApiUrl(rawUrl) {
  const parsed = new URL(rawUrl || '/api', 'http://localhost');
  const pathSegments = parsed.searchParams.getAll('__path');
  parsed.searchParams.delete('__path');

  if (parsed.pathname === '/api/index' || parsed.pathname === '/api/index.js') {
    const joined = pathSegments.filter(Boolean).join('/');
    parsed.pathname = joined ? `/api/${joined}` : '/api';
  }

  return `${parsed.pathname}${parsed.search}`;
}

module.exports = async function handler(req, res) {
  const startedAt = performance.now();
  req.url = normalizeApiUrl(req.url);
  const route = req.url.split('?')[0];

  try {
    await handle(req, res);
    metric('api.duration_ms', performance.now() - startedAt, { route, outcome: 'ok' });
  } catch (error) {
    console.error(error?.message || error);
    metric('api.duration_ms', performance.now() - startedAt, { route, outcome: 'error' });
    if (res.headersSent) {
      res.destroy();
      return;
    }
    const msg =
      String(error?.message || '').includes('product_accounts') || error?.status === 404
        ? 'Database tables are not set up yet. Run supabase/schema.sql in your Supabase SQL Editor.'
        : 'Something went wrong. Try again in a moment.';
    res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: msg }));
  }
};

module.exports.config = {
  api: {
    bodyParser: false
  }
};
