import RemoteControl, { RCStatus, } from '../src/RemoteControl'
import ConfirmWindow from '../src/ConfirmWindow/ConfirmWindow'
import { describe, expect, test, jest, beforeEach, afterEach, } from '@jest/globals'

describe('RemoteControl', () => {
  let remoteControl
  let options
  let onGrand
  let onBusy
  let onRelease
  let confirmWindowMountMock
  let confirmWindowRemoveMock

  beforeEach(() => {
    options = {
      /* mock options */
    }
    onGrand = jest.fn()
    onRelease = jest.fn()
    onBusy = jest.fn()
    confirmWindowMountMock = jest.fn(() => Promise.resolve(true))
    confirmWindowRemoveMock = jest.fn()

    jest.spyOn(window, 'HTMLInputElement').mockImplementation((): any => ({
      value: '',
      dispatchEvent: jest.fn(),
    }))

    jest.spyOn(window, 'HTMLTextAreaElement').mockImplementation((): any => ({
      value: '',
      dispatchEvent: jest.fn(),
    }))

    jest
      .spyOn(ConfirmWindow.prototype, 'mount')
      .mockImplementation(confirmWindowMountMock)
    jest
      .spyOn(ConfirmWindow.prototype, 'remove')
      .mockImplementation(confirmWindowRemoveMock)

    remoteControl = new RemoteControl(options, onGrand, onRelease, onBusy, (state) => null)
  })

  afterEach(() => {
    jest.restoreAllMocks()
  })

  test('should initialize with disabled status', () => {
    expect(remoteControl.status).toBe(RCStatus.Disabled)
    expect(remoteControl.agentID).toBeNull()
    expect(remoteControl.confirm).toBeNull()
    expect(remoteControl.mouse).toBeNull()
  })

  test('should request control when calling requestControl method', () => {
    const id = 'agent123'
    remoteControl.requestControl(id)

    expect(remoteControl.agentID).toBe(id)
    expect(remoteControl.status).toBe(RCStatus.Requesting)
    expect(confirmWindowMountMock).toHaveBeenCalled()
  })

  test('should grant control when calling grantControl method', () => {
    const id = 'agent123'
    remoteControl.grantControl(id)

    expect(remoteControl.agentID).toBe(id)
    expect(remoteControl.status).toBe(RCStatus.Enabled)
    expect(onGrand).toHaveBeenCalledWith(id)
    expect(remoteControl.mouse).toBeDefined()
  })

  test('should release control when calling releaseControl method', () => {
    const isDenied = true
    remoteControl['confirm'] = { remove: jest.fn(), } as unknown as ConfirmWindow
    const confirmSpy = jest.spyOn(remoteControl['confirm'], 'remove')

    remoteControl.releaseControl(isDenied)
    expect(remoteControl.agentID).toBeNull()
    expect(remoteControl.status).toBe(RCStatus.Disabled)
    expect(onRelease).toHaveBeenCalledWith(null, isDenied)
    expect(confirmSpy).toHaveBeenCalled()
    expect(remoteControl.mouse).toBeNull()
  })

  test('should reset mouse when calling resetMouse method', () => {
    remoteControl.resetMouse()

    expect(remoteControl.mouse).toBeNull()
  })

  test('should call mouse.scroll when calling scroll method with correct agentID', () => {
    const id = 'agent123'
    const d = 10
    remoteControl.agentID = id
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = {
      scroll: jest.fn(),
    }

    remoteControl.scroll(id, d)

    expect(remoteControl.mouse.scroll).toHaveBeenCalledWith(d)
  })

  test('should not call mouse.scroll when calling scroll method with incorrect agentID', () => {
    const id = 'agent123'
    const d = 10
    remoteControl.agentID = 'anotherAgent'
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = {
      scroll: jest.fn(),
    }

    remoteControl.scroll(id, d)

    expect(remoteControl.mouse.scroll).not.toHaveBeenCalled()
  })

  test('should not call mouse.scroll when status is not Enabled', () => {
    const id = 'agent123'
    const d = 10
    remoteControl.agentID = id
    remoteControl.status = RCStatus.Requesting
    remoteControl.mouse = {
      scroll: jest.fn(),
    }

    remoteControl.scroll(id, d)

    expect(remoteControl.mouse.scroll).not.toHaveBeenCalled()
  })

  test('should call mouse.move when calling move method with correct agentID', () => {
    const id = 'agent123'
    const xy = { x: 10, y: 20, }
    remoteControl.agentID = id
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = {
      move: jest.fn(),
    }

    remoteControl.move(id, xy)

    expect(remoteControl.mouse.move).toHaveBeenCalledWith(xy)
  })

  test('should not call mouse.move when calling move method with incorrect agentID', () => {
    const id = 'agent123'
    const xy = { x: 10, y: 20, }
    remoteControl.agentID = 'anotherAgent'
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = {
      move: jest.fn(),
    }

    remoteControl.move(id, xy)

    expect(remoteControl.mouse.move).not.toHaveBeenCalled()
  })

  test('should call mouse.click when calling click method with correct agentID', () => {
    const id = 'agent123'
    const xy = { x: 10, y: 20, }
    remoteControl.agentID = id
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = {
      click: jest.fn(),
    }

    remoteControl.click(id, xy)

    expect(remoteControl.mouse.click).toHaveBeenCalledWith(xy)
  })

  test('should not call mouse.click when calling click method with incorrect agentID', () => {
    const id = 'agent123'
    const xy = { x: 10, y: 20, }
    remoteControl.agentID = 'anotherAgent'
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = {
      click: jest.fn(),
    }

    remoteControl.click(id, xy)

    expect(remoteControl.mouse.click).not.toHaveBeenCalled()
  })

  test('should set the focused element when calling focus method', () => {
    const id = 'agent123'
    const element = document.createElement('div')
    remoteControl.agentID = id
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = {}

    remoteControl.focus(id, element)

    expect(remoteControl.focused).toBe(element)
  })

  test('should not set focused element when called by unauthorized agent', () => {
    const element = document.createElement('div')
    remoteControl.agentID = 'agent123'
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = {}

    remoteControl.focus('anotherAgent', element)

    expect(remoteControl.focused).toBeNull()
  })

  test('should not call mouse.startDrag when called by unauthorized agent', () => {
    remoteControl.agentID = 'agent123'
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = {
      startDrag: jest.fn(),
    }

    remoteControl.startDrag('anotherAgent', [0, 0])

    expect(remoteControl.mouse.startDrag).not.toHaveBeenCalled()
  })

  test('should call setInputValue and dispatch input event when calling input method with HTMLInputElement', () => {
    const id = 'agent1234'
    const value = 'test_test'
    const element = document.createElement('input')
    const dispatchSpy = jest.spyOn(element, 'dispatchEvent')
    remoteControl.agentID = id
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = true
    remoteControl.focused = element

    remoteControl.input(id, value)

    expect(element.value).toBe(value)
    expect(dispatchSpy).toHaveBeenCalledWith(
      new Event('input', { bubbles: true, })
    )
  })

  test('should set value and dispatch input event when calling input method with HTMLTextAreaElement', () => {
    const id = 'agent1234'
    const value = 'line one\nline two'
    const element = document.createElement('textarea')
    const dispatchSpy = jest.spyOn(element, 'dispatchEvent')
    remoteControl.agentID = id
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = true
    remoteControl.focused = element

    remoteControl.input(id, value)

    expect(element.value).toBe(value)
    expect(dispatchSpy).toHaveBeenCalledWith(
      new Event('input', { bubbles: true, })
    )
  })

  test('should update innerText when calling input method with content editable element', () => {
    const id = 'agent123'
    const value = 'test'
    const element = document.createElement('div')
    //  @ts-ignore
    element['isContentEditable'] = true
    remoteControl.agentID = id
    remoteControl.status = RCStatus.Enabled
    remoteControl.mouse = true
    remoteControl.focused = element

    remoteControl.input(id, value)
    expect(element.innerText).toBe(value)
  })

  describe('typing into a field the agent sees masked', () => {
    const id = 'agent1'
    let field: HTMLInputElement

    const focus = (el: HTMLElement) => remoteControl.focus(id, el)
    const type = (shown: string) => {
      remoteControl.input(id, shown)
      return field.value
    }

    beforeEach(() => {
      remoteControl.agentID = id
      remoteControl.status = RCStatus.Enabled
      remoteControl.mouse = {}
      field = document.createElement('input')
      field.value = 'secret12'
      focus(field)
    })

    test('keeps the characters behind the stars', () => {
      expect(type('********x')).toBe('secret12x')
      expect(type('********xy')).toBe('secret12xy')
      expect(type('********x')).toBe('secret12x')
      expect(type('*******x')).toBe('secret1x')
    })

    test('an edit between the stars lands at the same place', () => {
      expect(type('**Z******')).toBe('seZcret12')
    })

    test('replacing everything replaces the value', () => {
      expect(type('z')).toBe('z')
      expect(type('zz')).toBe('zz')
      expect(type('')).toBe('')
    })

    test('a hidden field (shown empty) gets what the agent typed', () => {
      expect(type('a')).toBe('a')
      expect(type('ab')).toBe('ab')
    })

    test('a plain field gets the agent text as is', () => {
      field.value = 'hello'
      expect(type('hello!')).toBe('hello!')
      expect(type('help')).toBe('help')
    })

    test('fewer stars than characters (randomizeMaskLength)', () => {
      remoteControl = new RemoteControl(options, onGrand, onRelease, onBusy, () => null, (v: string) =>
        Math.max(0, v.length - 2),
      )
      remoteControl.agentID = id
      remoteControl.status = RCStatus.Enabled
      remoteControl.mouse = {}
      focus(field)

      expect(type('******x')).toBe('secret12x')
      expect(type('******')).toBe('secret12')
      expect(type('*****')).toBe('secret1')
      expect(type('Z*****')).toBe('Zsecret1')
    })

    describe('after an edit with fewer stars than characters', () => {
      beforeEach(() => {
        remoteControl = new RemoteControl(options, onGrand, onRelease, onBusy, () => null, (v: string) =>
          Math.max(0, v.length - 2),
        )
        remoteControl.agentID = id
        remoteControl.status = RCStatus.Enabled
        remoteControl.mouse = {}
        focus(field)
        expect(type('******x')).toBe('secret12x')
      })

      test('clearing the field clears it', () => {
        expect(type('')).toBe('')
      })

      test('replacing everything replaces the value', () => {
        expect(type('z')).toBe('z')
      })

      test('deleting the stars keeps what the agent typed', () => {
        expect(type('x')).toBe('x')
      })

      test('a backspace before the agent text removes one character', () => {
        expect(type('*****x')).toBe('secret1x')
      })
    })

    test('the page changing the value starts from its new value', () => {
      expect(type('********x')).toBe('secret12x')
      field.value = 'SECRET12X'
      expect(type('********xy')).toBe('SECRET12xy')
    })

    test('coming back to a field starts from what the agent sees then', () => {
      expect(type('********x')).toBe('secret12x')
      focus(document.createElement('input'))
      focus(field)
      expect(type('*********!')).toBe('secret12x!')
    })
  })
})
