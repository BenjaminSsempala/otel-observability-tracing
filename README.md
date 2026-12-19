# OpenTelemetry Observability and Distributed Tracing

An observability stack for a two-service Node.js/Express app: OpenTelemetry traces go to Jaeger, RED metrics are scraped by Prometheus, and JSON logs carrying `trace_id` and `span_id` are shipped to Loki. A Grafana dashboard links the three, so a latency or error spike can be followed to the exact trace and its log lines.

**Stack:** OpenTelemetry · Jaeger · Prometheus · Loki · Grafana Alloy · Grafana · Docker Compose · Node.js

![Architecture: the app and downstream-service send traces to Jaeger, Prometheus scrapes the app's metrics, Alloy collects both services' JSON logs into Loki, and Grafana queries all three stores](docs/architecture.png)

## Highlights

- Followed a real outage from symptom to root cause: stopping `downstream-service` pushed the error rate to 100%, both alerts fired, and the trace and its Loki log lines showed every request waiting the full 2-second timeout before returning 502 ([report](report/REPORT.md), `evidence/correlation/`).
- Metrics, traces and logs are linked in Grafana: exemplar dots on the p95 panel open the trace, a span opens the logs for its `trace_id`, and a log line opens its trace.
- Two alert rules (error rate above 5%, p95 above 300 ms) were each sustained for 10 minutes before firing during the fault test, and returned to inactive after recovery (`evidence/alerts/`).
- Found and fixed a metrics distortion: Docker health checks made up 105 of 113 counted requests and would have reported a 25% error rate as 1.8%, so `/health` and `/metrics` are excluded.
- Hardened the stack: UIs bound to `127.0.0.1`, read-only containers with `no-new-privileges`, and Alloy reads logs through a GET-only Docker socket proxy instead of the Docker socket.

## How it works

Everything runs as one Docker Compose project on the host. The services produce traces, metrics and logs. Logs go to stdout, the Docker daemon keeps them, and Alloy reads them through the socket proxy on an internal network, then pushes them to Loki. Jaeger, Prometheus and Loki store the signals; Grafana queries all three. Only Grafana, Jaeger, Prometheus, Loki and the app are published, and only on 127.0.0.1. The diagram source is [docs/architecture.puml](docs/architecture.puml).

| Service | Version | Role | Host address |
|---|---|---|---|
| `app` | Node.js 22, Express 4 | `/add/:a/:b`, `/health`, `/metrics` | `127.0.0.1:3000` |
| `downstream-service` | Node.js 22, Express 4 | `/describe/:n`, called by the app | none |
| Jaeger | 2.23.0 | Receives spans over OTLP/HTTP, stores traces in memory | UI `127.0.0.1:16686` |
| Prometheus | 3.17.0 | Scrapes the app every 15 s, keeps exemplars, evaluates alerts | `127.0.0.1:9090` |
| Loki | 3.7.11 | Stores logs, labelled by `service` and `level` | `127.0.0.1:3100` |
| Alloy | 1.23.0 | Reads the two services' container logs and pushes them to Loki | none |
| docker-socket-proxy | Tecnativa 3.4 (pinned digest) | Read-only Docker API for Alloy, on an internal network | none |
| Grafana | 13.4.0 | Dashboard and links between metrics, logs and traces | `127.0.0.1:3001` |

## Run it

Requirements: Docker with Compose v2.

Quick start: `./scripts/setup.sh` creates the password file if needed, starts the stack, waits for the health checks and prints the links. Or step by step:

```bash
mkdir -p secrets && openssl rand -base64 24 | tr -d '\n' > secrets/grafana_admin_password && chmod 644 secrets/grafana_admin_password
docker compose up -d --build
```

The password file is gitignored; Grafana reads it through `GF_SECURITY_ADMIN_PASSWORD__FILE`. Log in to Grafana at <http://localhost:3001> as `admin` and open **Dashboards → Project 7 - RED overview**.

Unit tests:

```bash
cd app && npm ci && npm test
cd downstream-service && npm ci && npm test
```

## Signals

- **Traces:** [app/src/tracing.js](app/src/tracing.js) starts the OpenTelemetry Node SDK with auto-instrumentation (HTTP, Express, fetch, pino). The exporter is set by `OTEL_*` variables in [compose.yaml](compose.yaml). Jaeger's pipeline is in [jaeger/config.yaml](jaeger/config.yaml).
- **Metrics:** `http_requests_total`, `http_errors_total` (5xx) and `http_request_duration_seconds` (buckets at 0.05, 0.1, 0.3, 0.5, 1, 2 and 5 s), labelled by method, route and status. Each sample carries the request's `trace_id` as an OpenMetrics exemplar. `/health` and `/metrics` are not counted. Scrape config: [prometheus/prometheus.yml](prometheus/prometheus.yml).
- **Logs:** [app/src/logger.js](app/src/logger.js) writes one JSON line per event, plus one `request completed` line per request with method, route, path, status and duration. Headers and query strings are never logged. Pipeline: [alloy/config.alloy](alloy/config.alloy) → [loki/config.yaml](loki/config.yaml).
- **Dashboard:** [grafana/dashboards/red-overview.json](grafana/dashboards/red-overview.json), provisioned with the data sources in [grafana/provisioning/](grafana/provisioning/).

## Alerts

[prometheus/rules/alerts.yml](prometheus/rules/alerts.yml), both sustained for 10 minutes:

- **HighErrorRate:** more than 5% of requests return a 5xx over 5 minutes.
- **HighLatencyP95:** p95 request time above 300 ms over 5 minutes.

## Load and fault test

[scripts/load-test.sh](scripts/load-test.sh) sends about 5 requests per second for a given number of minutes. The fault test runs it, stops `downstream-service` to simulate a dependency outage, waits for both alerts to fire, then starts the service again:

```bash
./scripts/load-test.sh 14 &
sleep 60 && docker compose stop downstream-service
# watch http://localhost:9090/alerts go Pending, then Firing after 10 minutes
docker compose start downstream-service
```

The outage gives real 502s, so no test-only error route is needed; the temporary `/__test/error` route was removed after testing.

## Following a symptom to its root cause

1. On the dashboard, the error or p95 panel crosses its red threshold line.
2. Hover an exemplar dot on the p95 panel and choose **Open in Jaeger UI** (or **Query with Jaeger**, then select **TraceID**).
3. In the trace, the red spans show where it failed. On a span, **Logs for this trace** opens the matching Loki lines.
4. In the Logs panel, a line's **View trace** link opens its trace the other way round.

## Security

- Every UI and API is bound to `127.0.0.1`; `downstream-service`, the OTLP port and Alloy are not published at all.
- Containers run as non-root where the image allows, with read-only filesystems and `no-new-privileges`.
- Alloy never gets the Docker socket: the socket proxy allows only GET requests for containers and networks, on an internal network shared only with Alloy.
- Grafana: admin password from a secret file, sign-up and anonymous access off, usage reporting off.

## Design decisions and trade-offs

- **2-second timeout on the downstream call:** it caps how long a request can hang, but it also sets the latency during an outage. The traces show the fetch and `tcp.connect` spans running on after their parent, up to 10.47 s, because aborting `fetch` does not cancel the connection attempt; under a long outage these pile up.
- **Only `service` and `level` as Loki labels:** `trace_id` stays in the log line, because a label per request would create a stream per request.
- **10-minute `for` on alerts:** a freshly started Prometheus under-counts (`rate()` misses a series' first value; one test showed 50% errors for 1 failure in 12 requests), so the longer window avoids alerting on that noise.
- **Histogram bucket at 0.3 s:** the p95 threshold is measured exactly. Failed requests took 2.0 s, but the p95 panel showed 4.85 s because `histogram_quantile` interpolates inside the 2-5 s bucket; the exemplars sit at the true 2.0 s.
- **Jaeger 2.23.0 with Grafana's experimental gRPC toggle:** Jaeger removed its v1 HTTP API, so Grafana uses `/api/v3` through `jaegerEnableGrpcEndpoint`. Opening a trace by ID works; searching traces from Grafana does not, so search uses the Jaeger UI.
- **Single-host, local storage:** Jaeger keeps traces in memory, so a restart loses them, and the stack cannot alert on its own host failing. A production setup would need a persistent trace backend, object storage and replication for Loki, and authentication in front of the UIs.

## Repository layout

| Path | Contents |
|---|---|
| `app/`, `downstream-service/` | The two services, their tests and Dockerfiles |
| `jaeger/`, `prometheus/`, `loki/`, `alloy/`, `grafana/` | Configuration for each tool |
| `scripts/` | `setup.sh` quick start and `load-test.sh` load generator |
| `docs/` | Architecture diagram (PlantUML source and PNG) |
| `evidence/` | Screenshots and tool version output |
| `report/` | [Report](report/REPORT.md) ([PDF](report/REPORT.pdf)): symptom, trace, root cause |

---
Built during the AmaliTech DevOps programme.
