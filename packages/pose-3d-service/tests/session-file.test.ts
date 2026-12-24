import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { linesOf, readSessionFile } from '../scripts/session-file.ts';
import { replaySession, SessionReplay } from '../src/replay.ts';
import {
  parseSession,
  serializeSession,
  type SessionEvent,
} from '../src/session.ts';
import { generateScene } from '../src/synthetic.ts';

const scene = () =>
  generateScene({ seconds: 2, cameras: 3, persons: 2 }).session;

/** A clock that ticks once a call, so two replays of the same events time the same. */
const counter = () => {
  let now = 0;
  return () => (now += 1);
};

let directory = '';
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'session-file-'));
});
afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

async function read(name: string, body: string | Buffer) {
  const path = join(directory, name);
  await writeFile(path, body);
  const events: SessionEvent[] = [];
  let headerAt = -1;
  const result = await readSessionFile(path, {
    onHeader: () => {
      headerAt = events.length;
    },
    onEvent: (event) => events.push(event),
  });
  return { result, events, headerAt };
}

describe('session files', () => {
  it('reads a compressed session a line at a time, the header before any event', async () => {
    const session = scene();
    const { result, events, headerAt } = await read(
      'take.jsonl.gz',
      gzipSync(serializeSession(session)),
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(headerAt).toBe(0);
    expect(events).toEqual(session.events);
    expect(result.session.events).toBe(session.events.length);
    // As `parseSession` reads them, the line's own `type` included.
    const whole = parseSession(serializeSession(session));
    expect(whole.ok && result.session.truth).toEqual(
      whole.ok && whole.session.truth,
    );
    expect(result.session.producer).toBe(session.producer);
  });

  it('reads a take cut off mid-line, and one whose trailer was never written, as far as they got', async () => {
    const session = scene();
    const lines = serializeSession(session).split('\n');
    const cut = `${lines.slice(0, 4).join('\n')}\n{"type":"frame2d","atUs":`;
    const plain = await read('cut.jsonl', cut);
    expect(plain.events).toHaveLength(3);
    // A running take: flushed but not finished, so the gzip stream has no trailer.
    const packed = gzipSync(cut);
    const open = await read('running.jsonl.gz', packed.subarray(0, -8));
    expect(open.result.ok).toBe(true);
    expect(open.events).toHaveLength(3);
  });

  it('still reads the single document sessions were written as before', async () => {
    const session = scene();
    const { result, events, headerAt } = await read(
      'old.json',
      JSON.stringify({
        schema: 'twrmc/pose-3d-session',
        version: 1,
        producer: 'venue',
        configuration: session.configuration,
        events: session.events.slice(0, 5),
      }),
    );
    expect(result.ok).toBe(true);
    expect(headerAt).toBe(0);
    expect(events).toHaveLength(5);
  });

  it('refuses a header it cannot replay without reading on', async () => {
    const { result, events } = await read(
      'new.jsonl',
      `${JSON.stringify({ type: 'header', schema: 'twrmc/pose-3d-session', version: 9 })}\n{"type":"frame2d","atUs":1,"cameraId":"a"}\n`,
    );
    expect(result).toEqual({
      ok: false,
      reason: 'Session version 9 is not supported.',
    });
    expect(events).toHaveLength(0);
    expect((await read('empty.jsonl', '')).result.ok).toBe(false);
  });

  it('rejects a missing compressed file without emitting a header or events', async () => {
    const calls: string[] = [];
    await expect(
      readSessionFile(join(directory, 'missing.jsonl.gz'), {
        onHeader: () => calls.push('header'),
        onEvent: () => calls.push('event'),
      }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(calls).toEqual([]);
  });

  it('rejects invalid gzip input instead of reporting an empty session', async () => {
    await expect(read('broken.jsonl.gz', 'not gzip')).rejects.toMatchObject({
      code: 'Z_DATA_ERROR',
    });
  });

  it('joins a line split across chunks', async () => {
    async function* chunks() {
      yield 'ab';
      yield 'c\nde';
      yield '\n\nf';
    }
    const lines: string[] = [];
    for await (const line of linesOf(chunks())) lines.push(line);
    expect(lines).toEqual(['abc', 'de', '', 'f']);
  });
});

describe('replaying one event at a time', () => {
  it('answers as replaying the whole session does', () => {
    const session = scene();
    const whole = replaySession(session, { nowMs: counter() });
    const replay = new SessionReplay(session.configuration, {
      nowMs: counter(),
    });
    for (const event of session.events) replay.event(event);
    expect(replay.result()).toEqual(whole);
  });

  it('sends nothing after the service refuses its configuration', () => {
    const session = scene();
    const sent: unknown[] = [];
    const replay = new SessionReplay(session.configuration, {
      service: {
        handle(message) {
          sent.push(message);
          return { nope: true };
        },
      },
    });
    for (const event of session.events) replay.event(event);
    const result = replay.result();
    expect(sent).toHaveLength(1);
    expect(result.errors).toHaveLength(1);
    expect(result.framesSent).toBe(0);
  });
});
