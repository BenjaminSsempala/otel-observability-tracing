// JSON logger for downstream-service. Each log call writes one JSON object per line to stdout.
// Inside a traced request, OpenTelemetry's pino instrumentation (loaded by
// tracing.js) adds trace_id and span_id to every line, so a log can be matched
// to its trace in Jaeger.

const pino = require('pino');

function createLogger(destination) {
  return pino(
    {
      // Show the level as text ("error") instead of pino's number (50).
      formatters: {
        level: (label) => ({ level: label }),
      },
      // ISO 8601 time, e.g. "2026-12-14T10:02:11.348Z", instead of epoch milliseconds.
      timestamp: pino.stdTimeFunctions.isoTime,
      // Fields added to every line. Replacing the default also drops pid and
      // hostname: the container ID is not useful in a log line.
      base: { service: process.env.OTEL_SERVICE_NAME || 'downstream-service' },
      serializers: {
        // pino's error serializer copies every field of the error; a fetch timeout
        // (DOMException) would add 25 error-code constants. Keep the useful parts.
        // Its stack also lists the error's causes, e.g. "caused by: ... ECONNREFUSED".
        err: (err) => {
          const { type, message, stack } = pino.stdSerializers.err(err);
          return { type, message, stack };
        },
      },
    },
    destination,
  );
}

// The service's shared logger; createLogger is exported so tests can capture output.
module.exports = { logger: createLogger(), createLogger };
