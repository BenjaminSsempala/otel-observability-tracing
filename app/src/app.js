const express = require('express');

const app = express();
const client = require('@prometheus-io/client');
const { context, trace, isSpanContextValid } = require('@opentelemetry/api');
const { logger } = require('./logger');

// OpenMetrics format, because the older Prometheus text format cannot carry
// exemplars (the trace ID attached to a sample).
const register = new client.Registry(client.Registry.OPENMETRICS_CONTENT_TYPE);

client.collectDefaultMetrics({
  register,
});

const httpRequests = new client.Counter({
  name: 'http_requests_total',
  help: 'Total HTTP requests',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
  enableExemplars: true,
});

const httpErrors = new client.Counter({
  name: 'http_errors_total',
  help: 'Total HTTP 5xx errors',
  labelNames: ['method', 'route', 'status_code'],
  registers: [register],
  enableExemplars: true,
});

const httpDuration = new client.Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route'],
  buckets: [0.05, 0.1, 0.3, 0.5, 1, 2, 5],
  registers: [register],
  enableExemplars: true,
});

// Trace ID of the request's span, as exemplar labels. undefined when there is
// no valid trace (e.g. tests without the SDK): the client then records no
// exemplar, whereas an empty object would print an empty "# {}" exemplar.
function traceExemplar() {
  const spanContext = trace.getActiveSpan()?.spanContext();
  return spanContext && isSpanContextValid(spanContext)
    ? { trace_id: spanContext.traceId }
    : undefined;
}

// Prometheus scrapes and Docker health checks are not user traffic; counting
// them would inflate the request rate and hide the real error rate.
const UNCOUNTED_PATHS = new Set(['/metrics', '/health']);

// The route pattern that handled the request, e.g. "/add/:a/:b". Using the
// pattern, not the path, keeps label values few. Only known once a route ran.
function routeOf(req) {
  return req.route?.path ? `${req.baseUrl}${req.route.path}` : 'unmatched';
}

// One JSON log line per request. Only the fields listed here are logged: no
// headers (cookies, Authorization) and no query string (may carry tokens).
app.use(function logRequest(req, res, next) {
  if (UNCOUNTED_PATHS.has(req.path)) {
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

app.use(function recordMetrics(req, res, next) {
  if (UNCOUNTED_PATHS.has(req.path)) {
    return next();
  }

  // Read the trace ID now: the request's span is active here, but not
  // necessarily inside the 'finish' callback below.
  const exemplarLabels = traceExemplar();
  const end = httpDuration.startTimer({}, exemplarLabels);

  res.on('finish', () => {
    const labels = {
      method: req.method,
      route: routeOf(req),
      status_code: String(res.statusCode),
    };

    httpRequests.inc({ labels, exemplarLabels });

    if (res.statusCode >= 500) {
      httpErrors.inc({ labels, exemplarLabels });
    }

    end({
      method: req.method,
      route: labels.route,
    });
  });

  next();
});

app.get('/metrics', async (req, res) => {
  res.set('Content-Type', register.contentType);
  res.end(await register.metrics());
});

if (process.env.ENABLE_TEST_ERROR_ROUTE === 'true') {
  app.get('/__test/error', (req, res) => {
    res.status(500).json({ error: 'Intentional error for alert testing' });
  });
}

app.get('/', (req, res) => {
  res.json({ message: 'Hello from the CI/CD pipeline!', version: process.env.APP_VERSION || 'dev' });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

// Base URL of the downstream service; compose sets it to http://downstream-service:4000.
const DOWNSTREAM_URL = process.env.DOWNSTREAM_URL || 'http://localhost:4000';
// Give up on the downstream call after this long instead of hanging the request.
const DOWNSTREAM_TIMEOUT_MS = 2000;

app.get('/add/:a/:b', async (req, res) => {
  const a = Number(req.params.a);
  const b = Number(req.params.b);
  if (!Number.isInteger(a) || !Number.isInteger(b)) {
    return res.status(400).json({ error: 'a and b must be integers' });
  }
  const result = a + b;
  try {
    const response = await fetch(`${DOWNSTREAM_URL}/describe/${result}`, {
      signal: AbortSignal.timeout(DOWNSTREAM_TIMEOUT_MS),
    });
    if (response.status === 400) {
      // The downstream service rejected the number: the user's input is the problem.
      return res.status(400).json({ error: 'result is out of range' });
    }
    if (!response.ok) {
      throw new Error(`downstream-service returned ${response.status}`);
    }
    const facts = await response.json();
    res.json({ result, even: facts.even, prime: facts.prime });
  } catch (err) {
    // Downstream down, slow or failing: report a bad gateway (counts as a 5xx error).
    logger.error({ err }, 'downstream call failed');
    res.status(502).json({ error: 'downstream service unavailable' });
  }
});

module.exports = app;
