const { Writable } = require('node:stream');
const { createLogger } = require('../src/logger');

// Collects what the logger writes so the test can read it back.
function captureLines() {
  const lines = [];
  const stream = new Writable({
    write(chunk, encoding, done) {
      lines.push(...chunk.toString().trim().split('\n'));
      done();
    },
  });
  return { stream, lines };
}

describe('logger', () => {
  it('writes one JSON object per line with level, time, service and message', () => {
    const { stream, lines } = captureLines();
    createLogger(stream).info('hello');

    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]);
    expect(entry).toMatchObject({ level: 'info', service: 'downstream-service', msg: 'hello' });
    expect(new Date(entry.time).toISOString()).toBe(entry.time);
  });

  it('does not log the hostname or process id', () => {
    const { stream, lines } = captureLines();
    createLogger(stream).info('hello');

    const entry = JSON.parse(lines[0]);
    expect(entry).not.toHaveProperty('hostname');
    expect(entry).not.toHaveProperty('pid');
  });

  it('logs errors as structured fields', () => {
    const { stream, lines } = captureLines();
    createLogger(stream).error({ err: new Error('boom') }, 'downstream call failed');

    const entry = JSON.parse(lines[0]);
    expect(entry.level).toBe('error');
    expect(entry.msg).toBe('downstream call failed');
    expect(entry.err).toMatchObject({ type: 'Error', message: 'boom' });
  });

  it('logs only type, message and stack of an error, keeping its cause', () => {
    const { stream, lines } = captureLines();
    const err = new Error('fetch failed', { cause: new Error('connect ECONNREFUSED') });
    err.INDEX_SIZE_ERR = 1; // the kind of extra field a DOMException carries
    createLogger(stream).error({ err }, 'downstream call failed');

    const entry = JSON.parse(lines[0]);
    expect(Object.keys(entry.err).sort()).toEqual(['message', 'stack', 'type']);
    expect(entry.err.stack).toContain('ECONNREFUSED');
  });
});
