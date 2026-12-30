import { describe, expect, it } from 'vitest'
import { isTaskLabel, safeTaskLabel } from '../src/index.js'

describe('labels for automatic tab groups', () => {
  it('recognizes the topic and purpose using only known phrases', () => {
    expect(safeTaskLabel('请帮我配置运营视图')).toBe('运营视图配置')
    expect(safeTaskLabel('帮忙核验飞书监控')).toBe('飞书监控核验')
    expect(safeTaskLabel('核对松屿商店的待处理订单')).toBe('订单核对')
    expect(safeTaskLabel('Check pending orders for Springfield')).toBe('Check orders')
    expect(safeTaskLabel('Check pending orders', 'zh')).toBe('订单核对')
    expect(safeTaskLabel('Orders – Demo Co.')).toBe('Orders')
    expect(isTaskLabel('订单核对')).toBe(true)
    expect(isTaskLabel('Check orders')).toBe(true)
    expect(isTaskLabel('Orders – Demo Co.')).toBe(false)
  })

  it('does not name groups from credentials, free text, field values, paths or links', () => {
    for (const input of [undefined, 123, {}, '', 'Review private-task-title', 'Alice Smith',
      'https://example.test/orders', 'example.test/orders', 'alice@orders.test',
      'Open /Users/me/orders', 'C:\\Users\\me\\orders', 'Check orders token abc',
      'Check orders for account Arthur', '填写订单备注', '输入订单号', 'Fill order details',
      '核对订单号 123456', '订单\n输入验证码', '“订单”', '订单\u200b']) {
      expect(safeTaskLabel(input), String(input)).toBeUndefined()
      expect(isTaskLabel(input), String(input)).toBe(false)
    }
    expect(isTaskLabel('Verify network requests')).toBe(true)
    expect(isTaskLabel('订单核对 ')).toBe(false)
  })
})
