import { execFile } from 'node:child_process'
import path from 'node:path'

/** Exercise the actual published entry point, including exit status and JSON formatting. */
export async function runCli(home: string, args: string[], timeout = 8000, onOutput?: (chunk: string) => void, stdin?: string) {
  const entry = path.resolve(import.meta.dirname, '../../dist/cli.js')
  return new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = execFile(process.execPath, [entry, ...args], {
      timeout, windowsHide: true, env: { ...process.env, BROWSERPILOT_HOME: home },
    }, (error, stdout, stderr) => {
      if (error && (error.killed || typeof error.code !== 'number')) return reject(error)
      resolve({ code: Number(error?.code ?? 0), stdout, stderr })
    })
    if (onOutput) child.stdout?.on('data', onOutput)
    child.stdin?.end(stdin)
  })
}
