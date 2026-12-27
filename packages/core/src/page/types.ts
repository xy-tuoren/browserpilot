import type { BoundingBox } from '@browserpilot/protocol'

export type MouseButton = 'left' | 'right' | 'middle'
export type KeyModifier = 'Alt' | 'Control' | 'Meta' | 'Shift'

export interface ClickOptions {
  button?: MouseButton
  clickCount?: number
  modifiers?: KeyModifier[]
  timeoutMs?: number
  /** Skip pre-click occlusion & stability checks and click directly */
  force?: boolean
  /** Throw a Playwright-style strict-mode error if locator matches multiple visible elements */
  strict?: boolean
  /** Runs after actionability checks and before input. The element is borrowed for the duration of this call. */
  beforeActivate?: (element?: ResolvedElement) => Promise<void>
}

export interface FillOptions {
  clear?: boolean
  timeoutMs?: number
  force?: boolean
  strict?: boolean
  /** Receives the final recording classification, including focus-driven changes. */
  onInputSensitivity?: (sensitive: boolean) => void
}

export interface FileChooserHandle {
  isMultiple: boolean
  frameId: string
  backendNodeId: number
  setFiles: (filePaths: string[]) => Promise<void>
  cancel: () => Promise<void>
}

export interface WaitForFileChooserOptions {
  action?: () => Promise<unknown>
  /** If provided, files are automatically supplied and interception is closed cleanly */
  files?: string[]
  timeoutMs?: number
}

export interface ScrollResult {
  scrolled: boolean
  scrollX: number
  scrollY: number
  maxScrollY: number
  percentY: number
  atTop: boolean
  atBottom: boolean
  container: string
}

export interface ScrollUntilOptions {
  /** Optional scroll container target selector/ref (auto-detects main scrollable container if omitted) */
  container?: string
  direction?: 'up' | 'down' | 'left' | 'right'
  /** Explicit CSS pixels per step. Defaults to 85% of the visible scrollport, up to 550px. */
  amount?: number
  maxScrolls?: number
  delayMs?: number
}

export interface ScrollUntilResult {
  found: boolean
  attempts: number
  lastScroll?: ScrollResult
  stoppedBy?: 'edge' | 'stalled' | 'limit'
}

export interface DragOptions {
  steps?: number
  /** 'auto' (default) detects HTML5 draggable="true" elements and dispatches DataTransfer DragEvents alongside pointer motion */
  mode?: 'auto' | 'pointer' | 'html5'
}

export interface SwipeOptions {
  steps?: number
  durationMs?: number
}

export interface FormFieldInput {
  target: string
  value: string | string[] | number | boolean
  type?: 'auto' | 'text' | 'select' | 'checkbox' | 'radio' | 'range' | 'file'
}

export interface FormFillResult {
  filled: Array<{ target: string; type: string; value: string | string[] | number | boolean }>
}

export interface PdfOptions {
  path?: string
  landscape?: boolean
  printBackground?: boolean
  displayHeaderFooter?: boolean
  headerTemplate?: string
  footerTemplate?: string
  scale?: number
  paperWidth?: number
  paperHeight?: number
  marginTop?: number
  marginBottom?: number
  marginLeft?: number
  marginRight?: number
  pageRanges?: string
  preferCSSPageSize?: boolean
}

export interface InitScriptEntry {
  id: string
  preview: string
  createdAt: number
}

export interface HumanHandoffResult {
  resumed: boolean
  /** Zero-based, present only after the user explicitly sends a choice. */
  choiceIndex?: number
  pageChanged?: boolean
  cancelled: boolean
  timedOut: boolean
  elapsedMs: number
  url: string
  title: string
}

export interface ScreenshotOptions {
  path?: string
  fullPage?: boolean
  format?: 'png' | 'jpeg' | 'webp'
  quality?: number
  clip?: BoundingBox
  /** Crop & upscale a viewport region (e.g. for Canvas, Figma, or tiny icons) */
  zoom?: { x: number; y: number; width: number; height: number; scale?: number }
  /** Overlay a translucent pixel coordinate grid for visual/Canvas coordinate clicking */
  grid?: boolean
  /** Grid spacing in CSS pixels (default 200 for full viewport, 50 for zoomed regions) */
  gridStep?: number
  maxDimension?: number
}

export interface EmulateOptions {
  width?: number
  height?: number
  deviceScaleFactor?: number
  mobile?: boolean
  userAgent?: string
  colorScheme?: 'light' | 'dark' | 'no-preference'
  cpuThrottlingRate?: number
  networkPreset?: 'online' | 'offline' | 'slow-3g' | 'fast-3g' | '4g'
  timezone?: string
  locale?: string
  geolocation?: { latitude: number; longitude: number; accuracy?: number }
}

export interface ResolvedElement {
  objectId: string
  backendNodeId?: number
  sessionId?: string
  frameId?: string
  /** Point verified inside the owning document before projecting to the tab. */
  localPoint?: { x: number; y: number }
  frameOffset?: { x: number; y: number }
  /** Offset from the OOPIF session viewport to the top-level viewport. */
  sessionOffset?: { x: number; y: number }
  box: BoundingBox
  center: { x: number; y: number }
}

export interface PageActionReadyMeta {
  point?: { x: number; y: number }
  box?: BoundingBox
  /** Live target for recording metadata; valid until markReady resolves. */
  element?: { objectId: string; sessionId?: string }
  /** Inspect focus after clicks that can delegate typing to another element. */
  inspectFocused?: boolean
}

export interface PageActionTraceInput {
  action: string
  title: string
  target?: string
  value?: string
  key?: string
  point?: { x: number; y: number }
  box?: BoundingBox
  captureBeforeImmediately?: boolean
}

export interface PageTraceHook {
  isActive(): boolean
  runStep<T>(
    input: PageActionTraceInput,
    fn: (markReady: (meta?: PageActionReadyMeta) => Promise<void>) => Promise<T>,
  ): Promise<T>
}
