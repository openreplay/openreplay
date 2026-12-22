import type App from './index.js'
import { generateRandomId } from '../utils.js'
import { safeUserID } from '../modules/analytics/utils.js'

export interface UserInfo {
  userBrowser: string
  userCity: string
  userCountry: string
  userDevice: string
  userOS: string
  userState: string
}

const tokenSeparator = '_$_'

export interface SessionInfo {
  sessionID: string | undefined
  metadata: Record<string, string>
  userID: string | null
  timestamp: number
  projectID?: string
}
type OnUpdateCallback = (i: Partial<SessionInfo>) => void

export type Options = {
  session_token_key: string
  session_pageno_key: string
  session_tabid_key: string
}

export default class Session {
  private metadata: Record<string, string> = {}
  private userID: string | null = null
  private sessionID: string | undefined
  private readonly callbacks: OnUpdateCallback[] = []
  private timestamp = 0
  private projectID: string | undefined
  private tabId: string
  public userInfo: UserInfo
  private token: string | undefined
  private readonly app: App
  private readonly options: Options

  constructor(params: { app: App; options: Options }) {
    this.app = params.app
    this.options = params.options
    this.createTabId()
  }

  attachUpdateCallback(cb: OnUpdateCallback) {
    this.callbacks.push(cb)
  }
  private handleUpdate(newInfo: Partial<SessionInfo>) {
    if (newInfo.userID == null) {
      delete newInfo.userID
    }
    if (newInfo.sessionID == null) {
      delete newInfo.sessionID
    }
    this.callbacks.forEach((cb) => cb(newInfo))
  }

  assign(newInfo: Partial<SessionInfo>): void {
    if (typeof newInfo.userID === 'string') {
      newInfo = { ...newInfo, userID: safeUserID(newInfo.userID) }
    }
    if (newInfo.userID !== undefined) {
      // TODO clear nullable/undefinable types
      this.userID = newInfo.userID
    }
    if (newInfo.metadata !== undefined) {
      Object.entries(newInfo.metadata).forEach(([k, v]) => (this.metadata[k] = v))
    }
    if (newInfo.sessionID !== undefined) {
      this.sessionID = newInfo.sessionID
    }
    if (newInfo.timestamp !== undefined) {
      this.timestamp = newInfo.timestamp
    }
    if (newInfo.projectID !== undefined) {
      this.projectID = newInfo.projectID
    }
    this.handleUpdate(newInfo)
  }

  setMetadata(key: string, value: string) {
    this.metadata[key] = value
    this.handleUpdate({ metadata: { [key]: value } })
  }

  setUserID(rawUserID: string) {
    const userID = safeUserID(rawUserID)
    this.userID = userID
    this.handleUpdate({ userID })
  }

  setUserInfo(userInfo: UserInfo) {
    this.userInfo = userInfo
  }

  public getPageNumber = (): number | undefined => {
    const pageNoStr = this.app.sessionStorage.getItem(this.options.session_pageno_key)
    if (pageNoStr == null) {
      return undefined
    }
    return parseInt(pageNoStr)
  }

  incPageNo = (): number => {
    let pageNo = this.getPageNumber()
    if (pageNo === undefined) {
      pageNo = 0
    } else {
      pageNo++
    }
    this.app.sessionStorage.setItem(this.options.session_pageno_key, pageNo.toString())
    return pageNo
  }

  getSessionToken = (projectKey?: string): string | undefined => {
    const tokenWithProject = this.token || this.app.sessionStorage.getItem(this.options.session_token_key)
    if (projectKey && tokenWithProject) {
      const savedProject = tokenWithProject.split(tokenSeparator)[1]
      if (!savedProject || savedProject !== projectKey) {
        this.app.sessionStorage.removeItem(this.options.session_token_key)
        this.token = undefined
        return undefined
      }
    }
    const token = tokenWithProject ? tokenWithProject.split(tokenSeparator)[0] : null
    return token || undefined
  }

  /** The token is read from the storage again, where another page of this tab may have changed it. */
  dropCachedToken(): void {
    this.token = undefined
  }

  getRawTokenWithProject = (): string | undefined => {
    return this.token || this.app.sessionStorage.getItem(this.options.session_token_key) || undefined
  }

  setSessionToken = (token: string, projectKey: string): void => {
    this.token = `${token}${tokenSeparator}${projectKey}`
    this.app.sessionStorage.setItem(this.options.session_token_key, `${token}${tokenSeparator}${projectKey}`)
  }

  /** @returns the session version the hash carries, if any */
  applySessionHash(hash: string): string | undefined {
    const hashParts = decodeURI(hash).split('&')
    let token = hash
    let pageNoStr = '100500' // back-compat for sessionToken
    if (hashParts.length == 2) {
      ;[pageNoStr, token] = hashParts
    }
    if (!pageNoStr || !token) {
      return
    }
    const [sessionToken, projectKey, version] = token.split(tokenSeparator)
    if (version) {
      token = `${sessionToken}${tokenSeparator}${projectKey}`
    }

    this.token = token
    this.app.sessionStorage.setItem(this.options.session_token_key, token)
    this.app.sessionStorage.setItem(this.options.session_pageno_key, pageNoStr)
    return version
  }

  /** the version goes after the project key, where older trackers don't read */
  getSessionHash(version?: string): string | undefined {
    const pageNo = this.getPageNumber()
    const token = this.getRawTokenWithProject()
    if (pageNo === undefined || token === undefined) {
      return
    }
    const versionPart = version ? tokenSeparator + version : ''
    return encodeURI(String(pageNo) + '&' + token + versionPart)
  }

  public getTabId(): string {
    if (!this.tabId) this.createTabId()
    return this.tabId
  }

  public regenerateTabId() {
    const randomId = generateRandomId(12)
    this.app.sessionStorage.setItem(this.options.session_tabid_key, randomId)
    this.tabId = randomId
  }

  private createTabId() {
    const localId = this.app.sessionStorage.getItem(this.options.session_tabid_key)
    if (localId) {
      this.tabId = localId
    } else {
      this.regenerateTabId()
    }
  }

  getInfo(): SessionInfo {
    return {
      sessionID: this.sessionID,
      metadata: this.metadata,
      userID: this.userID,
      timestamp: this.timestamp,
      projectID: this.projectID,
    }
  }

  reset(): void {
    this.app.sessionStorage.removeItem(this.options.session_token_key)
    this.token = undefined
    this.metadata = {}
    this.userID = null
    this.sessionID = undefined
    this.timestamp = 0
  }
}
