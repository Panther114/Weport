import { describe, expect, it } from 'vitest'
import { decodeOpusRawVoice, isOpusRawVoice, readOpusRawPackets } from './opusRawVoice'

// TOC 0xb8 = CELT wideband, 20 ms, mono, one frame: the configuration WeChat writes.
const silentPacket = Buffer.from([0xb8, 0xff, 0xfe])
const header = Buffer.from('#!OPUS_RAW_V1\x02\x01\x00', 'latin1')
const framed = (packet: Buffer) => Buffer.concat([Buffer.from([packet.length & 255, packet.length >> 8]), packet])
const voice = (count: number) => Buffer.concat([header, ...Array.from({ length: count }, () => framed(silentPacket))])

describe('WeChat raw Opus voice (issue #65)', () => {
  it('recognizes the container and leaves SILK alone', () => {
    expect(isOpusRawVoice(voice(1))).toBe(true)
    expect(isOpusRawVoice(Buffer.from('\x02#!SILK_V3 some audio data', 'latin1'))).toBe(false)
    expect(isOpusRawVoice(header)).toBe(false)
  })

  it('reads length-prefixed packets and drops a truncated tail', () => {
    const data = voice(3)
    expect(readOpusRawPackets(data)).toHaveLength(3)
    expect(readOpusRawPackets(data)[0]).toEqual(silentPacket)
    expect(readOpusRawPackets(data.subarray(0, -1))).toHaveLength(2)
  })

  it('decodes to 16-bit mono PCM at the requested rate', async () => {
    const pcm = await decodeOpusRawVoice(voice(50), 24000)
    // 50 packets of 20 ms = 1 s.
    expect(pcm?.length).toBe(24000 * 2)
  })

  it('returns null when no packet can be read', async () => {
    expect(await decodeOpusRawVoice(Buffer.concat([header, Buffer.from([9, 9, 1])]), 24000)).toBeNull()
  })
})
