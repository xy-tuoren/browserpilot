import { createHash } from 'node:crypto'
import {
  isChatCommandName, reusableShortcut, shortcutStepIssue, type ReplayFlowStep,
} from '@browserpilot/protocol'
import { HttpRequestError } from './http-utils.js'
import { shortcutRevision } from './shortcut-run.js'
import { getShortcut, saveShortcut, ShortcutExistsError } from './shortcuts-memory.js'
import type { ToolRuntimeContext } from './tools.js'

/** Verify a replacement on the reviewed tab. Never run the workflow or submit a field to test it. */
async function repairStep(steps: ReplayFlowStep[], raw: unknown, context: ToolRuntimeContext) {
  if (!raw || typeof raw !== 'object') throw new HttpRequestError(400, 'Missing replacement')
  const { clientId, tabId, pageDigest, index, selector } = raw as Record<string, unknown>
  if (typeof clientId !== 'string' || !context.listClients().some(c => c.clientId === clientId) ||
      typeof tabId !== 'number' || !Number.isSafeInteger(tabId) || typeof pageDigest !== 'string' ||
      typeof index !== 'number' || !Number.isSafeInteger(index) || typeof selector !== 'string' || !selector.trim()) {
    throw new HttpRequestError(400, 'Choose a browser, tab and step.')
  }
  const step = steps[index]
  if (!step || !['click', 'dblclick', 'assert_visible', 'assert_text', 'assert_text_exact'].includes(step.action) ||
      shortcutStepIssue({ action: step.action, target: selector }) || /(?:^|>>)\s*(?:pinned|globalThis\.)/i.test(selector)) {
    throw new HttpRequestError(400, 'Use a stable locator for a click or visible/text check.')
  }
  const manager = context.getManager(clientId)
  const tab = await manager.getOrAttachTab(tabId, { noGroup: true })
  const version = tab.page.navigationToken
  const verify = async () => {
    const { url } = await tab.page.getUrlAndTitle()
    const origin = new URL(url).origin
    if (tab.page.navigationToken !== version || !/^https?:/.test(origin) ||
        (step.expectedOrigin && step.expectedOrigin !== origin) ||
        createHash('sha256').update(url).digest('hex') !== pageDigest) {
      throw new HttpRequestError(412, 'The selected page has changed.')
    }
    return origin
  }
  const origin = await verify()
  const loc = tab.locator(selector.trim())
  if (await loc.count() !== 1 || !await loc.isVisible()) {
    throw new HttpRequestError(422, 'Choose one visible element.')
  }
  await verify()
  step.target = selector.trim()
  delete step.selector
  step.expectedOrigin = origin
  if (step.action === 'click' || step.action === 'dblclick') step.strict = true
}

export async function copyShortcut(body: Record<string, unknown>, context: ToolRuntimeContext) {
  const { name, revision, newName, description, fromCurrentPage, askForValues, dateFields, repair } = body
  if (typeof name !== 'string' || !/^[a-z0-9_-]+$/.test(name) || !isChatCommandName(newName) ||
      typeof description !== 'string' || !description.trim() || description.length > 64 ||
      typeof revision !== 'string' || (askForValues !== undefined && typeof askForValues !== 'boolean') ||
      (fromCurrentPage !== undefined && typeof fromCurrentPage !== 'boolean') ||
      (dateFields !== undefined && !Array.isArray(dateFields))) {
    throw new HttpRequestError(400, 'Invalid shortcut copy request.')
  }
  const readOrigin = async () => {
    const original = await getShortcut(name)
    if (!original?.steps?.length || original.code || original.name !== name || shortcutRevision(original) !== revision) {
      throw new HttpRequestError(412, 'The source workflow changed. Refresh it before saving.')
    }
    return original.steps
  }
  const original = await readOrigin()
  try {
    const steps = original.map(step => ({ ...step }))
    if (repair !== undefined) await repairStep(steps, repair, context)
    const template = reusableShortcut(steps, { fromCurrentPage, askForValues, dateFields })
    await readOrigin()
    return await saveShortcut({ name: newName, description, steps: template, createOnly: true })
  } catch (error) {
    if (error instanceof HttpRequestError) throw error
    if (error instanceof ShortcutExistsError) throw new HttpRequestError(409, 'Command already exists.')
    throw new HttpRequestError(400, 'Unable to validate this workflow. Check the site, fields and locator.')
  }
}
