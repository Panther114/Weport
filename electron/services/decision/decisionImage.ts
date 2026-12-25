import { nativeImage } from 'electron'

/** 实测 jev 接受 384–1536 像素；更大只增加用量。 */
const LONG_EDGE = 768
const MIN_EDGE = 384

/** 等比缩放到长边 768；短边不足 384 时居中补白，避免长图被拉伸变形。 */
export function encodeImageForDecision(data: Buffer): string | null {
  const image = nativeImage.createFromBuffer(data)
  if (image.isEmpty()) return null
  const size = image.getSize()
  const scale = LONG_EDGE / Math.max(size.width, size.height)
  const width = Math.max(1, Math.round(size.width * scale))
  const height = Math.max(1, Math.round(size.height * scale))
  let output = image.resize({ width, height, quality: 'good' })
  const canvasWidth = Math.max(width, MIN_EDGE)
  const canvasHeight = Math.max(height, MIN_EDGE)
  if (canvasWidth !== width || canvasHeight !== height) {
    const source = output.toBitmap()
    const canvas = Buffer.alloc(canvasWidth * canvasHeight * 4, 255)
    const left = (canvasWidth - width) >> 1
    const top = (canvasHeight - height) >> 1
    for (let y = 0; y < height; y += 1) source.copy(canvas, ((y + top) * canvasWidth + left) * 4, y * width * 4, (y + 1) * width * 4)
    output = nativeImage.createFromBitmap(canvas, { width: canvasWidth, height: canvasHeight })
  }
  return `data:image/jpeg;base64,${output.toJPEG(82).toString('base64')}`
}
