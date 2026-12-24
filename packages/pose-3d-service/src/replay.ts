/**
 * Replays a recorded session into a service and times it (#34, stage 2).
 *
 * The events go in as they were recorded, in order, and the answers come out with the time each one
 * took inside the service. Nothing waits for wall-clock time: a ten-second session replays in
 * milliseconds, which is what makes it usable in a test.
 *
 * The service is replaced, never the session, so two implementations are compared on identical input.
 */

import { Pose3dService } from './service.ts';
import {
  request,
  validateResponse,
  type ImplementationId,
  type PoseFrame3DV2,
  type ServiceErrorCode,
} from './contracts.ts';
import type { Session, SessionEvent } from './session.ts';

export interface ServiceHandler {
  handle(message: unknown): unknown;
}

export interface ReplayAnswer {
  /** The recording time of the request this answers. */
  readonly atUs: number;
  readonly frame: PoseFrame3DV2 | null;
  /** How long the service took, in milliseconds. */
  readonly handleMs: number;
}

export interface ReplayResult {
  readonly answers: readonly ReplayAnswer[];
  /** How long after its request each answer is taken to be shown, microseconds. */
  readonly displayLeadUs: number;
  readonly framesSent: number;
  readonly framesAccepted: number;
  readonly requests: number;
  readonly unanswered: number;
  readonly errors: ReadonlyArray<{
    readonly code: ServiceErrorCode;
    readonly message: string;
  }>;
  /** Milliseconds the service spent on each message, in the order they were handled. */
  readonly handleMs: readonly number[];
}

export interface ReplayOptions {
  /** Defaults to the session's own implementation, which a synthetic session leaves at the stub. */
  readonly implementation?: ImplementationId;
  readonly service?: ServiceHandler;
  /** Monotonic milliseconds. Injected so a test can measure without a real clock. */
  readonly nowMs?: () => number;
  /** How long after its request each answer is shown, microseconds; 0 when not given. */
  readonly displayLeadUs?: number;
  /** Asks the service to extrapolate each answer to its request plus `displayLeadUs`. */
  readonly predict?: boolean;
}

export function replaySession(
  session: Session,
  options: ReplayOptions = {},
): ReplayResult {
  const replay = new SessionReplay(session.configuration, options);
  for (const event of session.events) replay.event(event);
  return replay.result();
}

/**
 * A replay fed one event at a time, for a session too large to hold (a venue take at the host's
 * limit is about 1.7 GB of lines). `replaySession` is this over an event list, so both give the same
 * answers for the same events.
 */
export class SessionReplay {
  private readonly service: ServiceHandler;
  private readonly nowMs: () => number;
  private readonly options: ReplayOptions;
  private readonly answers: ReplayAnswer[] = [];
  private readonly errors: Array<{ code: ServiceErrorCode; message: string }> =
    [];
  private readonly handleMs: number[] = [];
  private id = 1;
  private framesSent = 0;
  private framesAccepted = 0;
  private requests = 0;
  private unanswered = 0;
  /** Why the service refused its configuration; nothing after that is sent. */
  private readonly refused:
    { code: ServiceErrorCode; message: string } | undefined;

  constructor(
    configuration: Session['configuration'],
    options: ReplayOptions = {},
  ) {
    this.options = options;
    this.service = options.service ?? new Pose3dService();
    this.nowMs = options.nowMs ?? defaultNowMs;
    const configured = this.send(
      request(
        this.id++,
        'configure',
        options.implementation
          ? { ...configuration, implementation: options.implementation }
          : configuration,
      ),
    );
    const checkedConfiguration = validateResponse(configured);
    this.refused = !checkedConfiguration.ok
      ? {
          code: checkedConfiguration.code,
          message: checkedConfiguration.message,
        }
      : checkedConfiguration.value.type !== 'configured'
        ? {
            code: 'invalid-response' as const,
            message: `Expected configured, received ${checkedConfiguration.value.type}.`,
          }
        : undefined;
  }

  event(event: SessionEvent): void {
    if (this.refused !== undefined) return;
    if (event.type === 'frame2d') {
      this.framesSent += 1;
      const answer = validateResponse(
        this.send(
          request(this.id++, 'frame2d', {
            cameraId: event.cameraId,
            frame: event.frame,
          }),
        ),
      );
      if (!answer.ok)
        this.errors.push({ code: answer.code, message: answer.message });
      else if (answer.value.type === 'accepted') this.framesAccepted += 1;
      else if (answer.value.type === 'error')
        this.errors.push(answer.value.payload);
      return;
    }
    this.requests += 1;
    const raw = this.send(
      request(this.id++, 'requestPose3d', {
        timestampUs: null,
        predictToUs:
          this.options.predict === true
            ? event.atUs + (this.options.displayLeadUs ?? 0)
            : null,
      }),
    );
    if (raw === null || raw === undefined) {
      this.unanswered += 1;
      return;
    }
    const answer = validateResponse(raw);
    if (!answer.ok) {
      this.errors.push({ code: answer.code, message: answer.message });
      return;
    }
    if (answer.value.type === 'error') {
      this.errors.push(answer.value.payload);
      return;
    }
    if (answer.value.type !== 'pose3d') {
      this.errors.push({
        code: 'invalid-response',
        message: `Expected pose3d, received ${answer.value.type}.`,
      });
      return;
    }
    this.answers.push({
      atUs: event.atUs,
      frame: answer.value.payload,
      handleMs: this.handleMs[this.handleMs.length - 1] ?? 0,
    });
  }

  result(): ReplayResult {
    const displayLeadUs = this.options.displayLeadUs ?? 0;
    if (this.refused !== undefined) {
      return {
        answers: [],
        displayLeadUs,
        framesSent: 0,
        framesAccepted: 0,
        requests: 0,
        unanswered: 0,
        errors: [this.refused],
        handleMs: this.handleMs,
      };
    }
    return {
      answers: this.answers,
      displayLeadUs,
      framesSent: this.framesSent,
      framesAccepted: this.framesAccepted,
      requests: this.requests,
      unanswered: this.unanswered,
      errors: this.errors,
      handleMs: this.handleMs,
    };
  }

  private send(message: unknown): unknown {
    const started = this.nowMs();
    const answer = this.service.handle(message);
    this.handleMs.push(this.nowMs() - started);
    return answer;
  }
}

function defaultNowMs(): number {
  return typeof performance === 'object' &&
    typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}
