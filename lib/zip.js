/**
 * Minimal ZIP reader for DOCX extraction (stored or deflate entries), zero deps.
 */

import zlib from 'node:zlib'

const EOCD_SIG = 0x06054b50
const CEN_SIG = 0x02014b50
const LOC_SIG = 0x04034b50

export function listZipEntries(buffer) {
  let eocd = -1
  for (let i = buffer.length - 22; i >= Math.max(0, buffer.length - 22 - 65535); i--) {
    if (buffer.readUInt32LE(i) === EOCD_SIG) {
      eocd = i
      break
    }
  }
  if (eocd < 0) throw new Error('不是有效的 ZIP/DOCX 文件（找不到 EOCD）')
  const count = buffer.readUInt16LE(eocd + 10)
  const cdOffset = buffer.readUInt32LE(eocd + 16)
  const entries = []
  let pos = cdOffset
  for (let i = 0; i < count; i++) {
    if (pos + 46 > buffer.length || buffer.readUInt32LE(pos) !== CEN_SIG) throw new Error('ZIP 中央目录损坏')
    const method = buffer.readUInt16LE(pos + 10)
    const compressedSize = buffer.readUInt32LE(pos + 20)
    const nameLen = buffer.readUInt16LE(pos + 28)
    const extraLen = buffer.readUInt16LE(pos + 30)
    const commentLen = buffer.readUInt16LE(pos + 32)
    const localOffset = buffer.readUInt32LE(pos + 42)
    const name = buffer.subarray(pos + 46, pos + 46 + nameLen).toString('utf8')
    entries.push({ name, method, compressedSize, localOffset })
    pos += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

export function readZipEntry(buffer, targetName) {
  const entry = listZipEntries(buffer).find((e) => e.name === targetName)
  if (!entry) return undefined
  const off = entry.localOffset
  if (buffer.readUInt32LE(off) !== LOC_SIG) throw new Error('ZIP 本地文件头损坏')
  const nameLen = buffer.readUInt16LE(off + 26)
  const extraLen = buffer.readUInt16LE(off + 28)
  const dataStart = off + 30 + nameLen + extraLen
  const raw = buffer.subarray(dataStart, dataStart + entry.compressedSize)
  if (entry.method === 0) return Buffer.from(raw)
  if (entry.method === 8) return zlib.inflateRawSync(raw)
  throw new Error(`不支持的 ZIP 压缩方式：${entry.method}`)
}
