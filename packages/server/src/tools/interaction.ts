import { setTimeout as delay } from 'node:timers/promises'
import { BATCH_ACTIONS, validateWorkflowSteps, waitAssertion } from '@browserpilot/protocol'
import {
  FieldRecovery,
  waitForFunction,
  waitForPageLoad,
  waitForText,
  waitForUrl,
  type DragOptions,
  type FormFieldInput,
  type KeyModifier,
  type MouseButton,
  type WaitSelectorState,
} from '@browserpilot/core'
import { actionResult, observePage } from './observation.js'
import { batchReceipt } from './receipts.js'
import { pageRequest } from './task-events.js'
import { runWorkflowOnTab, WorkflowStepError } from '../workflow.js'
import { appendPostActionDiff, enforceActionApproval as confirmAction } from './guardrails.js'
import {
  formatFeedbackSuffix,
  textResult,
  type ToolDefinition,
  type ToolDispatchContext,
  type ToolExecutionResult,
} from './types.js'

export const INTERACTION_TOOL_DEFINITIONS: ToolDefinition[] = [
  {
    name: 'browser_click',
    description:
      'Trusted click by ref, locator or CSS coordinates (x,y). Auto-waits for a stable, enabled, unobscured target unless forced.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Ref (e5), CSS selector, role=..., label=..., or text=...' },
        x: { type: 'number' },
        y: { type: 'number' },
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        clickCount: { type: 'number' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] } },
        force: { type: 'boolean', description: 'Bypass pre-click occlusion & stability checks' },
        strict: { type: 'boolean', description: 'Fail on multiple visible matches' },
        timeoutMs: { type: 'number', description: 'Actionability timeout (ms)' },
        returnDiff: { type: 'boolean', description: 'Append an interactive snapshot diff' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_check',
    description: 'Idempotently check or uncheck a checkbox, radio button, or ARIA switch (only clicks if state differs).',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'Ref, CSS, or rich/chained locator' },
        checked: { type: 'boolean', description: 'Desired checked state (default true)' },
        strict: { type: 'boolean' },
        timeoutMs: { type: 'number' },
        force: { type: 'boolean' },
        returnDiff: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['target'],
    },
  },
  {
    name: 'browser_fill',
    description:
      'Replace input, textarea or editable content. Auto-waits and verifies the edit.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        value: { type: 'string' },
        clear: { type: 'boolean' },
        force: { type: 'boolean' },
        strict: { type: 'boolean' },
        timeoutMs: { type: 'number' },
        returnDiff: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['target', 'value'],
    },
  },
  {
    name: 'browser_fill_form',
    description:
      'Fill multiple form fields (text inputs, textareas, selects/multi-selects, checkboxes, radios, range sliders, file inputs) in a single round-trip with automatic field-type detection.',
    inputSchema: {
      type: 'object',
      properties: {
        fields: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              target: { type: 'string', description: 'Ref (e4), CSS selector, chained locator, label=..., or placeholder=...' },
              value: { description: 'Text value, select option(s), number for range, file path(s), or boolean for checkboxes' },
              type: { type: 'string', enum: ['auto', 'text', 'select', 'checkbox', 'radio', 'range', 'file'] },
            },
            required: ['target', 'value'],
          },
        },
        returnDiff: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['fields'],
    },
  },
  {
    name: 'browser_type',
    description: 'Type text character-by-character into the focused element or target element.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string' },
        target: { type: 'string' },
        delayMs: { type: 'number' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['text'],
    },
  },
  {
    name: 'browser_press_key',
    description:
      'Press, hold or release a key or chord (Enter, Cmd+a, Control+Shift+r). Supports repeat.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string' },
        action: { type: 'string', enum: ['press', 'down', 'up'], description: 'Key action (default press)' },
        repeat: { type: 'number', description: 'Repeat count for press (1-50, default 1)' },
        modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] } },
        returnDiff: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['key'],
    },
  },
  {
    name: 'browser_hover',
    description: 'Move mouse cursor over a target element or (x,y) coordinates.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_scroll',
    description:
      'Scroll a container or search virtual rows with untilTarget.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        untilTarget: { type: 'string', description: 'Find a virtual row by role=button[name="Pin item"] or text=item (substring). Quoted text="item" requires the whole element including child text.' },
        maxScrolls: { type: 'integer', minimum: 1, maximum: 100, description: 'Search steps (default 20)' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'number', description: 'Pixels. Omit for overlapping search steps.' },
        deltaX: { type: 'number' },
        deltaY: { type: 'number' },
        returnDiff: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_drag',
    description:
      'Perform a smooth pointer or HTML5 DataTransfer drag-and-drop between two targets/coordinates, or a multi-point freehand canvas stroke via points[].',
    inputSchema: {
      type: 'object',
      properties: {
        fromTarget: { type: 'string' },
        toTarget: { type: 'string' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        mode: {
          type: 'string',
          enum: ['auto', 'pointer', 'html5'],
          description: 'Drag mode (default auto: detects draggable="true" for HTML5 DragEvents)',
        },
        points: {
          type: 'array',
          description: 'Optional multi-point waypoint path [{x,y}, ...] for continuous held-mouse stroke drawing',
          items: {
            type: 'object',
            properties: { x: { type: 'number' }, y: { type: 'number' } },
            required: ['x', 'y'],
          },
        },
        steps: { type: 'number' },
        returnDiff: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_touch',
    description: 'Dispatch mobile Touch Events (tap or swipe) via CDP Input.dispatchTouchEvent for touch-only H5 pages and carousels.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['tap', 'swipe'] },
        target: { type: 'string', description: 'Element target for tap' },
        x: { type: 'number' },
        y: { type: 'number' },
        fromTarget: { type: 'string' },
        toTarget: { type: 'string' },
        fromX: { type: 'number' },
        fromY: { type: 'number' },
        toX: { type: 'number' },
        toY: { type: 'number' },
        steps: { type: 'number' },
        durationMs: { type: 'number' },
        returnDiff: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'browser_select_option',
    description: 'Select one or more options in a <select> dropdown by option value or visible label text.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        value: { type: 'string', description: 'Single option value or label' },
        values: { type: 'array', items: { type: 'string' }, description: 'Multiple option values/labels for <select multiple>' },
        strict: { type: 'boolean' },
        timeoutMs: { type: 'number' },
        returnDiff: { type: 'boolean' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['target'],
    },
  },
  {
    name: 'browser_upload_file',
    description:
      'Attach one or more local files to either an <input type="file"> (including hidden inputs) OR any custom Upload button/dropzone that dynamically opens a file chooser on click.',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string' },
        files: { type: 'array', items: { type: 'string' } },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['target', 'files'],
    },
  },
  {
    name: 'browser_handle_dialog',
    description: 'Accept/dismiss an active JS alert/confirm/prompt dialog or set automatic dialog handling.',
    inputSchema: {
      type: 'object',
      properties: {
        accept: { type: 'boolean' },
        promptText: { type: 'string' },
        auto: { type: 'boolean', description: 'Apply automatically to future dialogs until cleared' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['accept'],
    },
  },
  {
    name: 'browser_wait',
    description:
      'Wait for a selector, text, URL, response, JS condition, popup, page load or time (ms).',
    inputSchema: {
      type: 'object',
      properties: {
        selector: { type: 'string', description: 'Ref or locator, e.g. iframe#pay >> button' },
        state: { type: 'string', enum: ['visible', 'hidden', 'attached', 'detached'], description: 'Default visible' },
        expectedText: { type: 'string', description: 'Visible selector contains this text' },
        expectedExactText: { type: 'string', description: 'Whole visible text, case-sensitive, whitespace normalized. Use for counts.' },
        expectedValue: { type: 'string', description: 'Exact form value on visible selector' },
        text: { type: 'string' },
        gone: { type: 'boolean', description: 'Wait for text to disappear' },
        url: { type: 'string', description: 'Page URL substring, glob or regex' },
        responseUrl: { type: 'string', description: 'Completed response URL substring, glob or regex' },
        responseStatus: { type: 'number', description: 'HTTP status for responseUrl' },
        responseMethod: { type: 'string', description: 'HTTP method for responseUrl' },
        fn: { type: 'string', description: 'Poll JS expression or arrow function until truthy' },
        popup: { type: 'boolean', description: 'Return the new popup tabId' },
        frame: { type: 'string', description: 'Frame locator (>> chains), URL, name or ID for selector, text or fn' },
        pageLoad: { type: 'boolean' },
        ms: { type: 'number' },
        timeoutMs: { type: 'number' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_batch',
    description:
      'Run steps on one tab. Use the operationId from a fresh observation to prevent duplicate writes. Pass operationId without steps to check progress. Finish with assert_text (contains), assert_text_exact (whole label), assert_value or assert_visible.',
    inputSchema: {
      type: 'object',
      properties: {
        cancel: { type: 'boolean', description: 'With operationId and no steps, request a stop before the next action. Poll until terminal. A dispatched action may finish.' },
        recoverFields: { type: 'boolean', description: 'Opt in to matching remounted native fields for fill, select_option and assert_value in this batch. Requires a stable unique ID, parent, form and label.' },
        operationId: { type: 'string', description: 'Copy from a snapshot or find. Reusing it returns the existing receipt.' },
        resumeFrom: { type: 'number', description: 'Only when returned. Send all remaining steps starting at this failed assertion, or the original plan. Completed steps are skipped.' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              action: {
                type: 'string',
                enum: BATCH_ACTIONS,
              },
              target: { type: 'string' },
              value: { type: 'string' },
              url: { type: 'string' },
              key: { type: 'string' },
              text: { type: 'string' },
              selector: { type: 'string' },
              direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
              untilTarget: { type: 'string', description: 'Scroll until this locator is found. Stop the batch on a miss.' },
              maxScrolls: { type: 'number' },
              frame: { type: 'string', description: 'Frame for a wait step' },
              amount: { type: 'number' },
              ms: { type: 'number' },
              strict: { type: 'boolean', description: 'Reject ambiguous click, dblclick, fill, check, uncheck or select_option targets' },
              timeoutMs: { type: 'number' },
              state: { type: 'string', enum: ['visible', 'hidden', 'attached', 'detached'] },
              gone: { type: 'boolean' },
            },
            required: ['action'],
          },
        },
        returnSnapshot: { type: 'boolean', description: 'Include final snapshot (default on success). Explicit true also observes a failed check. False keeps receipts compact.' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
    },
  },
  {
    name: 'browser_handoff',
    description:
      'Pause in this tab for a manual step or a single choice. Choices return a zero-based choiceIndex, never permission. Stop on cancel or timeout.',
    inputSchema: {
      type: 'object',
      properties: {
        message: { type: 'string', description: 'Clear instruction shown to the user inside Chrome' },
        choices: { type: 'array', minItems: 2, maxItems: 6, uniqueItems: true, items: { type: 'string', minLength: 1, maxLength: 80 } },
        timeoutMs: { type: 'number', description: 'Max wait time in ms (default 300000 = 5 min)' },
        tabId: { type: 'number' },
        sessionId: { type: 'string' },
      },
      required: ['message'],
    },
  },
]

export async function executeInteractionTool(
  ctx: ToolDispatchContext,
  name: string,
  args: Record<string, unknown>,
): Promise<ToolExecutionResult | null> {
  const { manager, sessionId, resolveTab } = ctx
  const enforceActionApproval: typeof confirmAction = (tab, input) => confirmAction(tab, input, ctx)

  switch (name) {
    case 'browser_click': {
      const tab = await resolveTab()
      const target =
        typeof args.target === 'string'
          ? args.target
          : typeof args.x === 'number' && typeof args.y === 'number'
            ? { x: args.x, y: args.y }
            : null
      if (!target) throw new Error('Provide either target or (x, y) coordinates')
      const { feedback } = await tab.runWithFeedback(() =>
        tab.page.click(target, {
          beforeActivate: element => enforceActionApproval(tab, {
            action: 'click', element,
            target: typeof target === 'string' ? target : `(${target.x}, ${target.y})`,
            point: typeof target === 'string' ? undefined : target,
          }),
          button: args.button as MouseButton | undefined,
          clickCount: args.clickCount as number | undefined,
          modifiers: args.modifiers as KeyModifier[] | undefined,
          force: Boolean(args.force),
          strict: Boolean(args.strict),
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        }),
      )
      const msg = await appendPostActionDiff(
        tab,
        `Clicked ${typeof target === 'string' ? target : `(${target.x}, ${target.y})`}\n${formatFeedbackSuffix(feedback)}`,
        args.returnDiff,
      )
      return textResult(msg)
    }

    case 'browser_check': {
      const tab = await resolveTab()
      const desired = args.checked !== false
      await enforceActionApproval(tab, { action: 'check', target: String(args.target) })
      const options = { force: Boolean(args.force), strict: Boolean(args.strict), timeoutMs: args.timeoutMs as number | undefined }
      const { result: changed, feedback } = await tab.runWithFeedback(() =>
        desired
          ? tab.page.check(String(args.target), options)
          : tab.page.uncheck(String(args.target), options),
      )
      const msg = await appendPostActionDiff(
        tab,
        `${desired ? 'Checked' : 'Unchecked'} ${args.target} (${changed ? 'toggled' : 'already in desired state'})\n${formatFeedbackSuffix(feedback)}`,
        args.returnDiff,
      )
      return textResult(msg, { changed, checked: desired })
    }

    case 'browser_fill': {
      const tab = await resolveTab()
      await enforceActionApproval(tab, { action: 'fill', target: String(args.target) })
      const { feedback } = await tab.runWithFeedback(() =>
        tab.page.fill(String(args.target), String(args.value), {
          clear: args.clear as boolean | undefined,
          onInputSensitivity: ctx.onInputSensitivity,
          force: Boolean(args.force),
          strict: Boolean(args.strict),
          timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
        }),
      )
      const msg = await appendPostActionDiff(
        tab,
        `Filled ${args.target}\n${formatFeedbackSuffix(feedback)}`,
        args.returnDiff,
      )
      return textResult(msg)
    }

    case 'browser_fill_form': {
      const tab = await resolveTab()
      const fields = (args.fields as FormFieldInput[]) ?? []
      if (!fields.length) throw new Error('Provide non-empty fields array')
      await enforceActionApproval(tab, {
        action: 'fill',
        target: fields.map((f) => f.target).join(', '),
      })
      const { result, feedback } = await tab.runWithFeedback(() => tab.page.fillForm(fields))
      const summary = result.filled.map((f, i) => `${i + 1}. [${f.type}] ${f.target} = ${JSON.stringify(f.value)}`).join('\n')
      const msg = await appendPostActionDiff(
        tab,
        `Filled ${result.filled.length} form field(s):\n${summary}\n${formatFeedbackSuffix(feedback)}`,
        args.returnDiff,
      )
      return textResult(msg, { filled: result.filled })
    }

    case 'browser_type': {
      const tab = await resolveTab()
      const target = typeof args.target === 'string' ? args.target : undefined
      await enforceActionApproval(tab, { action: 'type', target })
      const { feedback } = await tab.runWithFeedback(() =>
        tab.page.type(target ?? null, String(args.text), {
          delayMs: args.delayMs as number | undefined,
          onInputSensitivity: ctx.onInputSensitivity,
        }),
      )
      return textResult(`Typed text\n${formatFeedbackSuffix(feedback)}`)
    }

    case 'browser_press_key': {
      const tab = await resolveTab()
      const key = String(args.key).split('+').at(-1)?.toLowerCase()
      const activationKey = key === 'enter' ? 'Enter' : key === 'space' || key === ' ' ? 'Space' : undefined
      const action = (args.action as 'press' | 'down' | 'up' | undefined) ?? 'press'
      await enforceActionApproval(tab, { action: 'press_key', activationKey, keyPhase: action === 'press' ? undefined : action })
      const repeat = typeof args.repeat === 'number' ? args.repeat : undefined
      const modifiers = args.modifiers as KeyModifier[] | undefined
      const { feedback } = await tab.runWithFeedback(() =>
        tab.page.pressKey(String(args.key), { action, repeat, modifiers }),
      )
      const msg = await appendPostActionDiff(
        tab,
        `${action === 'down' ? 'Key down' : action === 'up' ? 'Key up' : 'Pressed'} ${args.key}${repeat && repeat > 1 ? ` x${repeat}` : ''}\n${formatFeedbackSuffix(feedback)}`,
        args.returnDiff,
      )
      return textResult(msg)
    }

    case 'browser_hover': {
      const tab = await resolveTab()
      const target =
        typeof args.target === 'string'
          ? args.target
          : typeof args.x === 'number' && typeof args.y === 'number'
            ? { x: args.x, y: args.y }
            : null
      if (!target) throw new Error('Provide either target or (x, y)')
      await tab.page.hover(target)
      return textResult(`Hovered ${typeof target === 'string' ? target : `(${target.x}, ${target.y})`}`)
    }

    case 'browser_scroll': {
      const tab = await resolveTab()
      if (typeof args.untilTarget === 'string' && args.untilTarget.trim()) {
        const untilRes = await tab.page.scrollUntil(args.untilTarget, {
          container: args.target as string | undefined,
          direction: args.direction as 'up' | 'down' | 'left' | 'right' | undefined,
          amount: args.amount as number | undefined,
          maxScrolls: typeof args.maxScrolls === 'number' ? args.maxScrolls : undefined,
        })
        const stop = untilRes.stoppedBy === 'edge' ? 'Reached the container edge.'
          : untilRes.stoppedBy === 'stalled' ? 'The container did not move. Check the scroll target.'
          : 'Step limit reached. Observe the current rows before continuing.'
        const hint = /(?:^|>>)\s*text=\s*["']/.test(args.untilTarget)
          ? ' Quoted text matches the whole element including child text. Use text=label for a substring or a named role locator.'
          : ''
        const base = untilRes.found
          ? `Found "${args.untilTarget}" after ${untilRes.attempts} scroll step(s)`
          : `Target "${args.untilTarget}" not found after ${untilRes.attempts} scroll step(s). ${stop}${hint}`
        const msg = await appendPostActionDiff(tab, base, args.returnDiff)
        const { found, attempts } = untilRes
        return {
          ...textResult(msg, { ...untilRes }),
          ...(!found && { isError: true }),
          structuredContent: found
            ? { status: 'completed', found, attempts }
            : { status: 'failed', found, attempts, reason: 'not_found', next: 'observe', stoppedBy: untilRes.stoppedBy },
        }
      }
      const res = await tab.page.scroll({
        target: args.target as string | undefined,
        direction: args.direction as 'up' | 'down' | 'left' | 'right' | undefined,
        amount: args.amount as number | undefined,
        deltaX: args.deltaX as number | undefined,
        deltaY: args.deltaY as number | undefined,
      })
      const base = `Scrolled ${res.container} (moved=${res.scrolled}): scrollY=${res.scrollY}/${res.maxScrollY}px (${res.percentY}%)${res.atTop ? ' [at top]' : ''}${res.atBottom ? ' [at bottom]' : ''}`
      const msg = await appendPostActionDiff(tab, base, args.returnDiff)
      return textResult(msg, { ...res })
    }

    case 'browser_drag': {
      const tab = await resolveTab()
      await enforceActionApproval(tab, { action: 'drag', target: typeof args.toTarget === 'string' ? args.toTarget : undefined })
      const points = args.points as Array<{ x: number; y: number }> | undefined
      if (Array.isArray(points) && points.length >= 2) {
        await tab.page.mouseStroke(points, { stepsPerSegment: args.steps as number | undefined })
        return textResult(`Completed stroke across ${points.length} waypoints`)
      }
      const from =
        typeof args.fromTarget === 'string'
          ? args.fromTarget
          : { x: Number(args.fromX ?? 0), y: Number(args.fromY ?? 0) }
      const to =
        typeof args.toTarget === 'string'
          ? args.toTarget
          : { x: Number(args.toX ?? 0), y: Number(args.toY ?? 0) }
      await tab.page.drag(from, to, {
        steps: args.steps as number | undefined,
        mode: args.mode as DragOptions['mode'],
      })
      const msg = await appendPostActionDiff(tab, 'Drag completed', args.returnDiff)
      return textResult(msg)
    }

    case 'browser_touch': {
      const tab = await resolveTab()
      const action = String(args.action)
      if (action === 'tap') {
        const target =
          typeof args.target === 'string'
            ? args.target
            : typeof args.x === 'number' && typeof args.y === 'number'
              ? { x: args.x, y: args.y }
              : null
        if (!target) throw new Error('Provide either target or (x, y) for touch tap')
        const { feedback } = await tab.runWithFeedback(() =>
          tab.page.tap(target, undefined, element => enforceActionApproval(tab, {
            action: 'tap', element,
            target: typeof target === 'string' ? target : undefined,
            point: typeof target === 'string' ? undefined : target,
          })),
        )
        const msg = await appendPostActionDiff(
          tab,
          `Tapped ${typeof target === 'string' ? target : `(${target.x}, ${target.y})`}\n${formatFeedbackSuffix(feedback)}`,
          args.returnDiff,
        )
        return textResult(msg)
      }
      if (action === 'swipe') {
        await enforceActionApproval(tab, { action: 'swipe', target: typeof args.toTarget === 'string' ? args.toTarget : undefined })
        const from =
          typeof args.fromTarget === 'string'
            ? args.fromTarget
            : { x: Number(args.fromX ?? 0), y: Number(args.fromY ?? 0) }
        const to =
          typeof args.toTarget === 'string'
            ? args.toTarget
            : { x: Number(args.toX ?? 0), y: Number(args.toY ?? 0) }
        await tab.page.swipe(from, to, {
          steps: typeof args.steps === 'number' ? args.steps : undefined,
          durationMs: typeof args.durationMs === 'number' ? args.durationMs : undefined,
        })
        const msg = await appendPostActionDiff(tab, 'Touch swipe completed', args.returnDiff)
        return textResult(msg)
      }
      throw new Error(`Unsupported touch action: ${action}`)
    }

    case 'browser_select_option': {
      if ((args.values === undefined) === (args.value === undefined)) throw new Error('Provide either value or values for the select control.')
      const tab = await resolveTab()
      await enforceActionApproval(tab, { action: 'select_option', target: String(args.target) })
      const vals = Array.isArray(args.values)
        ? (args.values as unknown[]).map(String)
        : Array.isArray(args.value)
          ? (args.value as unknown[]).map(String)
          : String(args.value ?? '')
      const selected = await tab.page.selectOption(String(args.target), vals, {
        strict: Boolean(args.strict), timeoutMs: args.timeoutMs as number | undefined,
      })
      const msg = await appendPostActionDiff(
        tab,
        `Selected option(s) ${JSON.stringify(selected)} in ${args.target}`,
        args.returnDiff,
      )
      return textResult(msg, { selected })
    }

    case 'browser_upload_file': {
      const tab = await resolveTab()
      const files = (args.files as string[]) ?? []
      await enforceActionApproval(tab, { action: 'upload_file', target: String(args.target) })
      await tab.page.uploadFiles(String(args.target), files)
      return textResult(`Uploaded ${files.length} file(s) to ${args.target}`)
    }

    case 'browser_handle_dialog': {
      const tab = await resolveTab()
      const accept = Boolean(args.accept)
      const promptText = args.promptText as string | undefined
      if (args.auto) {
        tab.session.setAutoDialog({ accept, promptText })
        return textResult(`Set auto-dialog policy: accept=${accept}`)
      }
      await tab.session.handleDialog(accept, promptText)
      return textResult(`Handled JS dialog: accept=${accept}`)
    }

    case 'browser_wait': {
      const tab = await resolveTab()
      const stop = ctx.batchSignal ?? (typeof args.ms === 'number' ? ctx.shortcutRun?.delaySignal : undefined)
      const signal = stop ? AbortSignal.any([stop, tab.session.takeoverSignal]) : tab.session.takeoverSignal
      const timeoutMs = (args.timeoutMs as number | undefined) ?? 10_000
      const frame = args.frame as string | undefined
      const assertion = waitAssertion(args)
      if (assertion) {
        if (typeof args.selector !== 'string' || !args.selector.trim() || frame ||
            ['text', 'gone', 'url', 'fn', 'ms', 'popup', 'responseUrl', 'pageLoad'].some((key) => args[key] !== undefined) ||
            [args.expectedText, args.expectedExactText, args.expectedValue].filter(value => value !== undefined).length !== 1 ||
            (args.state !== undefined && args.state !== 'visible')) {
          throw new Error('Use one visible selector (including chained frame locators) and one of expectedText, expectedExactText or expectedValue.')
        }
        const kind = assertion === 'assert_value' ? 'value' : assertion === 'assert_text_exact' ? 'text_exact' : 'text'
        const expected = String(args.expectedExactText ?? args.expectedValue ?? args.expectedText)
        if (kind !== 'value' && !expected.trim()) throw new Error('Expected text cannot be empty')
        await tab.page.assertLocator(args.selector, kind, expected, timeoutMs, ctx.noteAssertion, signal)
        return {
          ...textResult(`Verified ${kind === 'text_exact' ? 'exact text' : kind} of ${args.selector}`, { assertion: kind }),
          structuredContent: { status: 'verified' },
        }
      }
      if (typeof args.ms === 'number') {
        try {
          await delay(args.ms, undefined, { signal })
        } catch (error) {
          // Node's timers wrap the actual reason in a generic AbortError.
          tab.session.takeoverSignal.throwIfAborted()
          throw error
        }
        return textResult(`Waited ${args.ms}ms`)
      }
      if (args.popup === true) {
        const popupTab = await manager.waitForPopup({ timeoutMs, sessionId, signal })
        const meta = await popupTab.page.getUrlAndTitle().catch(() => ({ url: '', title: '' }))
        return textResult(`Popup tab opened [${popupTab.tabId}]: ${meta.url}${meta.title ? ` ("${meta.title}")` : ''}`, {
          tabId: popupTab.tabId,
          ...meta,
        })
      }
      if (typeof args.url === 'string') {
        const matchedUrl = await waitForUrl(tab.session, args.url, { timeoutMs, signal })
        return textResult(`URL matched: ${matchedUrl}`, { url: matchedUrl })
      }
      if (typeof args.responseUrl === 'string') {
        const res = await tab.network.waitForResponse({
          url: args.responseUrl,
          signal,
          status: typeof args.responseStatus === 'number' ? args.responseStatus : undefined,
          method: typeof args.responseMethod === 'string' ? args.responseMethod : undefined,
          timeoutMs,
        })
        return textResult(
          JSON.stringify(
            {
              requestId: res.requestId,
              method: res.method,
              status: res.status,
              url: res.url,
              body: res.body?.slice(0, 8_000),
            },
            null,
            2,
          ),
          { response: res },
        )
      }
      if (typeof args.fn === 'string') {
        const val = await waitForFunction(tab.session, args.fn, { timeoutMs, frame, signal })
        return textResult(`Condition truthy: ${typeof val === 'string' ? val : JSON.stringify(val)}`, { value: val })
      }
      if (typeof args.selector === 'string') {
        const state = (args.state as WaitSelectorState | undefined) ?? 'visible'
        try {
          await tab.page.waitForLocator(args.selector, { state, timeoutMs, frame, signal })
        } catch (error) {
          signal.throwIfAborted()
          if (state === 'visible') ctx.noteAssertion?.({ kind: 'visible', problem: 'not-visible' })
          throw error
        }
        return { ...textResult(`Selector ${state}: ${args.selector}`), structuredContent: { status: 'verified' } }
      }
      if (typeof args.text === 'string') {
        const gone = Boolean(args.gone)
        await waitForText(tab.session, args.text, { timeoutMs, frame, gone, signal })
        return textResult(`Text ${gone ? 'disappeared' : 'appeared'}: ${args.text}`)
      }
      const res = await waitForPageLoad(tab.session, { timeoutMs, signal })
      return textResult(JSON.stringify(res))
    }

    case 'browser_batch': {
      const steps = ctx.batchRun?.steps ?? validateWorkflowSteps(args.steps)
      const offset = ctx.batchRun?.offset ?? 0
      const tab = await resolveTab()
      const fields = args.recoverFields === true ? new FieldRecovery(tab, ctx.batchRun?.fieldRefs) : undefined
      const recoveryInfo = () => fields?.count ? { recoveredFields: fields.count } : {}
      let done = false
      const outParts: string[] = []
      try {
        const { feedback } = await tab.runWithFeedback(async () => {
          await runWorkflowOnTab(ctx, tab, steps, fields)
          done = true
        })
        outParts.push(formatFeedbackSuffix(feedback))
      } catch (error) {
        if (error instanceof WorkflowStepError) {
          const receipt = { ...batchReceipt(steps, error, offset), ...recoveryInfo() }
          let text = `Error executing browser_batch: ${error.message}\nInspect the page. Do not repeat completed actions.`
          // Only an explicit request can add page data to an error. Never cache that page.
          if (args.returnSnapshot === true && receipt.next === 'recheck') {
            try {
              ctx.batchRun?.beforeStep()
              const observed = await observePage(tab, { showDiffSinceLastCall: false, viewportOnly: true, maxChars: 6_000 }, true)
              ctx.batchRun?.beforeStep()
              text += '\n\n' + observed.text
              Object.assign(receipt, observed.scope)
            } catch {
              receipt.snapshotUnavailable = true
            }
          }
          return { ...textResult(text), isError: true, structuredContent: receipt }
        }
        if (!done) throw error
        outParts.push('Page feedback unavailable. Inspect the page without repeating the batch.')
      } finally {
        await fields?.dispose()
      }
      const receipt = { ...batchReceipt(steps, undefined, offset), ...recoveryInfo() }
      const summary = receipt.status === 'verified' ? 'Final assertion passed.' : 'Verify the outcome before reporting success.'
      const resumed = offset ? `Resumed at step ${offset + 1}. ` : ''
      outParts.unshift(`${resumed}Completed ${offset + steps.length} batch steps. ${summary}`)
      return actionResult(tab, outParts.join('\n'), args.returnSnapshot !== false, receipt)
    }

    case 'browser_handoff': {
      const choices = args.choices as string[] | undefined
      const msg = String(args.message ?? 'Please complete the manual step in Chrome, then click "Done, Continue AI".')
      const timeout = typeof args.timeoutMs === 'number' ? args.timeoutMs : 300_000
      if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 2_147_483_647) {
        throw new Error('Use a positive handoff timeout in milliseconds, up to 2147483647.')
      }
      const tab = await resolveTab()
      const expiresAt = Math.min(Date.now() + timeout, (ctx.call?.deadline ?? Infinity) - 3000)
      const close = pageRequest(tab, ctx, choices ? 'handoff_choice' : 'handoff', expiresAt)
      const res = await tab.page.requestHumanHandoff(msg, {
        choices, signal: ctx.call?.signal, timeoutMs: Math.max(0, expiresAt - Date.now()),
      }).finally(close)
      if (res.pageChanged) return {
        ...textResult('The page changed. No answer was sent. Observe the page before asking again.'),
        isError: true, structuredContent: { status: 'rejected', reason: 'handoff_changed', next: 'observe' },
      }
      const status = res.choiceIndex !== undefined
        ? `User selected option ${res.choiceIndex + 1} (choiceIndex=${res.choiceIndex}). This answer grants no permission.`
        : res.resumed ? 'Resumed by user. Observe the current page before continuing.'
        : res.cancelled ? 'Manual handoff cancelled. Stop and wait for the user.'
          : 'Manual handoff timed out. Check with the user before continuing.'
      return {
        ...textResult(status, { ...res }),
        isError: !res.resumed,
        structuredContent: res.resumed ? { status: 'completed', next: 'observe',
          ...(res.choiceIndex !== undefined && { choiceIndex: res.choiceIndex }) }
          : { status: res.cancelled ? 'cancelled' : 'failed', next: 'inspect',
            reason: res.cancelled ? 'handoff_cancelled' : 'handoff_expired' },
      }
    }

    default:
      return null
  }
}
