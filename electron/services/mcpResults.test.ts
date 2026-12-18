import { expect, it } from 'vitest'
import { createHash } from 'crypto'
import { mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'
import { PrivacyLockService, setPrivacyLocksForTest } from './privacyLockService'
import { attachText, describeMessage, messagePage, SessionPages } from './mcpResults'

it('retains numeric codes and native timestamps alongside readable fields', () => {
  for (const [localType,name] of [[1,'text'],[3,'image'],[49,'link'],[25769803825,'file'],[10000,'system']] as const) {
    expect(describeMessage({localType,createTime:123})).toMatchObject({localType,typeName:name,timestamp:'1970-01-01T00:02:03.000Z'})
  }
  expect(describeMessage({localType:3,rawContent:'<caption><![CDATA[海边]]></caption>'}).caption).toBe('海边')
  expect(messagePage({success:true,hasMore:true,nextOffset:3},3).success).toBe(false)
  expect(messagePage({success:true,hasMore:true,nextOffset:7,messages:[]},3).nextOffset).toBe(7)
})

it('rechecks session locks when consuming a previously issued cursor', () => {
  const pages = new SessionPages()
  const cursor = pages.start('a', [{ username: 'first' }, { username: 'secret' }, { username: 'visible' }], 1).nextCursor!
  const locks = new PrivacyLockService(null)
  locks.useSnapshot('a', { sessions: {}, messages: {} })
  setPrivacyLocksForTest(locks)
  try {
    locks.lockSessions([{ id: 'secret' }])
    expect(pages.next('a', cursor)).toMatchObject({ sessions: [{ username: 'visible' }], nextCursor: null })
  } finally {
    setPrivacyLocksForTest(null)
  }
})

it('binds continuation to account and expires consumed tokens', () => {
  const pages = new SessionPages()
  const next = () => pages.start('a',[{id:1},{id:2}],1).nextCursor!
  expect(pages.next('b',next()).success).toBe(false)
  const cursor = next()
  expect(pages.next('a',cursor)).toMatchObject({sessions:[{id:2}],nextCursor:null})
  expect(pages.next('a',cursor).success).toBe(false)
})

it('exposes only verified local UTF-8 text within budget', async () => {
  const dir = await mkdtemp(join(tmpdir(),'weport-attachment-'))
  try {
    const file = join(dir,'test.md')
    await writeFile(file,'你好')
    const valid = {fileName:'test.md', fileMd5:createHash('md5').update('你好').digest('hex')}
    const rows = [valid,{...valid,fileMd5:'0'.repeat(32)},{...valid,fileSize:1e6},{fileName:'test.md'}]
    await attachText(rows,async()=>file)
    expect(rows[0]).toHaveProperty('attachmentText','你好')
    for (const row of rows.slice(1)) expect(row).not.toHaveProperty('attachmentText')
  } finally { await rm(dir,{recursive:true,force:true}) }
})
