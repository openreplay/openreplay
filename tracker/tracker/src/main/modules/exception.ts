import type App from '../app/index.js'
import type Message from '../app/messages.gen.js'
import { JSException } from '../app/messages.gen.js'
import { createEventListener } from '../utils.js'
import { parse } from 'error-stack-parser-es'

export interface Options {
  captureExceptions: boolean
}

interface StackFrame {
  columnNumber?: number
  lineNumber?: number
  fileName?: string
  functionName?: string
  source?: string
}

function getDefaultStack(e: ErrorEvent): Array<StackFrame> {
  return [
    {
      columnNumber: e.colno,
      lineNumber: e.lineno,
      fileName: e.filename,
      functionName: '',
      source: '',
    },
  ]
}

// inline scripts report the page URL as their file; script file URLs are kept for sourcemaps
const isPageUrl = (file?: string): file is string =>
  !!file && /^https?:/.test(file) && !/\.[cm]?[jt]sx?$/.test(file.split(/[?#]/)[0])

function stringifyStack(app: App, stack: Array<StackFrame>): string {
  return JSON.stringify(
    stack.map((frame) =>
      isPageUrl(frame.fileName)
        ? { ...frame, fileName: app.sanitizeURL(frame.fileName), source: '' }
        : frame,
    ),
  )
}

export function getExceptionMessage(
  app: App,
  error: Error,
  fallbackStack: Array<StackFrame>,
  metadata: Record<string, any> = {},
): Message {
  let stack = fallbackStack
  try {
    stack = parse(error)
  } catch (e) {}
  return JSException(
    error.name,
    error.message,
    stringifyStack(app, stack),
    JSON.stringify(metadata),
  )
}

// events and errors from iframes are instances of the iframe realm's classes
const isError = (x: unknown, context: typeof globalThis): x is Error =>
  x instanceof Error || (context !== window && 'Error' in context && x instanceof context.Error)

export function getExceptionMessageFromEvent(
  app: App,
  e: ErrorEvent | PromiseRejectionEvent,
  context: typeof globalThis = window,
  metadata: Record<string, any> = {},
): Message | null {
  if (
    e instanceof ErrorEvent ||
    (context !== window && 'ErrorEvent' in context && e instanceof context.ErrorEvent)
  ) {
    if (isError(e.error, context)) {
      return getExceptionMessage(app, e.error, getDefaultStack(e), metadata)
    } else {
      const sep = e.message.indexOf(':')
      let name = sep === -1 ? '' : e.message.slice(0, sep).trim()
      let message = sep === -1 ? '' : e.message.slice(sep + 1).trim()
      if (!message) {
        name = 'Error'
        message = e.message
      }
      return JSException(
        name,
        message,
        stringifyStack(app, getDefaultStack(e)),
        JSON.stringify(metadata),
      )
    }
  } else if ('PromiseRejectionEvent' in context && e instanceof context.PromiseRejectionEvent) {
    if (isError(e.reason, context)) {
      return getExceptionMessage(app, e.reason, [], metadata)
    } else {
      let message: string
      try {
        message = JSON.stringify(e.reason)
      } catch (_) {
        message = String(e.reason)
      }
      return JSException('Unhandled Promise Rejection', message, '[]', JSON.stringify(metadata))
    }
  }
  return null
}

export default function (app: App, opts: Partial<Options>): void {
  const options: Options = Object.assign(
    {
      captureExceptions: true,
    },
    opts,
  )
  const handlerFor = (context: Window & typeof globalThis) => (e: ErrorEvent | PromiseRejectionEvent) => {
    const msg = getExceptionMessageFromEvent(app, e, context)
    if (msg != null) {
      app.send(msg)
    }
  }
  if (options.captureExceptions) {
    // held by the iframe's own window only, so a removed iframe can be collected
    app.observer.attachContextCallback((context) => {
      const handler = app.safe(handlerFor(context))
      createEventListener(context, 'unhandledrejection', handler, true, app.options.forceNgOff)
      createEventListener(context, 'error', handler, true, app.options.forceNgOff)
    })
    const handler = handlerFor(window)
    app.attachEventListener(window, 'unhandledrejection', handler)
    app.attachEventListener(window, 'error', handler)
  }
}
