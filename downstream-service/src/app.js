const express = require('express');
const { context } = require('@opentelemetry/api');
const { logger } = require('./logger');

const app = express();

// Largest number accepted. Checking for primes is a loop up to sqrt(n), so an
// unbounded input would let a caller keep the CPU busy.
const MAX_N = 1e12;

function isPrime(n) {
  if (n < 2) return false;
  if (n % 2 === 0) return n === 2;
  for (let i = 3; i * i <= n; i += 2) {
    if (n % i === 0) return false;
  }
  return true;
}

// Docker health checks are not user traffic.
const UNLOGGED_PATHS = new Set(['/health']);

// The route pattern that handled the request, e.g. "/describe/:n".
// Only known once a route ran.
function routeOf(req) {
  return req.route?.path ? `${req.baseUrl}${req.route.path}` : 'unmatched';
}

// One JSON log line per request. Only the fields listed here are logged: no
// headers (cookies, Authorization) and no query string (may carry tokens).
app.use(function logRequest(req, res, next) {
  if (UNLOGGED_PATHS.has(req.path)) {
    return next();
  }

  // Save the request's trace context now: the pino instrumentation adds
  // trace_id and span_id from the active context, which may not be set
  // inside the 'finish' callback.
  const requestContext = context.active();
  const start = performance.now();

  res.on('finish', () => {
    const fields = {
      method: req.method,
      route: routeOf(req),
      path: req.path,
      status_code: res.statusCode,
      duration_ms: Math.round((performance.now() - start) * 10) / 10,
    };
    let level = 'info';
    if (res.statusCode >= 500) level = 'error';
    else if (res.statusCode >= 400) level = 'warn';

    context.with(requestContext, () => logger[level](fields, 'request completed'));
  });
  next();
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

app.get('/describe/:n', (req, res) => {
  const n = Number(req.params.n);
  if (!Number.isSafeInteger(n) || Math.abs(n) > MAX_N) {
    return res.status(400).json({ error: `n must be an integer between -${MAX_N} and ${MAX_N}` });
  }
  res.json({ n, even: n % 2 === 0, prime: isPrime(n) });
});

module.exports = app;
