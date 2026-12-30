import { afterEach, beforeEach, expect, it, vi } from 'vitest'

const tabs = [11001, 22002, 33003, 44004]
const sendMessage = vi.fn(async (_id: number, _message: object) => {})
let stored: Record<string, unknown>
let targets: number[]
let open: Set<number>

beforeEach(() => {
  stored = {}
  targets = []
  open = new Set(tabs)
  vi.stubGlobal('chrome', {
    storage: { session: {
      get: async () => structuredClone(stored),
      set: async (patch: object) => { Object.assign(stored, structuredClone(patch)) },
    } },
    tabs: {
      query: async () => [...open].map(id => ({ id })),
      get: async (id: number) => ({ id, url: 'https://example.test' }),
      sendMessage,
    },
    debugger: {
      getTargets: async () => targets.map(tabId => ({ tabId, attached: true })),
      sendCommand: async () => ({}),
    },
  })
})

afterEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

async function worker() {
  vi.resetModules()
  const api = await import('../src/bg/tabs.js')
  const { bgState } = await import('../src/bg/state.js')
  await api.restoreAttachedTabsOnBoot()
  return {
    forgetPageMark: api.forgetPageMark,
    async control(...ids: number[]) {
      targets = ids
      const records = bgState.attachedTabs
      for (const id of records.keys()) if (!ids.includes(id)) records.delete(id)
      for (const tabId of ids) {
        if (!records.has(tabId)) records.set(tabId, { tabId, attachedAt: 1, lastCommandAt: 1, childSessions: new Map() })
      }
      await api.syncAttachedTabs()
      return ids.map(id => records.get(id)?.pageMark)
    },
  }
}

it('hides the last visible number without reassigning numbers while tabs are open', async () => {
  const { control } = await worker()
  const [first, second, third, fourth] = tabs
  expect(await control(first, second, third)).toEqual(['01', '02', '03'])
  expect(await control(third)).toEqual([undefined])
  expect(await control(third, fourth)).toEqual(['03', '04'])
  expect(await control(second, first, fourth, third)).toEqual(['02', '01', '04', '03'])
  expect(sendMessage).toHaveBeenCalledWith(third, { type: 'browserpilot:page-mark', mark: undefined })
  expect(sendMessage).toHaveBeenCalledWith(third, { type: 'browserpilot:page-mark', mark: '03' })
})

it('preserves both hidden and detached numbers through worker restarts', async () => {
  const { control } = await worker()
  const [first, second, third, fourth] = tabs
  await control(first, second, third)
  await control(third)
  const restarted = await worker()
  expect(await restarted.control(third, second)).toEqual(['03', '02'])
  await restarted.control()
  const resumed = await worker()
  expect(await resumed.control(fourth, first)).toEqual(['04', '01'])
})

it('only reuses a reservation after its tab closes, including a detached tab', async () => {
  const { control, forgetPageMark } = await worker()
  const [first, second, third, fourth] = tabs
  await control(first, second)
  await control(second)
  expect(await control(second, third)).toEqual(['02', '03'])
  await forgetPageMark(first)
  expect(await control(second, third, fourth)).toEqual(['02', '03', '01'])
})

it('drops closed tabs from the reservation list even if Chrome missed the close event', async () => {
  const { control } = await worker()
  const [first, second, third] = tabs
  await control(first, second)
  await control()
  open.delete(first)
  const resumed = await worker()
  expect(await resumed.control(second, third)).toEqual(['02', '01'])
})
