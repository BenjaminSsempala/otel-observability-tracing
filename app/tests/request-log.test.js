const request = require('supertest');

describe('request logging', () => {
  let app;
  let logger;

  beforeEach(() => {
    jest.resetModules();
    // Load the logger first so the app gets this same instance, then watch its calls.
    ({ logger } = require('../src/logger'));
    for (const level of ['info', 'warn', 'error']) {
      jest.spyOn(logger, level).mockImplementation(() => {});
    }
    jest.spyOn(global, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ even: false, prime: true }),
    });
    app = require('../src/app');
    app.get('/test-error', (req, res) => res.status(500).end());
  });

  afterEach(() => jest.restoreAllMocks());

  // The fields of the "request completed" line logged at the given level.
  function requestLines(level) {
    return logger[level].mock.calls
      .filter(([, msg]) => msg === 'request completed')
      .map(([fields]) => fields);
  }

  it('logs one line per request with method, route, path, status and duration', async () => {
    await request(app).get('/add/2/3?token=secret');

    const lines = requestLines('info');
    expect(lines).toHaveLength(1);
    expect(lines[0]).toEqual({
      method: 'GET',
      route: '/add/:a/:b',
      path: '/add/2/3',
      status_code: 200,
      duration_ms: expect.any(Number),
    });
  });

  it('never logs headers or the query string', async () => {
    await request(app).get('/add/2/3?token=secret').set('Authorization', 'Bearer secret');

    expect(JSON.stringify(logger.info.mock.calls)).not.toContain('secret');
  });

  it('logs client errors as warn and server errors as error', async () => {
    await request(app).get('/add/abc/1');
    await request(app).get('/test-error');

    expect(requestLines('warn')).toEqual([expect.objectContaining({ status_code: 400 })]);
    expect(requestLines('error')).toEqual([expect.objectContaining({ status_code: 500 })]);
  });

  it('labels requests that match no route as unmatched', async () => {
    await request(app).get('/no-such-page');

    expect(requestLines('warn')).toEqual([expect.objectContaining({ route: 'unmatched', status_code: 404 })]);
  });

  it('does not log health checks or metrics scrapes', async () => {
    await request(app).get('/health');
    await request(app).get('/metrics');

    expect(requestLines('info')).toHaveLength(0);
  });
});
