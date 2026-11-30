/** 输入区工具栏 —— 表情 / 图片 / 视频的入口。 */
import { useEffect, useRef } from 'react'
import { ImageUploader } from './ImageUploader'
import { VideoUploader } from './VideoUploader'

/**
 * 工具栏面板的宿主。
 *
 * 行为跟微信 / QQ 一致：
 *
 * - 点按钮开，点同一个按钮关（切换）。
 * - 面板开着的时候，光标在面板和按钮之间来回移动**不会**关面板 ——
 *   关闭只由「点外面」触发，不靠鼠标移开。所以光标停在面板上能选表情。
 * - 面板打开时，点面板外面（含工具栏空白处、消息列表）就关。
 *
 * 「点外面关闭」用 document 上的 pointerdown 判定 —— 不用 mouseleave：
 * 鼠标移开就关的话，光标从按钮移到面板的途中（两者之间有缝）面板就没了，
 * 表情根本选不中。
 *
 * 面板和按钮在 DOM 上是父子关系（面板在按钮的容器里），
 * 所以「点外面」只要判断事件目标不在容器内就行。
 */
export function ToolPanelRegion({
  open,
  onClose,
  children,
}: {
  /** 面板是否打开。 */
  open: boolean
  /** 点面板外面时调用。 */
  onClose: () => void
  /** 面板内容。 */
  children: React.ReactNode
}) {
  const regionRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    const handlePointerDown = (e: PointerEvent) => {
      const region = regionRef.current
      if (!region) return
      // 点在容器内（按钮或面板）不算「外面」。
      if (e.target instanceof Node && region.contains(e.target)) return
      onClose()
    }
    // capture 阶段：先于元素的 onClick 跑。
    // 点按钮时事件也要被这里看到 —— 但按钮在容器内，判定为「里面」，不关。
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [open, onClose])

  return (
    <div className="composer-tool-region" ref={regionRef}>
      {children}
    </div>
  )
}

/**
 * 表情按钮。
 *
 * 点它切换表情面板的开合。面板开着的时候按钮保持高亮，
 * 跟微信一样 —— 一眼能看出面板是自己在开着的。
 */
export function EmojiButton({
  open,
  onToggle,
}: {
  /** 表情面板是否打开。 */
  open: boolean
  /** 点按钮时调用，切换开合。 */
  onToggle: () => void
}) {
  return (
    <button
      className={`composer-icon-btn ${open ? 'is-active' : ''}`}
      onClick={onToggle}
      title="表情"
      aria-label="表情"
      aria-expanded={open}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <circle cx="12" cy="12" r="9" />
        <path d="M8.5 14.5s1.2 1.8 3.5 1.8s3.5-1.8 3.5-1.8" />
        <path d="M9 9.5h.01M15 9.5h.01" />
      </svg>
    </button>
  )
}

/**
 * 「+」号按钮。
 *
 * 跟表情按钮一样：点开点关，面板开着时按钮高亮。
 */
export function AttachmentButton({
  open,
  onToggle,
}: {
  /** 附件面板是否打开。 */
  open: boolean
  /** 点按钮时调用，切换开合。 */
  onToggle: () => void
}) {
  return (
    <button
      className={`composer-icon-btn ${open ? 'is-active' : ''}`}
      onClick={onToggle}
      title="更多"
      aria-label="更多"
      aria-expanded={open}
    >
      <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 5v14M5 12h14" />
      </svg>
    </button>
  )
}

/**
 * 「+」号面板 —— 图片、视频等附件入口。
 *
 * 微信和 Telegram 都把附件收进一个加号面板：工具栏横向空间有限，
 * 附件类型会一直加（图片、视频、文件、语音、位置…），平铺迟早放不下。
 * 收进面板后工具栏永远只有两三个按钮，输入区宽度不会被吃掉。
 */
export function AttachmentPanel({
  onImage,
  onVideo,
}: {
  /** 图片传完。 */
  onImage: (url: string) => void
  /** 视频传完。 */
  onVideo: (url: string) => void
}) {
  return (
    <div className="composer-attachment-panel">
      <ImageUploader onUploaded={onImage} variant="panel" />
      <VideoUploader onUploaded={onVideo} variant="panel" />
    </div>
  )
}
