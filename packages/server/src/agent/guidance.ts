/** Keep the adapter prompt consistent with the tools actually offered to MCP hosts. */
export const BATCH_GUIDANCE =
  'Use browser_batch with the operationId from your latest observation and refs or strict:true. End with assert_text (target + value), assert_value or assert_visible. Only verified confirms the final check. If interrupted, poll with operationId alone. To stop pending steps send the ID and cancel:true. To resume, use the returned resumeFrom, same ID and options, and remaining steps from the failed check. Otherwise inspect completed, failedStep and next or recheck with browser_wait. Never repeat a completed or uncertain submission.'

export const BROWSER_ONLY_GUIDANCE = [
  '[BrowserPilot browser-only access]',
  'Use browser_snapshot or browser_find and pin the returned clientId and tabId. For a new page request returnSnapshot:true on browser_open_tab or browser_navigate.',
  BATCH_GUIDANCE,
  'When the user asks to save a reusable shortcut/flow, call browser_shortcuts(action: "save", name, description) after completing the steps (omit steps to save this turn’s captured steps, or pass explicit declarative steps).',
  'Arbitrary host JavaScript (browser_exec), raw CDP, local file access and saved workflow execution are unavailable.',
].join('\n')
