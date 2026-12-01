/** 消息服务接口 —— 端口 8003。 */
import { get, post } from './client'

/**
 * 消息类型。用 const 对象代替 enum —— tsconfig 开了 erasableSyntaxOnly。
 * 枚举要传数字，传字符串后端会 unmarshal 失败。
 */
export const MessageType = {
  Unspecified: 0,
  Text: 1,
  Image: 2,
  Emoji: 3,
  Video: 4,
} as const

export type MessageType = (typeof MessageType)[keyof typeof MessageType]

/**
 * 消息状态。用 const 对象代替 enum —— tsconfig 开了 erasableSyntaxOnly。
 *
 * 跟后端 api/message/service/v1/message.proto 的 MessageStatus 对齐。
 * 缺省（字段缺失）按 Normal 处理 —— 后端 protojson/encoding/json 会省略 0 值。
 */
export const MessageStatus = {
  Unspecified: 0,
  Normal: 1,
  Revoked: 2,
  Edited: 3,
} as const

export type MessageStatus = (typeof MessageStatus)[keyof typeof MessageStatus]

/** 一条消息。 */
export interface MessageInfo {
  id: number
  conversation_id: number
  sender_id: string
  type: MessageType
  content: string
  created_at: number
  /** 消息状态。字段缺失时按 Normal 处理。 */
  status?: MessageStatus
  /** 撤回时间（Unix 秒）。没撤回过是 0 或字段缺失。 */
  revoked_at?: number
  /** 最后编辑时间（Unix 秒）。没编辑过是 0 或字段缺失。 */
  edited_at?: number
  /**
   * 这条消息被读过吗。
   *
   * 后端 message 服务的 ListMessages 目前**还没填**这个字段，
   * 所以线上拿到的多半是 undefined —— 前端按「未知」处理，不当未读渲染。
   */
  read?: boolean
}

/**
 * 发消息。
 *
 * conversationId 是会话 id，content 是正文，type 是消息类型。
 * 调用方必须是会话成员（后端判定）。落库成功后才广播，
 * 所以「收到推送」等价于「已经存下来了」。
 */
export function sendMessage(conversationId: number, content: string, type: MessageType = MessageType.Text) {
  return post<{ message: MessageInfo }>('message', '/send', {
    conversation_id: conversationId,
    type,
    content,
  })
}

/**
 * 拉历史消息。
 *
 * 游标分页：cursor 是「比这个 id 更旧的」，按 id 倒序返回（新的在前）；
 * 首次留空 = 从最新一条开始拉。
 */
export function listMessages(conversationId: number, cursor?: number, pageSize = 30) {
  return get<{ messages: MessageInfo[]; next_cursor: number }>('message', '/list', {
    conversation_id: conversationId,
    cursor: cursor || undefined,
    page_size: pageSize,
  })
}

/** 清零会话未读数。只清调用方自己的。 */
export function markRead(conversationId: number): Promise<{ unread_count: number }> {
  return post<{ unread_count: number }>('message', '/read', {
    conversation_id: conversationId,
  })
}

/**
 * 查未读数。
 *
 * 不传 conversation_id 时返回所有会话的未读总数（角标用），
 * per_conversation 里是各会话的未读数。
 */
export function getUnreadCount(conversationId?: number) {
  return get<{ unread_count: number; per_conversation: Record<string, number> }>(
    'message',
    '/unread',
    { conversation_id: conversationId || undefined },
  )
}

/**
 * 聊天直传凭证 —— OSS PostObject 表单。
 *
 * 图片和视频的凭证结构完全一样，只有签发端点不同，
 * 所以用同一个类型（`ImageUploadToken` 是它的别名）。
 */
export interface UploadToken {
  /** OSS 上传地址，POST 到这里。 */
  host: string
  /** 表单字段，原样塞进 FormData。值不能改，改了签名对不上。 */
  fields: Record<string, string>
  /** 完整 object key。 */
  file_key: string
  /** 上传后可访问的地址 —— 把它塞进 SendMessage 的 content。 */
  public_url: string
  /** 过期时间，Unix 秒。 */
  expire_at: number
  /** 允许的最大字节数，0 表示不限。 */
  max_size: number
}

/** 聊天图片直传凭证 —— OSS PostObject 表单。 */
export type ImageUploadToken = UploadToken

/** 聊天视频直传凭证 —— OSS PostObject 表单。 */
export type VideoUploadToken = UploadToken

/**
 * 签发聊天图片直传凭证。
 *
 * ext 是文件后缀，不带点。后缀不在后端白名单内时返 400。
 *
 * 拿到的 public_url 是 SendMessage(type=Image) 的 content ——
 * 后端会校验这个地址是不是本次签发的对象，外链会被拒。
 */
export function getImageUploadToken(ext: string): Promise<ImageUploadToken> {
  return post<ImageUploadToken>('message', '/image/upload_token', { ext })
}

/**
 * 签发聊天视频直传凭证。
 *
 * ext 是文件后缀，不带点（如 "mp4"）。后缀不在后端白名单内时返 400。
 *
 * 拿到的 public_url 是 SendMessage(type=Video) 的 content ——
 * 后端会校验这个地址是不是本次签发的对象，外链会被拒。
 *
 * max_size 是服务端强制的上限（默认 5MB，由后端配置决定）——
 * 上传前拿它做本地校验，省一次注定失败的直传。
 */
export function getVideoUploadToken(ext: string): Promise<VideoUploadToken> {
  return post<VideoUploadToken>('message', '/video/upload_token', { ext })
}

/**
 * 撤回一条消息。
 *
 * messageId 是要撤回的消息 id。只有发送者能撤回自己的消息，
 * 且只能在发送后的一小段时间窗内（后端默认 2 分钟）。
 *
 * 幂等：撤回一条已撤回的消息返已撤回状态而不是报错，
 * 所以网络抖动导致重试是安全的。
 *
 * 返回的是撤回后的消息 —— status 是 Revoked，content 已被后端清空。
 */
export function revokeMessage(messageId: number): Promise<{ message: MessageInfo }> {
  return post<{ message: MessageInfo }>('message', '/revoke', { message_id: messageId })
}

/**
 * 编辑一条消息的正文。
 *
 * messageId 是要编辑的消息 id，content 是新的正文。
 * 只有发送者能编辑自己的消息，只有**文本**消息能编辑
 * （图片 / 表情 / 视频的 content 是 URL 或表情字符，改了就对不上上传凭证），
 * 且只能在时间窗内（后端默认 2 分钟）。已撤回的消息不能编辑。
 *
 * 编辑是覆盖不是追加。返回的是编辑后的消息 —— status 是 Edited。
 */
export function editMessage(messageId: number, content: string): Promise<{ message: MessageInfo }> {
  return post<{ message: MessageInfo }>('message', '/edit', {
    message_id: messageId,
    content,
  })
}

/**
 * 标记一批消息已读。
 *
 * conversationId 是会话 id，upToMessageId 是「读到哪条为止」（含）——
 * 这条及之前的消息都算已读。传 0 表示只更新回执，不定位到具体消息。
 *
 * clearUnread 决定要不要顺手清掉会话级未读角标。不传按 true 处理
 * （后端 proto 里是 optional bool，缺省当 true）。
 *
 * 返回 (新增的回执条数, 清零后的未读数)。
 */
export function markMessagesRead(
  conversationId: number,
  upToMessageId: number,
  clearUnread = true,
): Promise<{ marked_count: number; unread_count: number }> {
  return post<{ marked_count: number; unread_count: number }>('message', '/read_receipts', {
    conversation_id: conversationId,
    up_to_message_id: upToMessageId,
    clear_unread: clearUnread,
  })
}

/** 一条已读回执 —— 谁在什么时候读了这条消息。 */
export interface ReadReceipt {
  /** 读的人 uid。 */
  user_id: string
  /** 读的时间（Unix 秒）。 */
  read_at: number
}

/**
 * 查一条消息的已读回执。
 *
 * conversationId 是会话 id，messageId 是消息 id。
 * 返回读了这条消息的成员列表（uid + 读的时间）和读的人数。
 *
 * 只有会话成员能查 —— 别人不能靠这个端点探测「谁看了这条消息」。
 */
export function getReadReceipts(
  conversationId: number,
  messageId: number,
): Promise<{ receipts: ReadReceipt[]; read_count: number }> {
  return get<{ receipts: ReadReceipt[]; read_count: number }>('message', '/read_receipts', {
    conversation_id: conversationId,
    message_id: messageId,
  })
}
