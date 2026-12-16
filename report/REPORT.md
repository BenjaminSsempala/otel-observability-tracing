# Project 7 report: Symptom → trace → root cause

December 2026 · local Docker Compose

## Objective and setup

The goal was to extend the Project 6 Express app so that a symptom seen on a dashboard can be followed to the exact failing request and its cause. The app (`project7-app`) serves `GET /add/:a/:b`, which calls a second service, `downstream-service` (`GET /describe/:n`), with a 2-second timeout. A downstream failure becomes a 502 and a downstream rejection a 400.

| Signal | How it is produced | Where it is stored |
|---|---|---|
| Traces | OpenTelemetry Node SDK with auto-instrumentation, exported over OTLP/HTTP | Jaeger 2.23.0 (in memory) |
| Metrics | RED metrics on `/metrics` (`@prometheus-io/client` 0.16.1, OpenMetrics), with a `trace_id` exemplar on each sample | Prometheus 3.17.0 with exemplar storage |
| Logs | pino 10.4.0 JSON lines on stdout; the OpenTelemetry pino instrumentation adds `trace_id` and `span_id` | Loki 3.7.11, shipped by Grafana Alloy 1.23.0 |
| Views and alerts | Grafana 13.4.0 dashboard; Prometheus alert rules | Provisioned from files in the repository |

![Architecture: services send traces to Jaeger, Prometheus scrapes metrics, Alloy ships logs to Loki, Grafana queries all three](../docs/architecture.png)

Grafana links the three stores: an exemplar dot on a metric opens its trace, a `trace_id` in a log line opens the trace, and a trace opens its log lines in Loki. All UIs listen on `127.0.0.1` only. Alloy reads container logs through a read-only Docker socket proxy instead of the Docker socket, and the Grafana admin password comes from a gitignored secret file.

## Alerts

Two Prometheus rules watch the RED metrics, each over a 5-minute window and sustained for 10 minutes:

- **HighErrorRate:** `sum(rate(http_errors_total[5m])) / sum(rate(http_requests_total[5m])) > 0.05`
- **HighLatencyP95:** `histogram_quantile(0.95, sum by (le) (rate(http_request_duration_seconds_bucket[5m]))) > 0.3`

The histogram has a bucket boundary at 0.3 s so the latency threshold is measured exactly rather than estimated.

## Fault test

`scripts/load-test.sh` sent about 5 requests per second to `/add`. After one minute of healthy traffic, `downstream-service` was stopped to simulate a dependency outage, and the load continued until both alerts fired.

| Time (16 Dec) | Event |
|---|---|
| 17:12:27 | Load starts, all requests 200 |
| 17:13:27 | `downstream-service` stopped |
| 17:13:57 | Both alerts Pending (first evaluation after the fault) |
| 17:23:58 | Both alerts Firing, 10 minutes after Pending |
| 17:24:27 | `downstream-service` started; the next `/add` request returned 200 in 8 ms |
| about 17:29:30 | Both alerts back to inactive, once the failures left the 5-minute window |

During the outage the load held at about 4.9 requests per second, the error rate reached 100% and the p95 panel showed 4.85 s (`evidence/alerts/`). The real duration of each failed request was 2.0 s; the p95 is overstated because 2.0 s falls in the 2–5 s histogram bucket and `histogram_quantile` interpolates inside it. The exemplar dots on the panel sit at the true 2.0 s.

## Symptom → trace → root cause

**1. Symptom (Grafana, Prometheus).** The dashboard's error panel rose above the 5% line and the p95 panel above the 300 ms line, close to the 2-second timeout. Both alerts moved to Pending and, after 10 minutes, to Firing. The metrics say *that* requests are failing and slow, but not *why*.

**2. Trace (exemplar → Jaeger).** Hovering an exemplar dot on the p95 panel gives a `trace_id` for one of the slow requests. Its trace (`evidence/correlation/01-grafana-trace-view.png`) shows `Error: 502` on `GET /add/:a/:b`, a 2-second request. Inside it, the fetch `GET` span and its `tcp.connect` child are marked as errors, and the trace contains no `downstream-service` spans at all: the request never reached the downstream.

**3. Root cause (span error, logs).** The failing fetch and `tcp.connect` spans record `Connect Timeout Error (attempted address: downstream-service:4000, timeout: 10000ms)`. (In an earlier test the same outage showed as `ECONNREFUSED` or `getaddrinfo EAI_AGAIN`, depending on whether Docker's DNS still had the stopped container.) The Loki lines for the same `trace_id` (`evidence/correlation/02-trace-to-logs.png`) give the app's view: `downstream call failed` with the timeout error, then `request completed` with `status_code: 502` and `duration_ms: 2002.2`. Root cause: **downstream-service was unavailable, and each request waited for the full 2-second timeout before failing.**

**4. Fix and confirmation.** Restarting `downstream-service` returned requests to 200 within milliseconds. Both alerts returned to inactive about five minutes later, when the failed requests left the 5-minute window.

## Findings from the build

- **The timeout caps the damage but sets the latency.** Without the 2-second abort, requests would hang until the TCP connect gave up. The traces also show the fetch and `tcp.connect` spans running on after their 2 s parent, up to 10.47 s (the connect's own 10 s limit), because aborting `fetch` does not cancel the underlying connection attempt. Under a long outage these leftover connects pile up.
- **Health checks hid the real error rate.** Before `/health` was excluded, 105 of 113 counted requests were Docker health checks, which would have reported a 25% error rate as 1.8%.
- **A fresh Prometheus under-counts.** `rate()` cannot see a series' first value, so right after a restart one test showed a 50% error rate for 1 failure in 12 requests. A longer window and the 10-minute `for` keep such noise from alerting.
- **Labels must stay low-cardinality.** Only `service` and `level` are Loki labels; `trace_id` stays in the log line, because a label per request would create a stream per request.

## Tool versions and limitations

All images are pinned to the current releases at the time of writing. Two version issues affected the build:

- **Jaeger 2.21+ removed its v1 HTTP API** (`/api/services`, trace search). Grafana's Jaeger data source still uses it, so Grafana runs with the experimental `jaegerEnableGrpcEndpoint` toggle to use `/api/v3`. Opening a trace by ID works; searching traces from inside Grafana does not, so search uses the Jaeger UI.
- **Exemplar links** open Grafana's Jaeger query without the TraceID query type, so the trace shows "No data" until TraceID is selected. Each exemplar also has a direct "Open in Jaeger UI" link.

Other limitations: Jaeger keeps traces in memory, so a restart loses them; Loki and Prometheus use local volumes; and the stack runs on one host, so it cannot alert on that host failing. In production, Loki would use object storage and replication, Jaeger a persistent backend, and the UIs would sit behind authentication. `npm audit` reports 5 moderate issues in transitive dependencies of the OpenTelemetry GCP resource detector (`gaxios`, `glob`, `minimatch`, `rimraf`), which have no non-breaking fix yet.
