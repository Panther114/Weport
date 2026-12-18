import crypto from 'crypto'
import { describe, expect, it } from 'vitest'
import { buildLldbCommands, keyHexFromPassword, LLDB_CAPTURE_SCRIPT, parseCaptureOutput, parseCsrutilStatus } from './macLldbCapture'
import { deriveEncKeyFromPassphrase, deriveMacKey, verifyHexKeyForPage } from './wcdbPageKey'

/** A SQLCipher 4 page 1 whose HMAC matches `password` used as a PBKDF passphrase. */
function pageFor(password: Buffer): Buffer {
  const page = crypto.randomBytes(4096)
  const salt = page.subarray(0, 16)
  const macKey = deriveMacKey(deriveEncKeyFromPassphrase(password, salt), salt)
  const pageNo = Buffer.alloc(4)
  pageNo.writeUInt32LE(1)
  crypto.createHmac('sha512', macKey).update(page.subarray(16, 4032)).update(pageNo).digest().copy(page, 4032)
  return page
}

describe('csrutil status', () => {
  it('allows the debugger only when SIP or its debugging restriction is off', () => {
    expect(parseCsrutilStatus('System Integrity Protection status: enabled.')).toEqual({ sip: 'enabled', debuggingAllowed: false })
    expect(parseCsrutilStatus('System Integrity Protection status: disabled.')).toEqual({ sip: 'disabled', debuggingAllowed: true })
    const custom = [
      'System Integrity Protection status: unknown (Custom Configuration).',
      '',
      'Configuration:',
      '\tApple Internal: disabled',
      '\tKext Signing: enabled',
      '\tFilesystem Protections: enabled',
      '\tDebugging Restrictions: disabled',
      '\tDTrace Restrictions: enabled',
    ].join('\n')
    expect(parseCsrutilStatus(custom)).toEqual({ sip: 'custom', debuggingAllowed: true })
    expect(parseCsrutilStatus(custom.replace('Debugging Restrictions: disabled', 'Debugging Restrictions: enabled')).debuggingAllowed).toBe(false)
  })
})

describe('captured password', () => {
  it('turns a 32-byte PBKDF password into the key that opens the database', () => {
    const password = crypto.randomBytes(32)
    const key = keyHexFromPassword(password.toString('hex'))
    expect(key).toBe(password.toString('hex'))
    expect(verifyHexKeyForPage(pageFor(password), key!)).toMatchObject({ mode: 'passphrase', representation: 'decoded-hex-passphrase' })
  })

  it('accepts a 64-character hex text password and rejects other shapes', () => {
    const text = crypto.randomBytes(32).toString('hex')
    expect(keyHexFromPassword(Buffer.from(text, 'latin1').toString('hex'))).toBe(text)
    expect(keyHexFromPassword(crypto.randomBytes(20).toString('hex'))).toBeNull()
  })

  it('reads only the verified line from lldb output', () => {
    const hex = 'ab'.repeat(32)
    expect(parseCaptureOutput('WEPORT_CALL n=1 pw=32 salt=16 rounds=256000\nWEPORT_MISMATCH n=1\n')).toBeNull()
    expect(parseCaptureOutput(`WEPORT_CALL n=2 pw=32 salt=16 rounds=256000\nWEPORT_KEY=${hex} rounds=256000\n`)).toEqual({ passwordHex: hex, rounds: 256000 })
  })
})

describe('lldb script', () => {
  it('breaks on the CommonCrypto PBKDF, runs WeChat and detaches after the stop', () => {
    const commands = buildLldbCommands('/tmp/x/weport_capture.py', '/Applications/WeChat.app/Contents/MacOS/WeChat').split('\n')
    expect(commands).toContain('breakpoint set --name CCKeyDerivationPBKDF')
    expect(commands).toContain('breakpoint command add --python-function weport_capture.on_pbkdf 1')
    expect(commands.indexOf('process detach')).toBe(commands.indexOf('process launch --no-stdio') + 1)
  })

  it('never prints a password that has not passed the page HMAC check', () => {
    const keyLine = LLDB_CAPTURE_SCRIPT.indexOf("print('WEPORT_KEY=")
    expect(keyLine).toBeGreaterThan(LLDB_CAPTURE_SCRIPT.indexOf('if _page_matches('))
    expect(LLDB_CAPTURE_SCRIPT.match(/WEPORT_KEY=/g)).toHaveLength(1)
  })
})
