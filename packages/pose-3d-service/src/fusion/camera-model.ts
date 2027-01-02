import type { ServiceCamera } from '../contracts.ts';
import {
  requireOrthonormal,
  type CameraModel,
} from '@kubohiroya/turbowarp-realtime-motion-capture/fusion';

const SUPPORTED_DISTORTION_LENGTHS = new Set([0, 4, 5, 8]);

/**
 * The projection model of one configured camera.
 *
 * The placement solve already gives reference-to-camera, so nothing is inverted here. Distortion
 * coefficients travel in OpenCV order and are zero padded, so a profile with none projects as a
 * pinhole camera rather than being refused.
 */
export function createCameraModel(camera: ServiceCamera): CameraModel {
  const { intrinsics } = camera.model;
  const { fx, fy, cx, cy, skew } = intrinsics;
  if (
    !(fx > 0) ||
    !(fy > 0) ||
    !isFiniteNumber(cx) ||
    !isFiniteNumber(cy) ||
    !isFiniteNumber(skew)
  ) {
    throw new Error(
      `Camera ${camera.cameraId} needs finite intrinsics with positive focal lengths.`,
    );
  }
  const coefficients = camera.model.distortion.coefficients;
  if (!SUPPORTED_DISTORTION_LENGTHS.has(coefficients.length)) {
    throw new Error(
      `Camera ${camera.cameraId} must carry 0, 4, 5 or 8 OpenCV distortion coefficients.`,
    );
  }
  const distortion = Array.from(
    { length: 8 },
    (_, index) => coefficients[index] ?? 0,
  );
  if (!distortion.every(isFiniteNumber)) {
    throw new Error(
      `Camera ${camera.cameraId} distortion coefficients must be finite.`,
    );
  }
  const matrix = camera.cameraFromReference;
  if (matrix.length !== 16 || !matrix.every(isFiniteNumber)) {
    throw new Error(
      `Camera ${camera.cameraId} needs a 16 number cameraFromReference.`,
    );
  }
  for (const [index, expected] of [
    [12, 0],
    [13, 0],
    [14, 0],
    [15, 1],
  ] as const) {
    if (Math.abs(element(matrix, index) - expected) > 1e-6) {
      throw new Error(
        `Camera ${camera.cameraId} cameraFromReference must be an affine transform.`,
      );
    }
  }
  const rotation = [0, 1, 2, 4, 5, 6, 8, 9, 10].map((index) =>
    element(matrix, index),
  );
  const translation = [3, 7, 11].map((index) => element(matrix, index));
  requireOrthonormal(rotation);

  return {
    cameraId: camera.cameraId,
    calibrationId: camera.model.intrinsicProfileId,
    imageWidth: camera.model.imageWidth,
    imageHeight: camera.model.imageHeight,
    fx,
    fy,
    cx,
    cy,
    skew,
    distortion,
    rotation,
    translation,
  };
}

function element(values: readonly number[], index: number): number {
  return values[index] ?? 0;
}

function isFiniteNumber(value: number): boolean {
  return typeof value === 'number' && Number.isFinite(value);
}
