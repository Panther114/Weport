/**
 * WeChat stores newer voice messages as a raw Opus stream instead of SILK:
 * "#!OPUS_RAW_V1", three header bytes (version, channel count, reserved), then
 * packets that each carry a 16-bit little-endian length.
 */
const MAGIC = Buffer.from('#!OPUS_RAW_V1', 'latin1')
const HEADER_LENGTH = MAGIC.length + 3

export function isOpusRawVoice(data: Buffer): boolean {
  return data.length > HEADER_LENGTH && data.subarray(0, MAGIC.length).equals(MAGIC)
}

/** Splits the stream into Opus packets. A truncated stream keeps its complete packets. */
export function readOpusRawPackets(data: Buffer): Buffer[] {
  const packets: Buffer[] = []
  if (!isOpusRawVoice(data)) return packets
  let offset = HEADER_LENGTH
  while (offset + 2 <= data.length) {
    const length = data.readUInt16LE(offset)
    offset += 2
    if (!length || offset + length > data.length) break
    packets.push(data.subarray(offset, offset + length))
    offset += length
  }
  return packets
}

/** Decodes to mono signed 16-bit PCM, the same shape the SILK decoder returns. */
export async function decodeOpusRawVoice(data: Buffer, sampleRate: number): Promise<Buffer | null> {
  const packets = readOpusRawPackets(data)
  if (!packets.length) return null
  const { OpusDecoder } = await import('opus-decoder')
  const decoder = new OpusDecoder({
    channels: 1, streamCount: 1, coupledStreamCount: 0, channelMappingTable: [0],
    sampleRate: sampleRate as 8000 | 12000 | 16000 | 24000 | 48000,
  })
  try {
    await decoder.ready
    const { channelData, samplesDecoded } = decoder.decodeFrames(packets)
    if (!samplesDecoded) return null
    const samples = channelData[0]
    const pcm = Buffer.alloc(samplesDecoded * 2)
    for (let i = 0; i < samplesDecoded; i += 1) {
      pcm.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), i * 2)
    }
    return pcm
  } finally {
    decoder.free()
  }
}
