import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import path from 'node:path'

const fileQueues = new Map<string, Promise<unknown>>()

/**
 * Serializes async read-modify-write operations targeting the same file path
 * within the current process so concurrent updates never lose each other's writes.
 */
export async function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = path.resolve(filePath)
  const prev = fileQueues.get(key) ?? Promise.resolve()
  const run = prev.catch(() => {}).then(fn)
  const tracked = run.finally(() => {
    if (fileQueues.get(key) === tracked) {
      fileQueues.delete(key)
    }
  })
  fileQueues.set(key, tracked)
  return await tracked
}

/**
 * Atomically writes a UTF-8 file by writing to a unique sibling temporary file
 * and renaming into place so concurrent readers never observe truncated JSON.
 */
export async function writeFileAtomic(
  filePath: string,
  content: string,
  mode = 0o600,
): Promise<void> {
  const resolved = path.resolve(filePath)
  const dir = path.dirname(resolved)
  await fs.mkdir(dir, { recursive: true, mode: 0o700 })

  const tmpName = `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  const tmpPath = path.join(dir, tmpName)

  try {
    await fs.writeFile(tmpPath, content, { encoding: 'utf8', mode })
    let lastErr: unknown
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        await fs.rename(tmpPath, resolved)
        return
      } catch (err) {
        lastErr = err
        const code = (err as NodeJS.ErrnoException)?.code
        if (process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES') && attempt < 3) {
          await new Promise((r) => setTimeout(r, 15 * (attempt + 1)))
          continue
        }
        throw err
      }
    }
    throw lastErr
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {})
    throw err
  }
}
