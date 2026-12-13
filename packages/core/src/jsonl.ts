import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import { pipeline } from 'node:stream/promises'
import { StringDecoder } from 'node:string_decoder'

export function isZstdFile(file: string): boolean {
  return /\.jsonl\.zst$/i.test(file)
}

function zstdError(error: Error): Error {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
    ? new Error('读取 .jsonl.zst 需要安装 zstd 并加入 PATH')
    : error
}

// 仅用于同步读取标题，避免把整个归档解压进内存。
export function readJsonlPrefix(file: string, limit = 512 * 1024): string {
  if (isZstdFile(file)) {
    const result = spawnSync('zstd', ['-qdc', '--', file], { maxBuffer: limit, env: { PATH: process.env.PATH } })
    if (result.error) {
      if ((result.error as NodeJS.ErrnoException).code !== 'ENOBUFS') throw zstdError(result.error)
    } else if (result.status !== 0) {
      throw new Error(`Zstandard 解压失败：${file} ${result.stderr.toString().trim()}`)
    }
    return result.stdout.subarray(0, limit).toString('utf8')
  }
  const fd = fs.openSync(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(limit)
    return buffer.toString('utf8', 0, fs.readSync(fd, buffer, 0, limit, 0))
  } finally {
    fs.closeSync(fd)
  }
}

async function* jsonlBytes(file: string, size?: number): AsyncGenerator<Buffer> {
  if (size === 0) {
    if (isZstdFile(file)) throw new Error(`Zstandard 压缩文件为空：${file}`)
    return
  }
  const input = fs.createReadStream(file, size === undefined ? {} : { end: size - 1 })
  if (!isZstdFile(file)) {
    yield* input
    return
  }

  // 限制的是源文件的字节范围。zstd 负责拼接多帧并检测截断，必须等退出状态才能确认完整。
  const child = spawn('zstd', ['-qdc'], { env: { PATH: process.env.PATH } })
  let diagnostic = ''
  child.stderr.setEncoding('utf8').on('data', text => { diagnostic += text })
  const exit = new Promise<number | null | Error>(resolve => {
    child.once('error', resolve)
    child.once('close', resolve)
  })
  const feed = pipeline(input, child.stdin).catch((error: Error) => error)
  try {
    yield* child.stdout
    const [code, inputError] = await Promise.all([exit, feed])
    if (code !== null && typeof code !== 'number') throw zstdError(code)
    if (inputError && (inputError as NodeJS.ErrnoException).code !== 'EPIPE') throw inputError
    if (code !== 0) throw new Error(`Zstandard 解压失败：${file} ${diagnostic.trim()}`)
    if (inputError) throw inputError
  } finally {
    input.destroy()
    if (child.exitCode === null) child.kill()
    await feed
  }
}

// JSONL 仅以 LF 或 CRLF 分行。readline 还会切开合法 JSON 字符串内的 U+2028 / U+2029。
export async function* readJsonlLines(file: string, size?: number, maxBytes?: number): AsyncGenerator<string> {
  const decoder = new StringDecoder('utf8')
  let pending = ''
  let bytes = 0
  for await (const chunk of jsonlBytes(file, size)) {
    bytes += chunk.length
    if (maxBytes !== undefined && bytes > maxBytes) {
      throw new Error(`session 超过 ${maxBytes / 1024 / 1024} MiB，暂不支持一次性输出：${file}`)
    }
    const text = decoder.write(chunk)
    let start = 0
    for (let end = text.indexOf('\n'); end !== -1; end = text.indexOf('\n', start)) {
      const line = pending + text.slice(start, end)
      yield line.endsWith('\r') ? line.slice(0, -1) : line
      pending = ''
      start = end + 1
    }
    pending += text.slice(start)
  }
  pending += decoder.end()
  if (pending) yield pending
}
