import Batcher from './batcher.js'
import ConstantProperties from './constantProperties.js'
import { isObject, safeUserID } from './utils.js'
import { mutationTypes, categories, createEvent } from './types.js'

type Value = string | number

export default class People {
  ownProperties: Record<string, Value | Value[]> = {}

  constructor(
    private readonly constantProperties: ConstantProperties,
    private readonly getTimestamp: () => number,
    private readonly onId: (user_id: string) => void,
    private readonly batcher: Batcher,
  ) {}

  public identify = (rawUserId: string, options?: { fromTracker: boolean }) => {
    if (!rawUserId || typeof rawUserId !== 'string') {
      throw new Error('OR SDK: user_id (string) is required for .identify()')
    }
    const user_id = safeUserID(rawUserId)
    // if user exists already, reset properties
    if (this.constantProperties.user_id && this.constantProperties.user_id !== user_id) {
      this.reset()
    }
    this.constantProperties.setUserId(user_id)
    if (!options?.fromTracker) {
      this.onId(user_id)
    }

    const identityEvent = createEvent(
      categories.people,
      mutationTypes.identity,
      this.getTimestamp(),
      { user_id },
    )
    this.batcher.addEvent(identityEvent)
  }

  /** Resets user id and own properties
   *
   * !hard reset will destroy persistent device id!
   * */
  public reset = (hard?: boolean) => {
    this.constantProperties.resetUserId(hard)
    this.ownProperties = {}
  }

  get user_id() {
    return this.constantProperties.user_id
  }

  /**
   *  Will delete user and its data from backend, then reset all local properties
   */
  public deleteUser = () => {
    const removedUser = this.constantProperties.user_id
    if (!removedUser) return
    this.constantProperties.setUserId(null)
    this.ownProperties = {}

    const deleteEvent = createEvent(categories.people, mutationTypes.deleteUser, undefined, {
      user_id: removedUser,
    })
    this.batcher.addEvent(deleteEvent);

    this.reset()
  }

  /**
   * set user properties, overwriting existing ones
   * */
  public setProperties = (
    propertyOrObj: Record<string, string | number> | string,
    value?: string | number,
  ) => {
    if (!propertyOrObj) {
      throw new Error('OR SDK: no user properties provided to set')
    }
    const properties: Record<string, string | number> = {}
    if (typeof propertyOrObj === 'string' && value !== undefined) {
      properties[propertyOrObj] = value
    } else if (isObject(propertyOrObj)) {
      Object.assign(properties, propertyOrObj)
    } else {
      throw new Error('OR SDK: invalid user properties provided to set')
    }
    Object.entries(properties).forEach(([key, value]) => {
      if (!this.constantProperties.defaultPropertyKeys.includes(key)) {
        this.ownProperties[key] = value
      }
    })
    const setEvent = createEvent(categories.people, mutationTypes.setProperty, undefined, {
      user_id: this.user_id,
      properties,
    })
    this.batcher.addEvent(setEvent)
  }

  /**
   * Set property if it doesn't exist yet
   * */
  public setPropertiesOnce = (properties: Record<string, string | number>) => {
    if (!isObject(properties)) {
      throw new Error('Properties must be an object')
    }
    Object.entries(properties).forEach(([key, value]) => {
      if (
        !this.constantProperties.defaultPropertyKeys.includes(key) &&
        this.ownProperties[key] === undefined
      ) {
        this.ownProperties[key] = value
      }
    })

    const setEvent = createEvent(categories.people, mutationTypes.setPropertyOnce, undefined, {
      user_id: this.user_id,
      properties,
    })
    this.batcher.addEvent(setEvent)
  }

  /**
   * @deprecated List properties are not supported: this overwrites the property with `value`,
   * same as `setProperties(key, value)`. Will be removed in a future version.
   * */
  public appendValues = (key: string, value: string | number) => {
    this.setInsteadOf('appendValues', key, value)
  }

  /**
   * @deprecated List properties are not supported: this overwrites the property with `value`,
   * same as `setProperties(key, value)`. Will be removed in a future version.
   * */
  public appendUniqueValues = (key: string, value: string | number) => {
    this.setInsteadOf('appendUniqueValues', key, value)
  }

  private warnedDeprecated = new Set<string>()

  private setInsteadOf(method: string, key: string, value: string | number) {
    if (!this.warnedDeprecated.has(method)) {
      this.warnedDeprecated.add(method)
      console.warn(
        `OR SDK: people.${method}() is deprecated and will be removed in a future version. It now calls setProperties(key, value), which overwrites the property.`,
      )
    }
    // these never threw without a value; setProperties does
    if (value === undefined) return
    this.setProperties(key, value)
  }

  /**
   * Adds value (incl. negative) to existing numerical property
   * */
  public increment = (key: string, value: number) => {
    if (!this.ownProperties[key]) {
      this.ownProperties[key] = 0
    }
    if (this.ownProperties[key] && typeof this.ownProperties[key] !== 'number') {
      throw new Error('OR SDK: Property must be a number to increment')
    }
    // @ts-ignore
    this.ownProperties[key] += value

    const incrementEvent = createEvent(
      categories.people,
      mutationTypes.incrementProperty,
      undefined,
      {
        user_id: this.user_id,
        properties: { [key]: value },
      },
    )
    this.batcher.addEvent(incrementEvent)
  }

  /** mixpanel compatibility */
  public set = this.setProperties
  public set_once = this.setPropertiesOnce
  public incrementBy = this.increment
  /**
   * @deprecated List properties are not supported: this overwrites the property with `value`,
   * same as `set(key, value)`. Will be removed in a future version.
   * */
  public union = (key: string, value: string | number) => {
    this.setInsteadOf('union', key, value)
  }
  /**
   * @deprecated List properties are not supported: this overwrites the property with `value`,
   * same as `set(key, value)`. Will be removed in a future version.
   * */
  public append = (key: string, value: string | number) => {
    this.setInsteadOf('append', key, value)
  }
}
