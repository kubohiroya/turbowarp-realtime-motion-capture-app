import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { PairingAssembler } from '@kubohiroya/turbowarp-webrtc-qrcode-pairing/src/qr/courier.ts';
import manifest from '../package.json';
import { measuredCodes } from '../scripts/qr-transport.ts';

const pairing = '@kubohiroya/turbowarp-webrtc-qrcode-pairing';
const id = 'kubohiroyawebrtcqrcodepairing';

function endpoint(mode: 'camera' | 'fusion' | 'local') {
  const source = new URL(`../apps/${mode}-app/source/`, import.meta.url);
  const read = (name: string) =>
    JSON.parse(readFileSync(new URL(name, source), 'utf8'));
  const extensions: {
    id: string;
    source?: { package: string; version: string; integrity: string };
  }[] = read('embedded-extensions.json').extensions;
  const blocks: { opcode: string }[] = Object.values(
    read('project.source.json').targets[0].blocks,
  );
  return {
    pin: extensions.find((extension) => extension.id === id)?.source,
    operations: blocks
      .map(({ opcode }) => opcode)
      .filter((opcode) => opcode.startsWith(id + '_')),
  };
}

it('ships one pairing implementation on both ends, with complementary roles', () => {
  const camera = endpoint('camera');
  const fusion = endpoint('fusion');
  expect(camera.pin).toMatchObject({
    package: pairing,
    version: manifest.devDependencies[pairing],
  });
  expect(fusion.pin).toEqual(camera.pin);
  expect(camera.operations).toContain(id + '_startAnswerPairing');
  expect(fusion.operations).toContain(id + '_startOfferPairing');
  for (const app of [camera, fusion]) {
    expect(app.operations).toContain(id + '_scanPairingQrFromCamera');
    expect(app.operations).toContain(id + '_pairingQrPartDataUri');
  }
  expect(endpoint('local')).toEqual({ pin: undefined, operations: [] });
});

it('reassembles the measured twqr/3 offer and reply in reverse order', () => {
  function receive(kind: 'offer' | 'answer') {
    const payload = kind.repeat(250);
    const { text, symbols } = measuredCodes(payload, kind, 'M', 10);
    expect(text.startsWith('twqr/3\n')).toBe(true);
    expect(symbols.length).toBeGreaterThan(1);
    const receiver = new PairingAssembler();
    for (const symbol of [...symbols].reverse()) receiver.add(symbol);
    const message = receiver.assemble();
    expect(message.payload).toBe(payload);
    return message.header;
  }
  const offer = receive('offer');
  expect(offer).toMatchObject({
    senderPeerId: 'fusion',
    targetPeerId: 'camera-1',
    kind: 'offer',
  });
  expect(receive('answer')).toMatchObject({
    sessionId: offer.sessionId,
    senderPeerId: offer.targetPeerId,
    targetPeerId: offer.senderPeerId,
    kind: 'answer',
    replyTo: offer.messageId,
  });
});
