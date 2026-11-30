/** 消息气泡。 */
import { useState } from 'react'
import { Avatar } from './Avatar'
import { ImageLightbox } from './ImageLightbox'
import type { MessageInfo } from '../api/message'
import { MessageType } from '../api/message'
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
}

export function MessageBubble({
  message,
  selfId,
  showHeader,
  pending,
  nickname,
  avatar,
  onAvatarClick,
}: MessageBubbleProps) {
  const isSelf = message.sender_id === selfId
  const isImage = message.type === MessageType.Image
  const isEmoji = message.type === MessageType.Emoji
  const isVideo = message.type === MessageType.Video
  // 点图放大。空串表示没打开大图。
  const [preview, setPreview] = useState('')

  return (
    <div className={`message-row ${isSelf ? 'is-self' : 'is-peer'}`}>
      <div className="message-avatar-slot">
        {showHeader && (
          <Avatar
            src={isSelf ? undefined : avatar}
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
          className={`bubble ${isSelf ? 'bubble-self' : 'bubble-peer'} ${pending ? 'is-pending' : ''} ${isEmoji ? 'bubble-emoji' : ''}`}
        >
          {isImage ? (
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
              */}
              <img
                className="bubble-image"
                src={message.content}
                alt="图片消息"
                loading="lazy"
                decoding="async"
                onError={() => evictImage(message.content)}
              />
            </button>
          ) : isEmoji ? (
            <span className="bubble-emoji-text">{message.content}</span>
          ) : isVideo ? (
            /*
              视频用原生 <video> 渲染 —— controls 让用户自己控制播放，
              浏览器对视频的解码和预加载本来就比图片好。

              preload="metadata" 而不是 "auto"：只拉文件头（时长、分辨率），
              不拉整个视频。会话列表里一屏几十个视频，全量预加载能把带宽打满。

              playsInline —— iOS Safari 默认会强制全屏播放视频，
              加了这个才是内联播放。

              不给 key：乐观气泡和真实消息用的是同一个 URL，
              React 会复用同一个 <video> 元素。
            */
            <video
              className="bubble-video"
              src={message.content}
              controls
              preload="metadata"
              playsInline
            />
          ) : (
            <span className="bubble-text">{message.content}</span>
          )}
        </div>
        <div className="message-meta">
          {pending && <span className="message-status">发送中</span>}
          <span className="message-time">{formatMessageTime(message.created_at)}</span>
        </div>
      </div>
      {isImage && <ImageLightbox src={preview} onClose={() => setPreview('')} />}
    </div>
  )
}
