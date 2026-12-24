/**
 * Reads a session file from disk one line at a time, for the tools that run under Node.
 *
 * A venue take at the host's limit is 512 MB on disk and about 1.7 GB of lines: more than V8 can hold
 * as one string, and far more than it can hold as parsed frames. So the file is unpacked as it is
 * read, each line is read by the same rules `parseSession` applies, and handed to the caller, who
 * keeps what it needs. Only the header and the ground truth (which only synthetic sessions have) are
 * kept here.
 *
 * Version 1 — a single JSON document — cannot be read a line at a time, so it is read whole, as
 * before. Those sessions date from the 64 MB limit and are not large.
 *
 * Node only: the extension bundle is built from `src`, which is why this lives beside the scripts.
 */

import { createReadStream } from 'node:fs';
import { constants, createGunzip } from 'node:zlib';

import {
  isSessionHeaderLine,
  parseSession,
  parseSessionHeader,
  parseSessionLine,
  type SessionEvent,
  type SessionHeader,
  type TruthFrame,
} from '../src/session.ts';

/** The session without its events, which went to the caller as they were read. */
export interface StreamedSession extends SessionHeader {
  readonly events: number;
  readonly truth?: readonly TruthFrame[];
}

/** What a caller is handed while a session is read: the header first, then each event in order. */
export interface SessionFileHandlers {
  readonly onHeader?: (header: SessionHeader) => void;
  readonly onEvent: (event: SessionEvent) => void;
}

/**
 * Reads the session at `path`, compressed when the name ends in `.gz`, handing its header and then
 * each event to `handlers` as they are read.
 *
 * A take still running, or one a crash cut short, has no trailer and may end mid-line: it is read as
 * far as it got, as `parseSession` reads it.
 */
export async function readSessionFile(
  path: string,
  handlers: SessionFileHandlers,
): Promise<
  { ok: true; session: StreamedSession } | { ok: false; reason: string }
> {
  const file = createReadStream(path);
  const unzip = path.endsWith('.gz')
    ? createGunzip({ finishFlush: constants.Z_SYNC_FLUSH })
    : undefined;
  // A source error is not forwarded by pipe() to the async iterator.
  if (unzip) file.on('error', (error) => unzip.destroy(error));
  const text = (unzip ? file.pipe(unzip) : file).setEncoding('utf8');
  const lines = linesOf(text as AsyncIterable<string>);
  try {
    const first = await lines.next();
    if (first.done) return { ok: false, reason: 'The session is empty.' };
    if (!isSessionHeaderLine(first.value)) {
      // Not a session written as lines: read it whole, which is the only way v1 can be read.
      const rest: string[] = [first.value];
      for await (const line of lines) rest.push(line);
      const parsed = parseSession(rest.join('\n'));
      if (!parsed.ok) return parsed;
      handlers.onHeader?.({
        producer: parsed.session.producer,
        configuration: parsed.session.configuration,
      });
      for (const event of parsed.session.events) handlers.onEvent(event);
      return {
        ok: true,
        session: {
          producer: parsed.session.producer,
          configuration: parsed.session.configuration,
          events: parsed.session.events.length,
          ...(parsed.session.truth ? { truth: parsed.session.truth } : {}),
        },
      };
    }
    const header = parseSessionHeader(first.value);
    if (!header.ok) return header;
    handlers.onHeader?.(header.header);
    let lineNumber = 1;
    let events = 0;
    const truth: TruthFrame[] = [];
    for await (const line of lines) {
      lineNumber += 1;
      const read = parseSessionLine(line, lineNumber);
      if (read.kind === 'end') break;
      if (read.kind === 'failed') return { ok: false, reason: read.reason };
      if (read.kind === 'event') {
        events += 1;
        handlers.onEvent(read.event);
      } else if (read.kind === 'truth') truth.push(read.truth);
    }
    return {
      ok: true,
      session: {
        ...header.header,
        events,
        ...(truth.length === 0 ? {} : { truth }),
      },
    };
  } finally {
    await lines.return(undefined);
    text.destroy();
    file.destroy();
  }
}

/** The lines of a text, as it arrives. A line split across two chunks is joined first. */
export async function* linesOf(
  chunks: AsyncIterable<string>,
): AsyncGenerator<string, void, undefined> {
  let carry = '';
  for await (const chunk of chunks) {
    const lines = `${carry}${chunk}`.split('\n');
    carry = lines.pop() ?? '';
    yield* lines;
  }
  if (carry !== '') yield carry;
}
