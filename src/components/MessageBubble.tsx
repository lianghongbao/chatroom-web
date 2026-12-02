/** 消息气泡。 */
import { useRef, useState } from 'react'
import { Avatar } from './Avatar'
import { ImageLightbox } from './ImageLightbox'
import { MessageActions, type MessageActionsHandle } from './MessageActions'
import { ReadReceipts } from './ReadReceipts'
import { VideoBubble } from './VideoBubble'
import type { MessageInfo } from '../api/message'
import { MessageStatus, MessageType } from '../api/message'
import { formatMessageTime } from '../utils/format'
import { evictImage } from '../utils/imageCache'

interface MessageBubbleProps {
  /** 要渲染的消息。 */
  message: MessageInfo
  /** 当前用户 uid，用来判断是不是自己发的。 */
  selfId: string
  /** 头像与昵称只在连续消息的第一条显示。 */
  showHeader: boolean
  /** 乐观气泡 —— 还没落库。 */
  pending?: boolean
  /** 发送者昵称。 */
  nickname?: string
  /** 发送者头像。 */
  avatar?: string
  /** 点头像看对方资料。自己的头像不给点。 */
  onAvatarClick?: () => void
  /** 会话里的对方人数 —— 单聊是 1，群聊是别的成员数。用来显示已读回执。 */
  peerCount?: number
  /** 成员 uid → 昵称，用来把回执里的 uid 显示成昵称。 */
  nicknameOf?: (userId: string) => string
  /**
   * 哪个消息显示已读回执 —— 一般是「最后一条自己发的消息」。
   *
   * 已读回执是「读到第 N 条」的锚点语义，只有最新那条有意义。
   * 别的消息不显示 —— 否则界面上会挂一堆永远拉不到的回执标记。
   */
  receiptMessageId?: number
}

export function MessageBubble({
  message,
  selfId,
  showHeader,
  pending,
  nickname,
  avatar,
  onAvatarClick,
  peerCount = 0,
  nicknameOf,
  receiptMessageId,
}: MessageBubbleProps) {
  const isSelf = message.sender_id === selfId
  const isImage = message.type === MessageType.Image
  const isEmoji = message.type === MessageType.Emoji
  const isVideo = message.type === MessageType.Video
  /*
    媒体还在上传 —— 内容是本地 blob 地址，还没换成 OSS 上的真地址。

    这时候气泡显示的是本地预览，底下转圈说明「还在传」，
    不是「消息还没发出去」。
  */
  const isUploading = pending && message.content.startsWith('blob:')
  // 点图放大。空串表示没打开大图。
  const [preview, setPreview] = useState('')

  // 状态缺失按正常处理 —— 后端 proto 里 status 缺省就是 NORMAL。
  const status = message.status ?? MessageStatus.Normal
  const revoked = status === MessageStatus.Revoked
  const edited = status === MessageStatus.Edited

  /*
    右键菜单的句柄。菜单本身在 MessageActions 里渲染（它要贴着自己那侧的
    按钮），但右键事件发生在整条消息上 —— 这里把坐标转交过去。
  */
  const actionsRef = useRef<MessageActionsHandle>(null)

  // 右键自己的消息 → 直接开菜单。别人的消息不拦，让浏览器出原生菜单。
  const onRowContextMenu = (e: React.MouseEvent) => {
    if (!isSelf || revoked) return
    e.preventDefault()
    actionsRef.current?.openAt(e.clientX, e.clientY)
  }

  return (
    <div
      className={`message-row ${isSelf ? 'is-self' : 'is-peer'}`}
      onContextMenu={onRowContextMenu}
    >
      <div className="message-avatar-slot">
        {showHeader && (
          <Avatar
            /* 自己的头像不给点，但照样显示 —— 「不能点」用 onClick 表达就够了。 */
            src={avatar}
            name={isSelf ? '我' : (nickname ?? '')}
            size={36}
            onClick={isSelf ? undefined : onAvatarClick}
          />
        )}
      </div>

      <div className="message-body">
        {showHeader && !isSelf && (
          <div className="message-sender">{nickname || '未知用户'}</div>
        )}
        <div
          className={`bubble ${isSelf ? 'bubble-self' : 'bubble-peer'} ${pending ? 'is-pending' : ''} ${isEmoji ? 'bubble-emoji' : ''} ${revoked ? 'bubble-revoked' : ''}`}
        >
          {revoked ? (
            /* 撤回的消息内容不再下发 —— 只留一个占位，让对方知道「这里原本有内容」。
               不显示正文，也不显示图片 / 视频。 */
            <span className="bubble-text bubble-revoked-text">消息已撤回</span>
          ) : isImage ? (
            <button
              className="bubble-image-btn"
              onClick={() => setPreview(message.content)}
              title="查看大图"
            >
              {/*
                loading="lazy" —— 视口外的图片先不下载。
                往上翻历史时只有真正滚到的那几张才走网络。

                onError —— 加载失败（404 / 对象被删）时把这条从本地缓存里踢掉。
                跨域图片在 Service Worker 里读不到状态码，
                一次 404 会被当成「成功」缓存下来，之后每次打开都是裂图。

                blob 地址是本地的（上传中的预览），不会 404 —— 别去动缓存。
              */}
              <img
                className="bubble-image"
                src={message.content}
                alt="图片消息"
                loading="lazy"
                decoding="async"
                onError={() => {
                  if (!message.content.startsWith('blob:')) evictImage(message.content)
                }}
              />
              {/*
                上传中 —— 盖一层半透明 + 转圈，表示「图已经在了，还在传」。
                blob 地址是本地文件，不存在加载失败，所以不监听 onError。
              */}
              {isUploading && (
                <span className="bubble-media-uploading">
                  <span className="bubble-media-spinner" />
                </span>
              )}
            </button>
          ) : isEmoji ? (
            <span className="bubble-emoji-text">{message.content}</span>
          ) : isVideo ? (
            /*
              视频用原生 <video> 渲染 —— controls 让用户自己控制播放，
              浏览器对视频的解码和预加载本来就比图片好。

              具体怎么把本地缓存用上，见 VideoBubble 的注释。
            */
            <VideoBubble src={message.content} />
          ) : (
            <span className="bubble-text">{message.content}</span>
          )}
        </div>
        <div className="message-meta">
          {/* 媒体还在传 —— 说「上传中」，不是「发送中」。 */}
          {isUploading && <span className="message-status">上传中</span>}
          {pending && !isUploading && <span className="message-status">发送中</span>}
          {edited && <span className="message-edited">已编辑</span>}
          <span className="message-time">{formatMessageTime(message.created_at)}</span>
        </div>
        {/*
          已读回执 —— 只给自己发的消息显示。
          nicknameOf 兜成空函数：父组件没传昵称查表时不至于炸。
        */}
        <ReadReceipts
          message={message}
          selfId={selfId}
          peerCount={peerCount}
          nicknameOf={nicknameOf ?? (() => '')}
          active={message.id === receiptMessageId}
        />
      </div>

      {/* 自己的消息才给「⋯」菜单。乐观气泡不给 —— 还没落库，撤不了。 */}
      {!pending && <MessageActions ref={actionsRef} message={message} selfId={selfId} />}

      {isImage && !revoked && <ImageLightbox src={preview} onClose={() => setPreview('')} />}
    </div>
  )
}
