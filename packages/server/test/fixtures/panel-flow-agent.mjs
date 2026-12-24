// A deterministic local JSONL adapter using the same injected MCP connection as a real agent.
const [url, prompt] = process.argv.slice(2)
const emit = event => console.log(JSON.stringify(event))
let id = 0
async function call(name, input) {
  const callId = String(++id)
  emit({ type: 'tool_call', name, callId, input })
  const res = await fetch(process.env.BROWSERPILOT_MCP_URL, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer ' + process.env.BROWSERPILOT_DAEMON_TOKEN,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: input } }),
  })
  const text = await res.text()
  const { error, result } = JSON.parse(text.split('\n').find(line => line.startsWith('data:'))?.slice(5) ?? text)
  if (error || result.isError) throw new Error(error?.message ?? result.content[0].text)
  emit({ type: 'tool_result', callId })
  return result
}
const creating = prompt.includes('[BrowserPilot reusable flow]')
if (creating) await call('browser_navigate', { url })
const snapshot = await call('browser_snapshot', { interactiveOnly: true, showDiffSinceLastCall: false })
const text = snapshot.content[0].text
const button = text.match(/\[(e\d+)\] button/)?.[1]
const field = text.match(/\[(e\d+)\] textbox/)?.[1]
if (!button || !field) throw new Error('Missing fixture refs: ' + text)
if (prompt.includes('[BrowserPilot read-only inspection]')) {
  const denied = await call('browser_click', { target: button }).then(() => false, () => true)
  if (!denied) throw new Error('Inspection allowed an action')
  const direct = async (name, args) => {
    const res = await fetch(process.env.BROWSERPILOT_DAEMON_URL + '/api/tool', {
      method: 'POST', body: JSON.stringify({ name, args }),
      headers: { Authorization: 'Bearer ' + process.env.BROWSERPILOT_DAEMON_TOKEN, 'Content-Type': 'application/json' },
    })
    return res.ok && !(await res.json()).isError
  }
  if (!await direct('browser_snapshot', {}) || await direct('browser_click', { target: '#apply' }) ||
      await direct('browser_snapshot', { tabId: 999999 })) throw new Error('Incorrect inspection scope')
  emit({ type: 'done', text: '原目标不可见，建议检查计数按钮。\nBP_TARGET: #apply' })
  process.exit(0)
}
if (prompt.includes('wait for takeover')) {
  await new Promise(resolve => setTimeout(resolve, 30_000))
  process.exit(1)
}
if (!creating) {
  if (prompt.includes('save previous as shortcut')) {
    await call('browser_shortcuts', {
      action: 'save',
      name: 'follow-up-flow',
      description: '追问保存快捷流',
    })
    emit({ type: 'done', text: '已将刚才的操作保存为 /follow-up-flow。' })
  } else if (prompt.includes('direct save flow')) {
    await call('browser_click', { target: button })
    await call('browser_wait', { selector: '#apply', expectedText: '1', timeoutMs: 1500 })
    await call('browser_shortcuts', {
      action: 'save',
      name: 'direct-save',
      description: '直存快捷流',
    })
    emit({ type: 'done', text: '已完成操作并直接保存为 /direct-save。' })
  } else if (prompt.includes('sensitive field')) {
    await call('browser_fill', { target: field, value: 'fake-test-only' })
    emit({ type: 'done', text: 'Filled' })
  } else {
    await call('browser_click', { target: button })
    await call('browser_wait', { selector: '#total', expectedText: 'Done', timeoutMs: 1500 })
    emit({ type: 'done', text: 'Checked' })
  }
} else {
  await call('browser_batch', {
    operationId: snapshot.structuredContent.operationId,
    steps: [
      { action: 'fill', target: field, value: 'sample note' },
      { action: 'assert_value', target: field, value: 'sample note' },
      { action: 'click', target: button },
      { action: 'assert_text', target: '#apply', value: '1', timeoutMs: 2000 },
    ],
  })
  emit({ type: 'done', text: '已填写备注、点击计数器，核对结果为 1。' })
}
