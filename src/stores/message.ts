/** 消息 store —— 历史消息 + WS 实时消息合并。 */
import { create } from 'zustand'
import * as messageApi from '../api/message'
import type { MessageInfo, ReadReceipt } from '../api/message'
import { MessageStatus, MessageType } from '../api/message'
import { wsClient } from '../api/ws'
import type { AckData, ErrorData, MessageData } from '../api/ws'
import { useConversationStore } from './conversation'
import { messagePreviewText } from '../utils/conversation'
import { toast } from '../utils/toast'

interface MessageState {
  /** 按会话 id 存消息列表，旧的在前。 */
  byConversation: Record<number, MessageInfo[]>
  loading: Record<number, boolean>
  hasMore: Record<number, boolean>
  cursor: Record<number, number>
  /** 发送中的消息（乐观气泡）。 */
  pending: Record<number, MessageInfo[]>
  /**
   * 各消息的已读回执，key 是消息 id。
   *
   * 消息 id 跨会话唯一 —— 后端消息 id 是全局自增的，不用按会话分层。
   */
  receipts: Record<number, { list: ReadReceipt[]; count: number }>

  /** 拉第一页历史消息。 */
  load: (conversationId: number) => Promise<void>
  /** 按游标拉更早的历史消息。 */
  loadMore: (conversationId: number) => Promise<void>
  /** WS 推来一条新消息。 */
  receive: (data: MessageData) => void
  /** 加一条乐观气泡，message.id 用负数当临时 id。 */
  addPending: (conversationId: number, message: MessageInfo) => void
  /**
   * 改一条乐观气泡的正文。
   *
   * 图片 / 视频上传走的是「先出气泡、后台传」：
   * 气泡里先放本地 blob 地址（立刻能看），传完了换成 OSS 上的真地址。
   */
  updatePending: (conversationId: number, messageId: number, content: string) => void
  /** 撤掉一条乐观气泡。 */
  removePending: (conversationId: number, messageId: number) => void
  /** ack 到了 —— 把乐观气泡换成真消息。 */
  settleAck: (conversationId: number, messageId: number, createdAt: number) => void
  /** HTTP 兜底路径 —— 响应里直接带落库后的消息。 */
  confirm: (conversationId: number, messageId: number, confirmed: MessageInfo) => void
  /** 撤回一条消息。 */
  revoke: (conversationId: number, messageId: number) => Promise<void>
  /** 编辑一条消息的正文。 */
  edit: (conversationId: number, messageId: number, content: string) => Promise<void>
  /** 标记消息已读（记回执 + 清未读）。 */
  markRead: (conversationId: number, upToMessageId: number) => Promise<void>
  /** 拉一条消息的已读回执。 */
  loadReceipts: (conversationId: number, messageId: number) => Promise<void>
  /** 清空整个 store。 */
  reset: () => void
}

/**
 * 消息按 id 去重。WS 推送和历史拉取可能拿到同一条。
 *
 * 状态已变更的那份优先 —— 撤回 / 编辑过的消息要是被一份「正常」状态的
 * 历史消息覆盖，界面上会看到刚撤回的消息又变回原样。
 */
function dedupe(messages: MessageInfo[]): MessageInfo[] {
  const byId = new Map<number, MessageInfo>()
  for (const m of messages) {
    const exists = byId.get(m.id)
    if (!exists || isStateNewer(m, exists)) {
      byId.set(m.id, m)
    }
  }
  return [...byId.values()].sort((a, b) => a.id - b.id)
}

/**
 * a 的状态变更是不是比 b 新。
 *
 * 撤回优先于编辑优先于正常 —— 先编辑后撤回的消息同时带 edited_at，
 * 但那时的最终状态是撤回。
 */
function isStateNewer(a: MessageInfo, b: MessageInfo): boolean {
  const rank = (m: MessageInfo) => {
    const status = m.status ?? MessageStatus.Normal
    if (status === MessageStatus.Revoked) return 3
    if (status === MessageStatus.Edited) return 2
    return 1
  }
  return rank(a) > rank(b)
}

export const useMessageStore = create<MessageState>((set, get) => ({
  byConversation: {},
  loading: {},
  hasMore: {},
  cursor: {},
  pending: {},
  receipts: {},

  async load(conversationId) {
    set((s) => ({ loading: { ...s.loading, [conversationId]: true } }))
    try {
      const res = await messageApi.listMessages(conversationId, undefined, 30)
      const existing = get().byConversation[conversationId] ?? []
      set((s) => ({
        byConversation: {
          ...s.byConversation,
          [conversationId]: dedupe([...res.messages ?? [], ...existing]),
        },
        hasMore: { ...s.hasMore, [conversationId]: !!res.next_cursor },
        cursor: { ...s.cursor, [conversationId]: res.next_cursor },
        loading: { ...s.loading, [conversationId]: false },
      }))
    } catch {
      set((s) => ({ loading: { ...s.loading, [conversationId]: false } }))
    }
  },

  async loadMore(conversationId) {
    const { cursor, hasMore, loading } = get()
    if (!hasMore[conversationId] || loading[conversationId]) return
    set((s) => ({ loading: { ...s.loading, [conversationId]: true } }))
    try {
      const res = await messageApi.listMessages(conversationId, cursor[conversationId], 30)
      const existing = get().byConversation[conversationId] ?? []
      set((s) => ({
        byConversation: {
          ...s.byConversation,
          [conversationId]: dedupe([...(res.messages ?? []), ...existing]),
        },
        hasMore: { ...s.hasMore, [conversationId]: !!res.next_cursor },
        cursor: { ...s.cursor, [conversationId]: res.next_cursor },
        loading: { ...s.loading, [conversationId]: false },
      }))
    } catch {
      set((s) => ({ loading: { ...s.loading, [conversationId]: false } }))
    }
  },

  /**
   * WS 推来一条消息。
   *
   * 撤回和编辑**复用同一个 message 帧** —— 后端广播时带 status，
   * 客户端按 message_id 找到本地那条消息改状态，而不是插一条新消息
   * （插新消息的话列表里会出现两条一样的）。
   *
   * 状态缺失按正常处理 —— 网关对老消息可能不带 status。
   */
  receive(data) {
    const cid = data.conversation_id
    const status = (data.status ?? MessageStatus.Normal) as MessageStatus
    const message: MessageInfo = {
      id: data.message_id,
      conversation_id: cid,
      sender_id: data.sender_id,
      // WS 帧里的 msg_type 是裸数字，这里转成枚举类型
      type: data.msg_type as MessageType,
      content: data.content,
      created_at: data.created_at,
      status,
      revoked_at: data.revoked_at,
      edited_at: data.edited_at,
    }
    set((s) => {
      const list = s.byConversation[cid] ?? []
      const index = list.findIndex((m) => m.id === message.id)
      if (index >= 0) {
        // 本地已有这条消息 —— 状态变了就就地更新。内容以帧里的为准：
        // 编辑后广播的是新正文。
        const next = [...list]
        next[index] = { ...next[index], ...message }
        return {
          byConversation: {
            ...s.byConversation,
            [cid]: next,
          },
        }
      }
      return {
        byConversation: {
          ...s.byConversation,
          [cid]: [...list, message],
        },
      }
    })
  },

  addPending(conversationId, message) {
    set((s) => ({
      pending: {
        ...s.pending,
        [conversationId]: [...(s.pending[conversationId] ?? []), message],
      },
    }))
  },

  updatePending(conversationId, messageId, content) {
    set((s) => ({
      pending: {
        ...s.pending,
        [conversationId]: (s.pending[conversationId] ?? []).map((m) =>
          m.id === messageId ? { ...m, content } : m,
        ),
      },
    }))
  },

  removePending(conversationId, messageId) {
    set((s) => ({
      pending: {
        ...s.pending,
        [conversationId]: (s.pending[conversationId] ?? []).filter(
          (m) => m.id !== messageId,
        ),
      },
    }))
  },

  /**
   * ack 到了 —— 把对应的乐观气泡换成真消息。
   *
   * 网关广播排除发送方，自己发的消息收不到 message 帧，所以「谁发的」得靠
   * 乐观气泡自己记着 —— ack 里没有 sender_id。
   * 取最老的那条乐观气泡：网关按连接顺序处理 chat 帧，ack 也按发送顺序回来，
   * 所以先到的 ack 对应先发的那条。
   */
  settleAck(conversationId, messageId, createdAt) {
    // 先找到对应的乐观气泡 —— set 的回调里拿不到外层的值
    const match = (get().pending[conversationId] ?? []).find((m) => m.id < 0)
    if (!match) return

    set((s) => {
      const list = s.pending[conversationId] ?? []
      const confirmed: MessageInfo = {
        id: messageId,
        conversation_id: conversationId,
        sender_id: match.sender_id,
        type: match.type,
        content: match.content,
        created_at: createdAt,
        status: match.status ?? MessageStatus.Normal,
        revoked_at: match.revoked_at,
        edited_at: match.edited_at,
      }
      const existing = s.byConversation[conversationId] ?? []
      return {
        byConversation: {
          ...s.byConversation,
          [conversationId]: dedupe([...existing, confirmed]),
        },
        pending: {
          ...s.pending,
          [conversationId]: list.filter((m) => m.id !== match.id),
        },
      }
    })
    // 同步会话列表摘要 —— 自己发的消息收不到 message 帧，只能在这里更新
    useConversationStore
      .getState()
      .setPreview(conversationId, messagePreviewText(match.type, match.content), createdAt)
    // 推进断线补消息的游标 —— 自己发的消息也要计入，否则重连时 resume 会拿旧游标，
    // 把自己发过的消息再补一遍。
    wsClient.trackForResume(conversationId, messageId)
  },

  /**
   * HTTP 兜底路径：响应里直接带落库后的消息，直接替换乐观气泡。
   *
   * messageId 是乐观气泡的临时 id（负数），confirmed 是落库后的消息。
   */
  confirm(conversationId, messageId, confirmed) {
    set((s) => {
      const list = s.byConversation[conversationId] ?? []
      const without = list.filter((m) => m.id !== confirmed.id)
      return {
        byConversation: {
          ...s.byConversation,
          [conversationId]: dedupe([...without, confirmed]),
        },
        pending: {
          ...s.pending,
          [conversationId]: (s.pending[conversationId] ?? []).filter(
            (m) => m.id !== messageId,
          ),
        },
      }
    })
  },

  /**
   * 撤回一条消息。
   *
   * 撤回后消息**仍在库里**，只是内容被清空、状态改成 REVOKED ——
   * 「这条消息存在过，但已被撤回」这个事实要保留。
   *
   * 网关广播排除发送方，自己撤回的消息收不到 message 帧 ——
   * 所以这里用接口返回的消息就地更新本地那条。
   */
  async revoke(conversationId, messageId) {
    const res = await messageApi.revokeMessage(messageId)
    const updated = res.message
    if (!updated) return
    let isLast = false
    set((s) => {
      const list = s.byConversation[conversationId] ?? []
      const index = list.findIndex((m) => m.id === updated.id)
      if (index < 0) return s
      isLast = index === list.length - 1
      const next = [...list]
      next[index] = { ...next[index], ...updated }
      return {
        byConversation: {
          ...s.byConversation,
          [conversationId]: next,
        },
      }
    })
    /*
      会话列表的摘要也得跟着变 —— 撤回后内容没了。
      只有这条是**最后一条**时才动摘要：撤的是中间某条的话，
      摘要（最后一条消息的预览）根本不受影响。
    */
    if (isLast) {
      useConversationStore
        .getState()
        .setPreview(conversationId, '[消息已撤回]', updated.created_at)
    }
  },

  /**
   * 编辑一条消息的正文。
   *
   * 编辑是覆盖不是追加。跟撤回一样，自己编辑的消息收不到 WS 帧，
   * 用接口返回的消息就地更新本地那条。
   */
  async edit(conversationId, messageId, content) {
    const res = await messageApi.editMessage(messageId, content)
    const updated = res.message
    if (!updated) return
    let isLast = false
    set((s) => {
      const list = s.byConversation[conversationId] ?? []
      const index = list.findIndex((m) => m.id === updated.id)
      if (index < 0) return s
      isLast = index === list.length - 1
      const next = [...list]
      next[index] = { ...next[index], ...updated }
      return {
        byConversation: {
          ...s.byConversation,
          [conversationId]: next,
        },
      }
    })
    // 摘要跟着更新 —— 别人在会话列表里看到的是新正文。同样只动最后一条的摘要。
    if (isLast) {
      useConversationStore
        .getState()
        .setPreview(
          conversationId,
          messagePreviewText(updated.type, updated.content),
          updated.created_at,
        )
    }
  },

  /**
   * 标记消息已读 —— 记回执 + 清未读角标。
   *
   * upToMessageId 是「读到哪条为止」（含）。传 0 表示只清未读不记回执。
   */
  async markRead(conversationId, upToMessageId) {
    await messageApi.markMessagesRead(conversationId, upToMessageId, true)
    // 未读角标清掉 —— 本地也清一下，不用等下一次拉。
    useConversationStore.getState().clearUnread(conversationId)
  },

  /**
   * 拉一条消息的已读回执。
   *
   * 拉不到不影响显示 —— 回执只是锦上添花。
   */
  async loadReceipts(conversationId, messageId) {
    try {
      const res = await messageApi.getReadReceipts(conversationId, messageId)
      set((s) => ({
        receipts: {
          ...s.receipts,
          [messageId]: {
            // protojson 会把空 repeated 整个省略 —— 拿到的可能是 undefined，
            // 下标读它会抛 TypeError 直接白屏，所以兜成 []。
            list: res.receipts ?? [],
            count: res.read_count ?? 0,
          },
        },
      }))
    } catch {
      // 回执拉不到不影响消息本身
    }
  },

  reset() {
    set({
      byConversation: {},
      loading: {},
      hasMore: {},
      cursor: {},
      pending: {},
      receipts: {},
    })
  },
}))

/**
 * 订阅 WS 消息帧，把推来的消息塞进 store。
 *
 * 同时把最后一条消息 id 记到 wsClient 上 —— 断线重连时用它发 resume 帧补消息。
 */
export function attachMessageStream(): () => void {
  return wsClient.onFrame((frame) => {
    if (frame.type === 'message') {
      const data = frame.data as MessageData
      useMessageStore.getState().receive(data)
      wsClient.trackForResume(data.conversation_id, data.message_id)
      /*
        同步更新会话列表里的摘要。撤回 / 编辑**复用同一个 message 帧**，
        所以这条帧可能是状态变更而非新消息 —— 这时摘要要跟着变
        （撤回后显示「[消息已撤回]」，编辑后显示新正文），否则列表里留着旧内容。
      */
      const status = data.status ?? MessageStatus.Normal
      // 只有这条是**最后一条**时才动摘要 —— 撤的是中间某条的话，
      // 摘要（最后一条消息的预览）不受影响。
      const list = useMessageStore.getState().byConversation[data.conversation_id] ?? []
      const isLast = list.length > 0 && list[list.length - 1].id === data.message_id
      if (isLast) {
        const preview =
          status === MessageStatus.Revoked
            ? '[消息已撤回]'
            : messagePreviewText(data.msg_type as MessageType, data.content)
        useConversationStore
          .getState()
          .setPreview(data.conversation_id, preview, data.created_at)
      }
    } else if (frame.type === 'ack') {
      // 网关广播时排除发送方（见 ws-gateway 的 BroadcastToMembers），
      // 所以自己发的消息收不到 message 帧 —— ack 是自己这条消息落地的唯一信号。
      const data = frame.data as AckData
      wsClient.settleChat(data.conversation_id)
      useMessageStore.getState().settleAck(data.conversation_id, data.message_id, data.created_at)
    } else if (frame.type === 'error') {
      // 网关拒了这条消息（后端校验没过，比如表情不合法、图片地址非法）。
      // 走 WS 发送时 sendChat 是同步返回的、不抛异常，本地没法知道失败，
      // 气泡会一直挂在「发送中」—— 这里把它撤掉。
      const data = frame.data as ErrorData
      const inflight = wsClient.takeInflightChat()
      if (inflight) {
        useMessageStore.getState().removePending(inflight.conversationId, inflight.tempId)
      }
      toast(data.message || '发送失败', 'error')
    }
  })
}
