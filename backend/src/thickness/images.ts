import sharp from 'sharp'

// Photos go to two readers. TypeSafe takes 280–1568 px per side and does not turn a photo upright for us; WhatsApp
// sends 1600 px. One upright JPEG at most 1568 px a side serves both.

export const MAX_SIDE = 1568
export const MIN_SIDE = 280

export type PreparedPhoto = { jpeg: Buffer; width: number; height: number }

/** Upright, at most MAX_SIDE a side, JPEG. Throws when the bytes are not an image. */
export async function preparePhoto(bytes: Buffer): Promise<PreparedPhoto> {
  const { data, info } = await sharp(bytes)
    .rotate()
    .resize({ width: MAX_SIDE, height: MAX_SIDE, fit: 'inside', withoutEnlargement: true })
    .jpeg({ quality: 85 })
    .toBuffer({ resolveWithObject: true })
  return { jpeg: data, width: info.width, height: info.height }
}

/** Big enough for TypeSafe (a thumbnail is not). */
export function fitsTypesafe(photo: PreparedPhoto): boolean {
  return Math.min(photo.width, photo.height) >= MIN_SIDE && photo.width * photo.height >= 78_400
}
