import { randomUUID } from 'node:crypto'
import http from 'node:http'
import type { ExtensionLanguage } from '@browserpilot/protocol'
import type { SavedShortcut } from './shortcuts-memory.js'

// The demo needs no account, cookies, remote assets or access to the daemon's origin.
export async function startDemoSite(language: ExtensionLanguage, mode: 'interactive' | 'smoke' = 'interactive') {
  const zh = language === 'zh'
  const path = '/orders/' + randomUUID()
  const nonce = randomUUID()
  const title = zh ? 'BrowserPilot · 订单核对示例' : 'BrowserPilot Demo'
  const pendingLabel = (zh ? '待处理' : 'Pending orders') + (mode === 'smoke' ? ' · ' + randomUUID().slice(0, 12) : '')
  const html = orderDemoHtml(zh, title, nonce, pendingLabel)
  const server = http.createServer((req, res) => {
    if (req.method !== 'GET' || req.url !== path || req.headers.host !== address) {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
    })
    res.end(html)
  })
  let address = ''
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const bound = server.address()
  if (!bound || typeof bound === 'string') {
    server.close()
    throw new Error('Could not start the local demo page.')
  }
  address = '127.0.0.1:' + bound.port
  server.unref()
  return {
    language, title, pendingLabel, url: 'http://' + address + path,
    close() {
      server.close()
      server.closeAllConnections()
    },
  }
}

export function demoShortcut(language: ExtensionLanguage) {
  const zh = language === 'zh'
  return {
    name: 'demo-orders', description: zh ? '核对待处理订单' : 'Verify pending orders',
    createdAt: 0, updatedAt: 0,
    steps: [
      { action: 'click', target: '#pending' },
      { action: 'assert_text', target: '#list-count', value: zh ? '列表共 3 笔' : 'Showing 3 orders', timeoutMs: 2000 },
      { action: 'assert_text', target: '#pending-count', value: zh ? '待处理 3 笔' : 'Pending 3 orders', timeoutMs: 1500 },
    ],
  } satisfies SavedShortcut
}

function orderDemoHtml(zh: boolean, title: string, nonce: string, pendingLabel: string): string {
  const products = zh
    ? ['亚麻桌布', '磨砂陶杯', '白橡木托盘', '帆布手提袋', '黄铜台灯']
    : ['Linen tablecloth', 'Stoneware mug', 'Oak serving tray', 'Canvas tote', 'Brass lamp']
  const rows = products.map((product, i) => {
    const pending = i % 2 === 0
    return `<tr data-pending="${pending}"><td>SO-${1208 - i}</td><td>${product}</td>
      <td><span class="${pending ? 'pending' : 'shipped'}">${pending ? (zh ? '待处理' : 'Pending') : (zh ? '已发货' : 'Shipped')}</span></td>
      <td>¥ ${[168, 92, 128, 86, 320][i]}.00</td></tr>`
  }).join('')
  return `<!doctype html>
<html lang="${zh ? 'zh-CN' : 'en'}"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:#f4f7f5;color:#173b35;font:14px/1.5 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
header{background:#123c34;color:white}
header div,main{width:min(92%,960px);margin:auto}
header div,.heading,.toolbar,.practice,nav{display:flex;align-items:center;gap:12px}
header div{min-height:62px}header strong{font-size:17px}header span{margin-left:auto;font-size:13px;color:#dbe9e4}
header svg{width:25px;color:#c8ebac}
main{padding:clamp(18px,4vw,46px) 0 84px}
.heading,.toolbar,.practice{justify-content:space-between;flex-wrap:wrap}
h1{font-size:clamp(25px,3.4vw,34px);line-height:1.2;margin:0 0 8px;letter-spacing:-.02em}
p{margin:0;color:#506762}
#pending-count{font-size:18px;font-weight:600;background:white;border:1px solid #c1d9d0;padding:10px 16px;border-radius:10px}
#pending-count::before,.pending::before,.shipped::before{content:"";display:inline-block;vertical-align:middle;width:7px;height:7px;margin-right:8px;border-radius:50%;background:#cc781a}
#pending-count.incorrect{color:#993819;border-color:#cd754e;background:#fff4e8}
section{margin:24px 0 16px;background:white;border:1px solid #d5e1dc;border-radius:14px;overflow:hidden;box-shadow:0 3px 12px #173d3006}
.toolbar{padding:14px 18px}.toolbar b{font-size:13px}nav{gap:4px}
button{font:inherit;font-weight:500;border:1px solid transparent;background:transparent;color:inherit;padding:8px 14px;border-radius:7px;cursor:pointer}
button:hover{background:#edf5f1}button:focus-visible{outline:3px solid #20a299;outline-offset:2px}
button[aria-pressed=true]{background:#146958;color:white}
table{border-collapse:collapse;width:100%}th,td{text-align:left;padding:15px 24px;border-top:1px solid #e5ece8}
th{font-size:12px;color:#506762;background:#f7faf8;padding-block:10px;font-weight:550}td:nth-child(2){font-weight:550}
th:last-child,td:last-child{text-align:right}td:first-child{color:#536c66}
.pending,.shipped{display:inline-block;color:#8b5006;font-size:13px}.shipped{color:#4a665c}.shipped::before{background:#558d78}
.practice{padding:6px 2px}.practice div{flex:1;min-width:min(100%,240px)}.practice button{background:white;border-color:#bdd4ca;color:#115d4e}
.practice button:hover{background:#e5f3ed}.practice p{font-size:13px;margin-top:3px}
footer{font-size:12px;color:#60736d;margin-top:19px}
@media(max-width:650px){td,th{padding:13px 10px}main{width:94%}.toolbar{padding:10px}button{padding:7px 10px}header span{font-size:11px}}
@media(max-width:475px){td:last-child,th:last-child{display:none}td,th{font-size:12px;padding:12px 7px}.toolbar{gap:6px}header div{gap:6px}header strong{font-size:15px}}
</style></head>
<body>
<header><div><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M2 6 12 1 22 6V18L12 23 2 18Z M2 6 12 11 22 6 M12 11V23 M7 3.5 17 8.5"/></svg><strong>${zh ? '松屿商店' : 'Pine Isle'}</strong><span>${zh ? 'BrowserPilot 本地示例' : 'BrowserPilot local demo'}</span></div></header>
<main>
<div class="heading"><div><h1>${zh ? '订单管理' : 'Orders'}</h1><p>${zh ? '筛选待处理订单，核对列表和右上角的数量。' : 'Filter pending orders and verify the count in both places.'}</p></div>
<div id="pending-count" aria-live="polite"></div></div>
<section><div class="toolbar">
<nav aria-label="${zh ? '订单状态' : 'Order status'}"><button id="all" aria-pressed="true">${zh ? '全部订单' : 'All orders'}</button>
<button id="pending" aria-pressed="false">${pendingLabel}</button></nav><b id="list-count" aria-live="polite"></b>
</div>
<table><thead><tr>${(zh ? ['订单编号', '商品', '状态', '金额'] : ['Order', 'Product', 'Status', 'Amount']).map((name) => '<th>' + name + '</th>').join('')}</tr></thead><tbody>${rows}</tbody></table>
</section>
<div class="practice"><div><strong>${zh ? '练习排查错误' : 'Try a failed check'}</strong><p id="instruction" aria-live="polite"></p></div><button id="simulate"></button></div>
<footer>${zh ? '本页使用虚构订单。所有操作只影响当前示例页。' : 'The orders are fictional. Changes affect this demo tab only.'}</footer>
</main>
<script nonce="${nonce}">
const get = id => document.getElementById(id)
const rows = Array.from(document.querySelectorAll('tbody tr'))
const pending = rows.filter(row => row.dataset.pending === 'true')
function filter(showPending) {
  rows.forEach(row => {row.hidden = showPending && !pending.includes(row)})
  get('pending').setAttribute('aria-pressed', String(showPending))
  get('all').setAttribute('aria-pressed', String(!showPending))
  const count = rows.filter(row => !row.hidden).length
  get('list-count').textContent = ${zh ? "'列表共 ' + count + ' 笔'" : "'Showing ' + count + ' orders'"}
}
let mismatch = false
function renderCounter() {
  const count = pending.length + (mismatch ? 1 : 0)
  get('pending-count').textContent = ${zh ? "'待处理 ' + count + ' 笔'" : "'Pending ' + count + ' orders'"}
  get('pending-count').classList.toggle('incorrect', mismatch)
  get('simulate').textContent = mismatch ? '${zh ? '修正角标' : 'Fix badge'}' : '${zh ? '模拟角标出错' : 'Simulate mismatch'}'
  get('instruction').textContent = mismatch
    ? '${zh ? '在侧栏重新运行，查看哪一步失败。修正角标后可以仅复查本步。' : 'Run again in the panel. Fix the badge, then recheck the failed step.'}'
    : '${zh ? '让角标多显示 1 笔，再从侧栏重新运行。' : 'Add one to the badge, then run the flow again in the panel.'}'
}
get('all').onclick = () => filter(false)
get('pending').onclick = () => filter(true)
get('simulate').onclick = () => { mismatch = !mismatch; renderCounter() }
filter(false)
renderCounter()
</script></body></html>`
}
