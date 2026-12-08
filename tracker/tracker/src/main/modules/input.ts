import type App from '../app/index.js'
import {
  normSpaces,
  IN_BROWSER,
  getLabelAttribute,
  getCustomAttributeLabel,
  getClassSelector,
  now,
} from '../utils.js'
import { hasTag } from '../app/guards.js'
import { InputChange, SetInputValue, SetInputChecked } from '../app/messages.gen.js'

const INPUT_TYPES = [
  'text',
  'password',
  'email',
  'search',
  'number',
  'range',
  'date',
  'tel',
  'time',
  'url',
  'datetime-local',
  'month',
  'week',
  'color',
]
// masked by obscureInputDates and not taken for numbers
const DATE_TYPES = new Set(['date', 'datetime-local', 'month', 'week'])

// TODO: take into consideration "contenteditable" attribute
type TextFieldElement = HTMLInputElement | HTMLTextAreaElement

function isTextFieldElement(node: Node): node is TextFieldElement {
  if (hasTag(node, 'textarea')) {
    return true
  }
  if (!hasTag(node, 'input')) {
    return false
  }

  return INPUT_TYPES.includes(node.type)
}

function isCheckbox(node: Node): node is HTMLInputElement & { type: 'checkbox' | 'radio' } {
  if (!hasTag(node, 'input')) {
    return false
  }
  const type = node.type
  return type === 'checkbox' || type === 'radio'
}

const labelElementFor: (element: TextFieldElement) => HTMLLabelElement | undefined =
  IN_BROWSER && 'labels' in HTMLInputElement.prototype
    ? (node) => {
        let p: Node | null = node
        while ((p = p.parentNode) !== null) {
          if (hasTag(p, 'label')) {
            return p
          }
        }
        const labels = node.labels
        if (labels !== null && labels.length === 1) {
          return labels[0]
        }
      }
    : (node) => {
        let p: Node | null = node
        while ((p = p.parentNode) !== null) {
          if (hasTag(p, 'label')) {
            return p
          }
        }
        const id = node.id
        if (id) {
          const labels = node.ownerDocument.querySelectorAll('label[for="' + id + '"]')
          if (labels !== null && labels.length === 1) {
            return labels[0] as HTMLLabelElement
          }
        }
      }

export function getInputLabel(
  node: TextFieldElement,
  customAttributes?: string[],
  getInnerText: (el: HTMLElement) => string = (el) => el.innerText,
  masked = false,
): string {
  const openreplayLabel = getLabelAttribute(node)
  if (openreplayLabel !== null) return normSpaces(openreplayLabel).slice(0, 100)
  const customAttributeLabel = getCustomAttributeLabel(node, customAttributes)
  if (customAttributeLabel) return customAttributeLabel.slice(0, 100)
  if (node.id) return `#${node.id}`.slice(0, 100)
  const classLabel = getClassSelector(node)
  if (classLabel) return classLabel.slice(0, 100)
  const labelElement = labelElementFor(node)
  const label =
    node.name ||
    (masked ? '' : node.placeholder) ||
    (labelElement && getInnerText(labelElement)) ||
    node.type
  return normSpaces(label || '').slice(0, 100)
}

export const InputMode = {
  Plain: 0,
  Obscured: 1,
  Hidden: 2,
} as const

export type InputModeT = (typeof InputMode)[keyof typeof InputMode]

export interface Options {
  /**
   * Sanitize numbers from DOM input nodes.
   *
   * (for plain text nodes, look for obscureTextNumbers)
   * */
  obscureInputNumbers: boolean
  /**
   * Sanitize emails from DOM input nodes.
   *
   * (for plain text nodes, look for obscureTextEmails)
   * */
  obscureInputEmails: boolean
  /**
   * Sanitize dates from DOM input nodes.
   * */
  obscureInputDates: boolean
  /**
   * Default input mode for all input nodes. Higher security level
   * will override other settings.
   * */
  defaultInputMode: InputModeT
  customAttributes?: string[]
}

export default function (app: App, opts: Partial<Options>): void {
  const options: Options = Object.assign(
    {
      obscureInputNumbers: true,
      obscureInputEmails: true,
      defaultInputMode: InputMode.Obscured,
      obscureInputDates: false,
    },
    opts,
  )

  const tagSelectorMap: Map<number, string> = new Map()

  function getTagSelector(id: number, node: Element): string | null {
    const cached = tagSelectorMap.get(id)
    if (cached !== undefined) return cached
    const tagMatch = app.tagMatcher.match(node)
    if (tagMatch) {
      tagSelectorMap.set(id, tagMatch.selector)
      return tagMatch.selector
    }
    return null
  }

  // stays hidden after a "show password" toggle switches the type to text
  const passwordFields = new WeakSet<Node>()

  function getInputValue(id: number, node: TextFieldElement | HTMLSelectElement) {
    let value = node.value
    let inputMode: InputModeT = options.defaultInputMode

    if (node.type === 'password') {
      passwordFields.add(node)
    }
    if (passwordFields.has(node) || app.sanitizer.isHidden(id)) {
      inputMode = InputMode.Hidden
    } else if (
      (inputMode !== InputMode.Hidden && app.sanitizer.isObscured(id)) ||
      (inputMode === InputMode.Plain &&
        ((options.obscureInputNumbers && !DATE_TYPES.has(node.type) && /\d\d\d\d/.test(value)) ||
          (options.obscureInputDates && DATE_TYPES.has(node.type)) ||
          (options.obscureInputEmails && (node.type === 'email' || !!~value.indexOf('@')))))
    ) {
      inputMode = InputMode.Obscured
    }
    if (inputMode === InputMode.Hidden) return { value: '', mask: -1, masked: true }
    if (inputMode === InputMode.Obscured) {
      // the replay picks the option whose masked value matches
      const mask = hasTag(node, 'select') ? value.length : app.sanitizer.inputMask(value)
      return { value: '', mask, masked: value !== '' }
    }
    return { value, mask: 0, masked: false }
  }
  function sendInputValue(id: number, node: TextFieldElement | HTMLSelectElement): void {
    const { value, mask } = getInputValue(id, node)

    app.send(SetInputValue(id, value, mask))
  }

  const inputValues: Map<number, string | null> = new Map()
  const checkboxValues: Map<number, boolean> = new Map()
  const selectValues: Map<number, string> = new Map()

  app.attachStopCallback(() => {
    inputValues.clear()
    checkboxValues.clear()
    selectValues.clear()
    tagSelectorMap.clear()
  })

  function trackInputValue(id: number, node: TextFieldElement) {
    // a field can be switched to password and back before its value changes
    if (node.type === 'password') passwordFields.add(node)
    const last = inputValues.get(id)
    if (last === node.value) {
      return
    }
    const { value, mask } = getInputValue(id, node)
    if (mask === -1 && last === null) {
      return
    }
    inputValues.set(id, mask === -1 ? null : node.value)
    app.send(SetInputValue(id, value, mask))
  }

  function trackCheckboxValue(id: number, node: HTMLInputElement) {
    const value = node.checked && !app.sanitizer.isHidden(id)
    if (checkboxValues.get(id) === value) {
      return
    }
    checkboxValues.set(id, value)
    app.send(SetInputChecked(id, value))
  }

  function trackSelectValue(id: number, node: HTMLSelectElement) {
    if (selectValues.get(id) === node.value) {
      return
    }
    selectValues.set(id, node.value)
    sendInputValue(id, node)
  }

  // The only way (to our knowledge) to track all kinds of input changes, including those made by JS
  app.ticker.attach(() => {
    inputValues.forEach((value, id) => {
      const node = app.nodes.getNode(id) as HTMLInputElement
      if (!node) return inputValues.delete(id)
      trackInputValue(id, node)
    })
    checkboxValues.forEach((checked, id) => {
      const node = app.nodes.getNode(id) as HTMLInputElement
      if (!node) return checkboxValues.delete(id)
      trackCheckboxValue(id, node)
    })
    selectValues.forEach((_, id) => {
      const node = app.nodes.getNode(id) as HTMLSelectElement
      if (!node) return selectValues.delete(id)
      trackSelectValue(id, node)
    })
  }, 3)

  function sendInputChange(
    id: number,
    node: TextFieldElement,
    hesitationTime: number,
    inputTime: number,
  ) {
    const { value, masked } = getInputValue(id, node)
    let label =
      getTagSelector(id, node) ||
      getInputLabel(
        node,
        options.customAttributes,
        (el) => app.sanitizer.getInnerTextSecure(el),
        app.sanitizer.isObscured(id),
      )
    if (app.sanitizer.privateMode) {
      label = label.replaceAll(/./g, '*')
    }

    app.send(InputChange(id, value, masked, label, hesitationTime, inputTime))
  }

  // Re-emit a field's value when its sanitization level changes at runtime.
  // getInputValue() reads the current level, so re-sending applies the new mask.
  app.attachResanitizeCallback((node: Node, id: number) => {
    if (isTextFieldElement(node) || hasTag(node, 'select')) {
      sendInputValue(id, node)
    }
  })

  app.nodes.attachNodeCallback(
    app.safe((node: Node): void => {
      const id = app.nodes.getID(node)
      if (id === undefined) {
        return
      }

      // TODO: support multiple select (?): use selectedOptions;
      if (hasTag(node, 'select')) {
        trackSelectValue(id, node)
        app.nodes.attachNodeListener(node, 'change', () => trackSelectValue(id, node))
      }

      if (isTextFieldElement(node)) {
        trackInputValue(id, node)
        let nodeFocusTime = 0
        let nodeHesitationTime = 0
        let inputTime = 0

        const onFocus = () => {
          nodeFocusTime = now()
        }

        const onInput = () => {
          if (nodeHesitationTime === 0 && nodeFocusTime !== 0) {
            nodeHesitationTime = now() - nodeFocusTime
          }
        }

        const onChange = () => {
          if (nodeFocusTime !== 0) {
            inputTime = now() - nodeFocusTime
          }
          sendInputChange(id, node, nodeHesitationTime, inputTime)
          nodeHesitationTime = 0
          inputTime = 0
          nodeFocusTime = 0
        }
        app.nodes.attachNodeListener(node, 'focus', onFocus)
        app.nodes.attachNodeListener(node, 'input', onInput)
        app.nodes.attachNodeListener(node, 'change', onChange)
        return
      }

      if (isCheckbox(node)) {
        trackCheckboxValue(id, node)
        app.nodes.attachNodeListener(node, 'change', () => trackCheckboxValue(id, node))
        return
      }
    }),
  )
}
