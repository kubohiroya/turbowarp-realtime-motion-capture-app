// Use the pinned extension's own encoder, including the binary per-piece header.
// Fix the session, tag and clock only for repeatable optical measurements.
import { formatMessage } from '@kubohiroya/turbowarp-webrtc-qrcode-pairing/src/qr/message.ts';
import { splitMessage } from '@kubohiroya/turbowarp-webrtc-qrcode-pairing/src/qr/courier.ts';

export function measuredCodes(
  payload: string,
  kind: 'offer' | 'answer',
  level: 'L' | 'M' | 'Q' | 'H',
  maxVersion: number,
) {
  const sessionId = '00000000-0000-4000-8000-000000000000';
  const offer = kind === 'offer';
  const offerId = sessionId + '.AQID';
  const messageId = offer ? offerId : sessionId + '.BAUG';
  const text = formatMessage({
    header: {
      sessionId,
      senderPeerId: offer ? 'fusion' : 'camera-1',
      targetPeerId: offer ? 'camera-1' : 'fusion',
      kind,
      messageId,
      replyTo: offer ? '' : offerId,
      createdAt: 1789000000000,
      messageLength: payload.length,
    },
    payload,
  });
  return { text, ...splitMessage(text, messageId, level, maxVersion) };
}
