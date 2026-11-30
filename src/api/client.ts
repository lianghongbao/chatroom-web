/**
 * 后端 HTTP 客户端。
 *
 * Kratos v3 走 HTTP 时 JSON 字段名是 snake_case（json tag 用 proto 原名）。
 *
 * 成功响应没有包装层 —— handler 返回的 proto message 直接被 marshal 成响应体。
 * 错误响应走 Kratos 内置的 DefaultErrorEncoder，格式是 {code, reason, message}，
 * 业务错误码看 reason。
 *
 * 全站只在这里解析响应 —— 别的地方不要自己 fetch。
 */

/** 错误响应体。Kratos v3 内置 DefaultErrorEncoder 的输出结构。 */
interface ErrorBody {
  code?: number
  reason?: string
  message?: string
}

/** 带 HTTP 状态码与 reason 的错误。 */
export class ApiError extends Error {
  readonly status: number
  readonly reason: string

  constructor(status: number, reason: string, message: string) {
    super(message || reason)
    this.name = 'ApiError'
    this.status = status
    this.reason = reason
  }
}

/** 五个服务的基地址。开发期走 vite proxy，避免 CORS。 */
const BASES = {
  user: '/api/user',
  friend: '/api/friend',
  conversation: '/api/conversation',
  message: '/api/message',
} as const

export type ServiceName = keyof typeof BASES

const ACCESS_KEY = 'chatroom.access_token'
const REFRESH_KEY = 'chatroom.refresh_token'

/** 从 localStorage 取 access token。 */
export function getAccessToken(): string | null {
  return localStorage.getItem(ACCESS_KEY)
}

/** 从 localStorage 取 refresh token。 */
export function getRefreshToken(): string | null {
  return localStorage.getItem(REFRESH_KEY)
}

/** 把一对 token 写进 localStorage。access 是短期凭证，refresh 是长期凭证。 */
export function setTokens(access: string, refresh: string): void {
  localStorage.setItem(ACCESS_KEY, access)
  localStorage.setItem(REFRESH_KEY, refresh)
}

/** 清掉本地 token。 */
export function clearTokens(): void {
  localStorage.removeItem(ACCESS_KEY)
  localStorage.removeItem(REFRESH_KEY)
}

/**
 * 刷新 token 的并发去重。
 *
 * refresh token 是一次性的（OAuth rotation），并发刷新会让后几次全部失败，
 * 所以多个请求同时 401 时只发一次 refresh，其余等同一个 Promise。
 */
let refreshPromise: Promise<boolean> | null = null

async function refreshAccessToken(): Promise<boolean> {
  const refresh = getRefreshToken()
  if (!refresh) return false

  if (!refreshPromise) {
    refreshPromise = (async () => {
      try {
        const res = await fetch(`${BASES.user}/refresh`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ refresh_token: refresh }),
        })
        if (!res.ok) {
          clearTokens()
          return false
        }
        const data = await res.json()
        if (!data?.access_token) {
          clearTokens()
          return false
        }
        setTokens(data.access_token, data.refresh_token || refresh)
        return true
      } catch {
        return false
      } finally {
        refreshPromise = null
      }
    })()
  }
  return refreshPromise
}

/** 401 回调 —— 由 auth store 注册，用来把界面切回登录页。 */
let onUnauthorized: (() => void) | null = null

/** 注册 401 回调，传 null 取消。 */
export function setUnauthorizedHandler(fn: (() => void) | null): void {
  onUnauthorized = fn
}

interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  body?: unknown
  query?: Record<string, string | number | undefined>
  /** 标记这是刷新后的重试，避免无限递归。 */
  retry?: boolean
}

/**
 * 发一次请求。
 *
 * service 是服务名，path 是相对路径，options 是方法、请求体、查询参数。
 * 自动带 Bearer token；401 时先尝试刷新再重试一次，仍失败则抛 ApiError。
 */
export async function request<T>(
  service: ServiceName,
  path: string,
  options: RequestOptions = {},
): Promise<T> {
  const { method = 'GET', body, query, retry = false } = options

  let url = `${BASES[service]}${path}`
  if (query) {
    const params = new URLSearchParams()
    for (const [k, v] of Object.entries(query)) {
      if (v !== undefined && v !== '') params.append(k, String(v))
    }
    const qs = params.toString()
    if (qs) url += `?${qs}`
  }

  const headers: Record<string, string> = {}
  if (body !== undefined) headers['Content-Type'] = 'application/json'
  const token = getAccessToken()
  if (token) headers['Authorization'] = `Bearer ${token}`

  const res = await fetch(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  })

  if (res.status === 401 && !retry) {
    const refreshed = await refreshAccessToken()
    if (refreshed) {
      return request<T>(service, path, { ...options, retry: true })
    }
    clearTokens()
    onUnauthorized?.()
    // reason 用后端的真实取值 —— errors.ts 里的映射表靠它命中。
    throw new ApiError(401, 'COMMON_UNAUTHENTICATED', '登录状态已失效，请重新登录')
  }

  if (!res.ok) {
    throw new ApiError(res.status, ...(await parseErrorBody(res)))
  }

  if (res.status === 204) return undefined as T
  return (await res.json()) as T
}

/**
 * 解析错误响应体。
 *
 * 失败响应的结构是 Kratos v3 内置的 {code, reason, message}。
 * reason 是机器可读的契约字段 —— 前端按它分支，不要读 message。
 *
 * 响应体不是 JSON（网关返回的 HTML 错误页之类）时退回到通用文案，
 * 但 status 仍然准确。
 */
async function parseErrorBody(res: Response): Promise<[reason: string, message: string]> {
  const fallback: [string, string] = ['UNKNOWN', `请求失败 (${res.status})`]
  try {
    const body = (await res.json()) as ErrorBody
    const reason = body.reason?.trim() ? body.reason : fallback[0]
    const message = body.message?.trim() ? body.message : fallback[1]
    return [reason, message]
  } catch {
    return fallback
  }
}

/**
 * 判断某个异常是不是某个 reason。
 *
 * reason 是后端的跨服务契约，前端按它分支时用这个 —— 别去读
 * err.message，文案随时会改。
 *
 *   if (isReason(err, 'USER_LOGIN_LOCKED')) { ... }
 */
export function isReason(err: unknown, reason: string): boolean {
  return err instanceof ApiError && err.reason === reason
}

/** 发 GET 请求。query 是查询参数，值为空字符串或 undefined 的会被丢掉。 */
export function get<T>(
  service: ServiceName,
  path: string,
  query?: Record<string, string | number | undefined>,
): Promise<T> {
  return request<T>(service, path, { method: 'GET', query })
}

/** 发 POST 请求，body 是 JSON 请求体。 */
export function post<T>(
  service: ServiceName,
  path: string,
  body?: unknown,
): Promise<T> {
  return request<T>(service, path, { method: 'POST', body })
}

/** 发 PUT 请求，body 是 JSON 请求体。 */
export function put<T>(service: ServiceName, path: string, body?: unknown): Promise<T> {
  return request<T>(service, path, { method: 'PUT', body })
}
