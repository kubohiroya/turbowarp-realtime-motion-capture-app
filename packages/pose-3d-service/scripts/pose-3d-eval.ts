/**
 * The evaluation tool for the 3D service (#34, stage 2).
 *
 * Three commands, and they compose: `synthesize` writes a session, `replay` runs one through an
 * implementation and writes what came back, `evaluate` does both and prints the figures. Sessions and
 * answers are files so a venue recording and a synthetic scene are handled the same way, and so a
 * figure in an issue can be reproduced from the file it came from.
 *
 *   node --experimental-strip-types packages/pose-3d-service/scripts/pose-3d-eval.ts evaluate \
 *     --cameras 4 --persons 3 --seconds 10 --implementation stub-normal
 */

import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { gzipSync } from 'node:zlib';
import { evaluate, formatMetrics } from '../src/metrics.ts';
import {
  replaySession,
  SessionReplay,
  type ReplayOptions,
  type ReplayResult,
} from '../src/replay.ts';
import { serializeSession, type Session } from '../src/session.ts';
import { readSessionFile } from './session-file.ts';
import { generateScene, DEFAULT_SCENE } from '../src/synthetic.ts';
import { IMPLEMENTATIONS, type ImplementationId } from '../src/contracts.ts';

const usage = `Usage:
  pose-3d-eval synthesize [--out <file>.jsonl[.gz]] [--seed n] [--cameras n] [--persons n] [--seconds n]
                          [--frame-rate n] [--noise-px n] [--occlusion-rate n] [--identity-switch-rate n]
  pose-3d-eval replay --session <file> [--implementation ${IMPLEMENTATIONS.join('|')}] [--out <file>]
  pose-3d-eval evaluate [--session <file>] [--implementation ...] [--json] [same scene options]
                       [--lead-ms n] [--predict]

Sessions are read as JSONL (v2) or as the single JSON document v1 wrote, compressed when the name
ends in .gz. Without --session, evaluate generates a scene with the options given.

--lead-ms is how long after its request an answer is shown; the display error is measured against
the truth at that moment. --predict asks the service to extrapolate each answer to it.`;

async function main(argv: readonly string[]): Promise<number> {
  const command = argv[0];
  const options = parseArguments(argv.slice(1));
  if (command === undefined || command === '--help' || command === 'help') {
    console.log(usage);
    return command === undefined ? 1 : 0;
  }
  if (!['synthesize', 'replay', 'evaluate'].includes(command)) {
    console.error(`Unknown command ${command}.\n\n${usage}`);
    return 1;
  }

  if (command === 'synthesize') {
    const { session } = generateScene(sceneOptions(options));
    await write(
      options['out'] ?? 'pose-3d-session.jsonl',
      serializeSession(session),
    );
    console.log(
      `${session.events.length} events, ${session.truth?.length ?? 0} truth frames: ${options['out'] ?? 'pose-3d-session.jsonl'}`,
    );
    return 0;
  }

  const implementation = readImplementation(options['implementation']);
  const replayOptions: ReplayOptions = {
    ...(implementation ? { implementation } : {}),
    displayLeadUs: Number(options['lead-ms'] ?? 0) * 1000,
    predict: options['predict'] !== undefined,
  };
  const { session, replay } = options['session']
    ? await replayFile(options['session'], replayOptions)
    : replayScene(sceneOptions(options), replayOptions);

  if (command === 'replay') {
    const target = options['out'] ?? 'pose-3d-answers.json';
    await write(
      target,
      JSON.stringify({
        producer: session.producer,
        implementation: implementation ?? session.configuration.implementation,
        answers: replay.answers,
      }),
    );
    console.log(
      `${replay.answers.length} answers, ${replay.errors.length} errors: ${target}`,
    );
    return 0;
  }

  const metrics = evaluate(session, replay);
  console.log(
    options['json'] === ''
      ? JSON.stringify(metrics, null, 2)
      : `${session.producer}\n${formatMetrics(metrics)}`,
  );
  return 0;
}

function sceneOptions(
  options: Record<string, string>,
): Parameters<typeof generateScene>[0] {
  const number = (name: string, key: keyof typeof DEFAULT_SCENE) =>
    options[name] === undefined ? undefined : { [key]: Number(options[name]) };
  return {
    ...number('seed', 'seed'),
    ...number('cameras', 'cameras'),
    ...number('persons', 'persons'),
    ...number('seconds', 'seconds'),
    ...number('frame-rate', 'frameRate'),
    ...number('noise-px', 'noisePx'),
    ...number('occlusion-rate', 'occlusionRate'),
    ...number('identity-switch-rate', 'identitySwitchRate'),
  };
}

function readImplementation(
  value: string | undefined,
): ImplementationId | undefined {
  if (value === undefined) return undefined;
  if (!IMPLEMENTATIONS.includes(value as ImplementationId)) {
    throw new Error(
      `Unknown implementation ${value}. One of: ${IMPLEMENTATIONS.join(', ')}`,
    );
  }
  return value as ImplementationId;
}

/**
 * Replays a session file as it is read, unpacking it when it is a finished recording from a venue.
 *
 * The events go into the service as they are read and are not kept: a take at the host's limit is
 * about 1.7 GB of lines, which neither one string nor the heap can hold.
 */
async function replayFile(
  path: string,
  options: ReplayOptions,
): Promise<{
  session: Pick<Session, 'producer' | 'configuration' | 'truth'>;
  replay: ReplayResult;
}> {
  let replay: SessionReplay | undefined;
  const read = await readSessionFile(path, {
    onHeader: (header) => {
      replay = new SessionReplay(header.configuration, options);
    },
    onEvent: (event) => replay?.event(event),
  });
  if (!read.ok) throw new Error(`${path}: ${read.reason}`);
  if (replay === undefined)
    throw new Error(`${path}: the session has no header.`);
  return { session: read.session, replay: replay.result() };
}

/** Generates a scene and replays it, which is small enough to hold whole. */
function replayScene(
  scene: Parameters<typeof generateScene>[0],
  options: ReplayOptions,
): { session: Session; replay: ReplayResult } {
  const { session } = generateScene(scene);
  return { session, replay: replaySession(session, options) };
}

/** Writes what was asked for: compressed when the name says so, as the venue host's files are. */
async function write(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const body = text.endsWith('\n') ? text : `${text}\n`;
  await writeFile(path, path.endsWith('.gz') ? gzipSync(body) : body);
}

/** `--name value` and `--flag`, which is all this tool needs. */
function parseArguments(argv: readonly string[]): Record<string, string> {
  const options: Record<string, string> = {};
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === undefined || !argument.startsWith('--')) continue;
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--')) {
      options[argument.slice(2)] = '';
      continue;
    }
    options[argument.slice(2)] = next;
    index += 1;
  }
  return options;
}

try {
  process.exitCode = await main(process.argv.slice(2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
