import type { ExtensionLanguage } from './types.js'
import { canPreviewAssertionText } from './workflow.js'

// Group titles can be visible outside the extension. Only emit words from
// this vocabulary, never a substring of the prompt or the page's title.
type Phrase = readonly [pattern: RegExp, zh: string, en: string]
const topics: Phrase[] = [
  [/运营视图|\b(?:ops|operations) views?\b/i, '运营视图', 'ops view'],
  [/(?:飞书|Lark)\s*监控|\blark monitoring\b/i, '飞书监控', 'Lark monitoring'],
  [/订单|\borders?\b/i, '订单', 'orders'],
  [/商品|\bproducts?\b/i, '商品', 'products'],
  [/库存|\binventory\b/i, '库存', 'inventory'],
  [/报表|\breports?\b/i, '报表', 'reports'],
  [/看板|仪表盘|\bdashboards?\b/i, '看板', 'dashboard'],
  [/表格|\b(?:spreadsheets?|tables?)\b/i, '表格', 'tables'],
  [/文档|\bdocuments?\b/i, '文档', 'documents'],
  [/日历|日程|\bcalendar\b/i, '日历', 'calendar'],
  [/标签页|\btabs?\b/i, '标签页', 'tabs'],
  [/书签|\bbookmarks?\b/i, '书签', 'bookmarks'],
  [/网络请求|\bnetwork requests?\b/i, '网络请求', 'network requests'],
  [/控制台|\bconsole\b/i, '控制台', 'console'],
  [/页面|网页|\b(?:web)?pages?\b/i, '页面', 'page'],
]
const intents: Phrase[] = [
  [/复查|复验|\brecheck\b/i, '复验', 'Recheck'],
  [/核验|验收|验证|\bverify\b/i, '核验', 'Verify'],
  [/配置|\bconfigure\b/i, '配置', 'Configure'],
  [/核对|检查|\bcheck\b/i, '核对', 'Check'],
  [/排查|调试|\bdebug\b/i, '调试', 'Debug'],
  [/汇总|总结|\bsummari[sz]e\b/i, '汇总', 'Summarize'],
  [/整理|\borgani[sz]e\b/i, '整理', 'Organize'],
  [/对比|比较|\bcompare\b/i, '对比', 'Compare'],
  [/筛选|\bfilter\b/i, '筛选', 'Filter'],
]

export function safeTaskLabel(text: unknown, language?: ExtensionLanguage): string | undefined {
  if (!canPreviewAssertionText(text)) return
  if (/[/\\:#?"'“”‘’&]|\w\.\w|账号|账户|输入|填写|备注|\b(?:accounts?|username|email|fill|type|enter|note)\b/i.test(text.normalize('NFKC'))) return
  const topic = topics.find(([pattern]) => pattern.test(text))
  if (!topic) return
  const intent = intents.find(([pattern]) => pattern.test(text))
  if (language === 'zh' || (!language && /\p{Script=Han}/u.test(text))) return topic[1] + (intent?.[1] ?? '')
  return intent ? intent[2] + ' ' + topic[2] : topic[2][0].toUpperCase() + topic[2].slice(1)
}

/** Require the exact canonical form at transport boundaries. */
export function isTaskLabel(value: unknown): value is string {
  return typeof value === 'string' && safeTaskLabel(value) === value
}
