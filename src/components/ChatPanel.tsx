/** 聊天主面板 —— 消息列表 + 输入框。 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { MessageBubble } from './MessageBubble'
import { Avatar } from './Avatar'
import { EmojiPicker } from './EmojiPicker'
import { AttachmentButton, AttachmentPanel, EmojiButton, ToolPanelRegion } from './ComposerTools'
import { useMessageStore } from '../stores/message'
import { useAuthStore } from '../stores/auth'
import { useConversationStore } from '../stores/conversation'
import { usePresenceStore } from '../stores/presence'
import { wsClient } from '../api/ws'
import { MessageType, markRead as markReadApi, sendMessage } from '../api/message'
import type { UploadingMedia } from '../utils/mediaUpload'
import type { MessageInfo } from '../api/message'
import type { ConversationInfo } from '../api/conversation'
import { ConversationType } from '../api/conversation'
import { conversationAvatar, conversationTitle, messagePreviewText } from '../utils/conversation'
import { formatDateSeparator, isNewTimeGroup } from '../utils/format'
import { toast } from '../utils/toast'
import { errorMessage } from '../utils/errors'

/**
 * 空列表的共享常量 —— selector 里返回新数组会让 zustand v5 判定状态一直在变，
 * 于是无限重渲染。
 */
const EMPTY_MESSAGES: MessageInfo[] = []

interface ChatPanelProps {
  /** 当前打开的会话。 */
  conversation: ConversationInfo
  /** 点右上角图标打开会话详情。 */
  onOpenDetails: () => void
  /** 点头像看对方资料。传的是被点的人的 uid。 */
  onOpenProfile?: (userId: string) => void
}

export function ChatPanel({ conversation, onOpenDetails, onOpenProfile }: ChatPanelProps) {
  const selfId = useAuthStore((s) => s.user?.id ?? '')
  const messages = useMessageStore((s) => s.byConversation[conversation.id] ?? EMPTY_MESSAGES)
  const pending = useMessageStore((s) => s.pending[conversation.id] ?? EMPTY_MESSAGES)
  const hasMore = useMessageStore((s) => s.hasMore[conversation.id] ?? false)
  const load = useMessageStore((s) => s.load)
  const loadMore = useMessageStore((s) => s.loadMore)
  const addPending = useMessageStore((s) => s.addPending)
  const updatePending = useMessageStore((s) => s.updatePending)
  const removePending = useMessageStore((s) => s.removePending)
  const confirm = useMessageStore((s) => s.confirm)
  const markRead = useMessageStore((s) => s.markRead)
  const clearUnread = useConversationStore((s) => s.clearUnread)
  const setPreview = useConversationStore((s) => s.setPreview)
  const onlineMap = usePresenceStore((s) => s.online)

  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  /*
   * 工具栏面板开合。
   *
   * 只有一个面板能开着 —— 表情和「+」号是两个独立的浮层，同时开会叠在一起。
   * 关闭只由「点外面」触发，不靠鼠标移开 —— 见 ComposerTools 的说明。
   */
  const [openPanel, setOpenPanel] = useState<'emoji' | 'attachment' | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const bottomRef = useRef<HTMLDivElement>(null)
  const [atBottom, setAtBottom] = useState(true)

  /*
    正在上传的媒体 —— File → 那条乐观气泡。

    图片 / 视频走「先出气泡、后台传」：选中文件时先插一条占位气泡，
    直传完成后把气泡里的 blob 地址换成 OSS 真地址，再发消息。

    认同一张图靠 File 对象 —— 两次回调的 previewUrl 不一样
    （一次是 blob，一次是 OSS 地址），但 File 是同一个。
  */
  const uploadingMedia = useRef(new Map<File, { tempId: number; type: MessageType; previewUrl: string }>())

  const title = conversationTitle(conversation, selfId)
  // 单聊里「不是我」的那个成员 —— 在线状态要挂在他身上
  const peerId =
    conversation.type === ConversationType.Single
      ? conversation.member_ids.find((id) => id !== selfId)
      : undefined
  /*
    会话里的对方人数 —— 已读回执的「已读 / 总数」要拿它做分母。
    单聊是 1 个人，群聊是成员数减一（去掉自己）。
  */
  const peerCount = Math.max(0, (conversation.member_ids?.length ?? 0) - 1)

  // 成员昵称/头像按下标查 —— 后端保证三个数组与 member_ids 对齐
  const profileOf = (userId: string) => {
    const index = conversation.member_ids.indexOf(userId)
    if (index < 0) return { nickname: '', avatar: '' }
    // ?? 兜底的是 undefined 本身 —— protojson 会把空的 repeated 字段整个省略，
    // 拿到的不是 [] 而是 undefined，下标读它会抛 TypeError 直接白屏。
    return {
      nickname: conversation.member_nicknames?.[index] ?? '',
      avatar: conversation.member_avatars?.[index] ?? '',
    }
  }

  // uid → 昵称。已读回执里只有 uid，得靠这个显示成昵称。
  const nicknameOf = (userId: string) => profileOf(userId).nickname

  // 切会话：拉历史 + 清未读 + 问网关要成员在线状态
  useEffect(() => {
    load(conversation.id)
    clearUnread(conversation.id)
    wsClient.queryConversationStatus(conversation.id)
  }, [conversation.id, load, clearUnread])

  // 通知后端清零未读。依赖 messages.length：新消息进来时重新标记。
  useEffect(() => {
    const cid = conversation.id
    markReadApi(cid).catch(() => {
      // 未读数清不掉不影响显示
    })
  }, [conversation.id, messages.length])

  /*
    记录已读回执 —— 「读到哪条为止」。

    跟上面的 markReadApi 是两回事：那个只清会话级计数器（角标），
    这个记逐条的回执。依赖最后一条消息 id —— 有新消息进来就把回执推进到那条。
  */
  const lastMessageId = messages.length > 0 ? messages[messages.length - 1].id : 0
  useEffect(() => {
    if (!lastMessageId) return
    markRead(conversation.id, lastMessageId).catch(() => {
      // 回执记不上不影响显示
    })
  }, [conversation.id, lastMessageId, markRead])

  /*
    预取「最后一条自己发的消息」的已读回执。

    回执是「读到第 N 条」的锚点语义 —— 真正有意义的只有最新那条。
  */
  const lastOwnMessageId = useMemo(() => {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].sender_id === selfId) return messages[i].id
    }
    return 0
  }, [messages, selfId])

  const loadReceipts = useMessageStore((s) => s.loadReceipts)
  useEffect(() => {
    if (!lastOwnMessageId) return
    void loadReceipts(conversation.id, lastOwnMessageId)
  }, [conversation.id, lastOwnMessageId, loadReceipts])

  // 收到新消息时滚动到底部
  useLayoutEffect(() => {
    if (atBottom) {
      bottomRef.current?.scrollIntoView({ behavior: 'smooth', block: 'end' })
    }
  }, [messages.length, pending.length, atBottom])

  // 滚动位置判断 —— 用户往上翻历史时不强制拉回底部
  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    setAtBottom(distance < 120)

    // 滚到顶部时加载更早的历史
    if (el.scrollTop < 60 && hasMore) {
      loadMore(conversation.id)
    }
  }

  /** 发一条消息。content 是正文，type 是消息类型。 */
  const dispatchMessage = async (content: string, type: MessageType) => {
    // 先上乐观气泡 —— 网关广播排除发送方，等 ack 才有真实消息落地。
    const tempId = -Date.now()
    addPending(conversation.id, {
      id: tempId,
      conversation_id: conversation.id,
      sender_id: selfId,
      type,
      content,
      created_at: Math.floor(Date.now() / 1000),
    })

    try {
      if (wsClient.status === 'open') {
        // 走 WS：网关转发给 message 服务，落库成功才回 ack。
        // 把 tempId 带上 —— 网关拒了这条消息时回 error 帧，
        // error 帧里没有消息 id，靠这份在途记录才能找到要撤掉的气泡。
        wsClient.sendChat(conversation.id, content, type, tempId)
      } else {
        // WS 没连上就走 HTTP 兜底 —— 响应里直接带落库后的消息
        const res = await sendMessage(conversation.id, content, type)
        wsClient.settleChat(conversation.id)
        removePending(conversation.id, tempId)
        confirm(conversation.id, tempId, res.message)
        setPreview(conversation.id, messagePreviewText(type, content), res.message.created_at)
      }
    } catch (e) {
      removePending(conversation.id, tempId)
      toast(errorMessage(e, '发送失败'), 'error')
      throw e
    }
  }

  const handleSend = async () => {
    const content = draft.trim()
    if (!content || sending) return

    setSending(true)
    setDraft('')

    try {
      await dispatchMessage(content, MessageType.Text)
    } catch {
      // 失败时把内容放回输入框 —— 用户不用重打。
      setDraft(content)
    } finally {
      setSending(false)
    }
  }

  /** 选了一个表情 —— 作为独立的表情消息发出去。 */
  const handleEmoji = async (emoji: string) => {
    if (sending) return
    setSending(true)
    try {
      await dispatchMessage(emoji, MessageType.Emoji)
    } catch {
      // 表情丢了就丢了 —— 不塞回输入框，那会变成一段文字。
    } finally {
      setSending(false)
    }
  }

  /**
   * 媒体上传 —— 先出气泡，后台传。
   *
   * 上传器会回调两次：
   *   1. 刚选中文件 —— 带本地 blob 地址，气泡立刻出现；
   *   2. 直传完成 —— 带 OSS 上的真地址，这时才真正发消息。
   *
   * 两次回调的 previewUrl 不一样（一个是 blob，一个是 OSS 地址），
   * 所以认同一张图靠 **File 对象** —— 它两次都是同一个。
   */
  const handleMedia = async (media: UploadingMedia, type: MessageType) => {
    const entry = uploadingMedia.current.get(media.file)

    // 上传失败 —— previewUrl 是空串。把占位气泡撤掉。
    if (!media.previewUrl) {
      if (entry) {
        removePending(conversation.id, entry.tempId)
        uploadingMedia.current.delete(media.file)
      }
      return
    }

    // 第二阶段：直传完了 —— 把占位气泡换成真地址，然后发消息。
    if (entry) {
      uploadingMedia.current.delete(media.file)
      // blob 地址占着内存，用不上了就释放。
      URL.revokeObjectURL(entry.previewUrl)
      // 占位气泡的内容换成真地址 —— 界面上不用闪一下空白。
      updatePending(conversation.id, entry.tempId, media.previewUrl)
      // 撤掉占位气泡，换成一条正常的乐观气泡（走正常的 ack 流程）。
      removePending(conversation.id, entry.tempId)
      try {
        await dispatchMessage(media.previewUrl, type)
      } catch {
        // 媒体已经传上去了但消息没发出去 —— 只提示，不重试。
      }
      return
    }

    // 第一阶段：刚选中文件 —— 插一条占位气泡，本地预览立刻能看。
    const tempId = -Date.now()
    addPending(conversation.id, {
      id: tempId,
      conversation_id: conversation.id,
      sender_id: selfId,
      type,
      content: media.previewUrl,
      created_at: Math.floor(Date.now() / 1000),
    })
    uploadingMedia.current.set(media.file, { tempId, type, previewUrl: media.previewUrl })
  }

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Enter 发送，Shift+Enter 换行
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      handleSend()
    }
  }

  // 消息按时间分组：同一人 5 分钟内的连续消息合并成一块
  const grouped = useMemo(() => {
    const all = [...messages, ...pending]
    return all.map((message, index) => {
      const prev = index > 0 ? all[index - 1] : null
      const showHeader =
        !prev ||
        prev.sender_id !== message.sender_id ||
        isNewTimeGroup(prev.created_at, message.created_at)
      const showDate = !prev || isNewTimeGroup(prev.created_at, message.created_at)
      return { message, showHeader, showDate }
    })
  }, [messages, pending])

  return (
    <section className="chat-panel">
      <header className="chat-header">
        {/* 群聊的头部是纯展示 —— 改群名和群头像在「群聊信息」面板里。 */}
        {conversation.type === ConversationType.Group ? (
          <>
            <Avatar src={conversation.avatar} name={conversation.name} size={38} />
            <div className="chat-header-info">
              <h2 className="chat-title u-truncate">
                {conversation.name || '未命名群聊'}
              </h2>
              <p className="chat-subtitle">{conversation.member_count} 名成员</p>
            </div>
          </>
        ) : (
          <>
            <Avatar
              src={conversationAvatar(conversation, selfId)}
              name={title}
              size={38}
              online={peerId ? onlineMap[peerId] : undefined}
            />
            <div className="chat-header-info">
              <h2 className="chat-title u-truncate">{title}</h2>
              <p className="chat-subtitle">
                {peerId && onlineMap[peerId] !== undefined
                  ? onlineMap[peerId]
                    ? '在线'
                    : '离线'
                  : '单聊'}
              </p>
            </div>
          </>
        )}
        <button className="icon-btn" onClick={onOpenDetails} title="会话详情">
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 16v-4M12 8h.01" />
          </svg>
        </button>
      </header>

      <div className="message-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="message-list">
          {messages.length === 0 && (
            <div className="list-empty message-empty">
              <p>还没有消息</p>
              <p className="list-empty-hint">发条消息打个招呼吧</p>
            </div>
          )}

          {grouped.map(({ message, showHeader, showDate }) => {
            const profile = profileOf(message.sender_id)
            return (
              <div key={`${message.id}-${message.sender_id}`}>
                {showDate && (
                  <div className="date-separator">{formatDateSeparator(message.created_at)}</div>
                )}
                <MessageBubble
                  message={message}
                  selfId={selfId}
                  showHeader={showHeader}
                  pending={message.id < 0}
                  nickname={profile.nickname}
                  avatar={profile.avatar}
                  onAvatarClick={
                    onOpenProfile ? () => onOpenProfile(message.sender_id) : undefined
                  }
                  peerCount={peerCount}
                  nicknameOf={nicknameOf}
                  receiptMessageId={lastOwnMessageId}
                />
              </div>
            )
          })}
          <div ref={bottomRef} />
        </div>
      </div>

      <footer className="composer">
        {/* 一行：输入框占满剩余宽度，工具按钮和发送键在右边。 */}
        <div className="composer-input-row">
          <textarea
            className="composer-input"
            placeholder="输入消息，Enter 发送，Shift+Enter 换行"
            value={draft}
            rows={1}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={onKeyDown}
          />

          {/* 表情和「+」号并排在输入框右边。
              面板往上浮 —— 浮层要盖住消息列表，不能被输入框裁掉。 */}
          <div className="composer-toolbar">
            {/* 表情。点按钮开 / 关，点外面关。 */}
            <ToolPanelRegion
              open={openPanel === 'emoji'}
              onClose={() => setOpenPanel(null)}
            >
              <EmojiButton
                open={openPanel === 'emoji'}
                onToggle={() => setOpenPanel((v) => (v === 'emoji' ? null : 'emoji'))}
              />
              {openPanel === 'emoji' && (
                <EmojiPicker
                  onSelect={(emoji) => {
                    setOpenPanel(null)
                    void handleEmoji(emoji)
                  }}
                />
              )}
            </ToolPanelRegion>

            {/* 「+」号。同一个时刻只会跟表情面板开一个。 */}
            <ToolPanelRegion
              open={openPanel === 'attachment'}
              onClose={() => setOpenPanel(null)}
            >
              <AttachmentButton
                open={openPanel === 'attachment'}
                onToggle={() => setOpenPanel((v) => (v === 'attachment' ? null : 'attachment'))}
              />
              {openPanel === 'attachment' && (
                <AttachmentPanel
                  onImage={(m) => handleMedia(m, MessageType.Image)}
                  onVideo={(m) => handleMedia(m, MessageType.Video)}
                />
              )}
            </ToolPanelRegion>
          </div>

          {/* 发送键在输入框右边，跟工具按钮并排。 */}
          <button
            className="composer-send"
            onClick={handleSend}
            disabled={!draft.trim() || sending}
            title="发送"
            aria-label="发送"
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="m22 2-7 20-4-9-9-4Z" />
              <path d="M22 2 11 13" />
            </svg>
          </button>
        </div>
      </footer>
    </section>
  )
}
