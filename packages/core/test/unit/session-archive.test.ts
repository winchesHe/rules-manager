import { jest } from '@jest/globals'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { codexAdapter } from '../../src/adapters/codex'
import { runSessionsShow } from '../../src/commands/sessions'
import { readJsonlLines } from '../../src/jsonl'
import { runScan } from '../../src/scanner'
import { querySessionContext } from '../../src/session-context'
import { readSessionEventSources } from '../../src/session-events'
import { readSessionSources } from '../../src/session-source-reader'
import { runSessionQuery } from '../../src/session-query'
import { resolveWorkspace } from '../../src/workspace'

const id = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
const refs = [{ id, agent: 'codex' as const }]
const meta = JSON.stringify({ type: 'session_meta', payload: { cwd: '/repo/sample' } })
const text = '开始\u2028第二行\u2029结束'
const message = (content: string) => JSON.stringify({
  type: 'response_item', payload: { type: 'message', role: 'user', content },
})
const compress = (data: string) => execFileSync('zstd', ['-qc'], { input: data })

describe('Codex 归档读取', () => {
  let home: string
  let active: string
  let archive: string
  const scan = () => runScan({ homeDir: home, agents: ['codex'] })
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'mm-archive-'))
    fs.mkdirSync(resolveWorkspace(home).workspaceDir)
    active = path.join(home, '.codex/sessions/2026/10/01', `rollout-${id}.jsonl`)
    archive = path.join(home, '.codex/archived_sessions', path.basename(active) + '.zst')
    for (const f of [active, archive]) fs.mkdirSync(path.dirname(f), { recursive: true })
  })
  afterEach(() => {
    jest.restoreAllMocks()
    fs.rmSync(home, { recursive: true, force: true })
  })

  it('明文转为多帧归档后保留身份、标题、分类和消息，重复扫描不再更新', async () => {
    fs.writeFileSync(active, meta + '\n' + message('原始会话'))
    expect(await scan()).toMatchObject({ new: 1 })
    fs.unlinkSync(active)
    expect(await scan()).toMatchObject({ missing: 1 })
    fs.writeFileSync(archive, Buffer.concat([compress(meta + '\r\n'), compress(message('归档标题') + '\n' + message(text))]))
    expect(await scan()).toMatchObject({ updated: 1, errors: 0 })
    expect(await scan()).toMatchObject({ unchanged: 1 })
    const [session] = await codexAdapter.discover(path.join(home, '.codex'))
    expect(await codexAdapter.parse(session)).toMatchObject({ messageCount: 2, metadata: { cwd: '/repo/sample' } })
    expect(querySessionContext({ homeDir: home }).items).toMatchObject([
      { id, slug: 'sample', displayName: '归档标题', sourceAvailable: true },
    ])
    const query = await runSessionQuery({ version: 2, where: { mentions: { terms: [text] } } }, { homeDir: home })
    expect(query.coverage).toMatchObject({ matched: 1, unknown: 0 })
    const [source] = await readSessionSources(refs, { homeDir: home })
    expect(source.messages.map(m => m.content)).toEqual(['归档标题', text])
    const output = jest.spyOn(console, 'log').mockImplementation(() => {})
    await runSessionsShow(id, { homeDir: home })
    const records = JSON.parse(String(output.mock.calls[0][0])).records
    const streamed: unknown[] = []
    await runSessionsShow(id, { homeDir: home, stream: true }, {
      writeOutput: chunk => { streamed.push(JSON.parse(chunk).record) },
    })
    expect(streamed).toEqual(records)
    expect(streamed).toEqual([JSON.parse(meta), JSON.parse(message('归档标题')), JSON.parse(message(text))])
    expect(fs.existsSync(active)).toBe(false)
  })

  it('同 ID 保留活动来源，压缩和明文交替出现不重复计数', async () => {
    fs.writeFileSync(archive, compress(message('旧会话')))
    fs.writeFileSync(active + '.zst', compress(message('活动压缩')))
    expect(await scan()).toMatchObject({ total: 1 })
    expect((await readSessionSources(refs, { homeDir: home }))[0].messages[0].content).toBe('活动压缩')
    fs.writeFileSync(active, message('继续聊天'))
    expect(await scan()).toMatchObject({ total: 1, updated: 1 })
    expect((await readSessionSources(refs, { homeDir: home }))[0].messages[0].content).toBe('继续聊天')
  })

  it('跨缓冲区的 Unicode 分隔符不拆行，保留末行和物理行号', async () => {
    const prefix = 'x'.repeat(65535 - message('').indexOf('""') - 1)
    const content = prefix + '\u2028🐾\u2029'
    fs.writeFileSync(active, message(content) + '\r\n' + message(text))
    await scan()
    const [source] = await readSessionEventSources(refs, { homeDir: home })
    expect(source.events.filter(e => e.role === 'user').map(e => e.content)).toEqual([content, text])
    fs.appendFileSync(active, '\n{')
    const [broken] = await readSessionEventSources(refs, { homeDir: home })
    expect(broken.errorCode).toBe('SOURCE_FORMAT_INVALID')
    expect(broken.errorMessage).toMatch(/:3$/)
  })

  it('归档截断时不能把已解出的前半段当成完整结果', async () => {
    fs.writeFileSync(archive, Buffer.concat([compress(meta + '\n'), compress(message(text)).subarray(0, -1)]))
    await scan()
    const result = await runSessionQuery({ version: 2 }, { homeDir: home })
    expect(result.coverage).toMatchObject({ candidates: 1, unknownSource: 1, matched: 0 })
    expect(result.outcomes[0]).toMatchObject({ errorCode: 'SOURCE_READ_FAILED', eventCount: 0 })
    await expect(runSessionsShow(id, { homeDir: home })).rejects.toThrow(/解压失败/)
  })

  it('按解压后的字节数限制一次性读取，流式回读没有这个限制', async () => {
    fs.writeFileSync(archive, compress(message('a'.repeat(10000))))
    expect(fs.statSync(archive).size).toBeLessThan(1024)
    await expect(readJsonlLines(archive, undefined, 1024).next()).rejects.toThrow(/超过/)
    const records: string[] = []
    for await (const line of readJsonlLines(archive)) records.push(line)
    expect(records).toEqual([message('a'.repeat(10000))])
  })

  it('缺少解压程序时给出可操作的诊断，不将归档当作未命中', async () => {
    fs.writeFileSync(archive, compress(message(text)))
    await scan()
    jest.replaceProperty(process, 'env', { ...process.env, PATH: home })
    const [source] = await readSessionEventSources(refs, { homeDir: home })
    expect(source.errorCode).toBe('SOURCE_READ_FAILED')
    expect(source.errorMessage).toMatch(/安装 zstd/)
  })
})
