import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function getSkillDirectory(): string {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const bundled = path.resolve(here, 'skills', 'browserpilot')
  if (fs.existsSync(path.join(bundled, 'SKILL.md'))) return bundled
  return path.resolve(here, '..', '..', '..', 'skills', 'browserpilot')
}

export function readSkillFile(file: 'SKILL.md' | 'REFERENCE.md'): string {
  return fs.readFileSync(path.join(getSkillDirectory(), file), 'utf8')
}

function loadSkillDoc(): string {
  try {
    return readSkillFile('SKILL.md').replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n+/, '').trim() + '\n'
  } catch {
    return '# BrowserPilot — Real Chrome Automation & DevTools Guide\n'
  }
}

export const BROWSERPILOT_SKILL_DOC = loadSkillDoc()
