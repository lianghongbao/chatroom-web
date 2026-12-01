/**
 * 消息操作 —— 撤回 / 编辑。
 *
 * 两层入口：
 *   - 「⋯」按钮平时隐藏，鼠标移到消息行上才淡入（触屏靠它）。
 *   - 桌面端右键消息直接弹菜单，落在光标旁边。
 */
import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { MessageInfo } from '../api/message'
import { MessageStatus, MessageType } from '../api/message'
import { useMessageStore } from '../stores/message'
import { toast } from '../utils/toast'
import { errorMessage } from '../utils/errors'

interface MessageActionsProps {
  /** 要操作的消息。 */
  message: MessageInfo
  /** 当前用户 uid —— 用来判断是不是自己发的。 */
  selfId: string
}

/**
 * 暴露给父组件的命令。
 *
 * 菜单在 MessageActions 里渲染，但右键事件发生在消息行上（MessageBubble），
 * 父组件拿这个句柄把坐标转交过来。
 */
export interface MessageActionsHandle {
  /** 在指定坐标处打开菜单。 */
  openAt: (x: number, y: number) => void
}

export const MessageActions = forwardRef<MessageActionsHandle, MessageActionsProps>(
  function MessageActions({ message, selfId }, ref) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const [busy, setBusy] = useState(false)
  /** 菜单的落点 —— 跟着鼠标走，右键时弹在光标旁边。 */
  const [anchor, setAnchor] = useState<{ x: number; y: number; mode: 'pointer' | 'button' } | null>(null)

  const revoke = useMessageStore((s) => s.revoke)
  const edit = useMessageStore((s) => s.edit)
  const regionRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const isSelf = message.sender_id === selfId
  const status = message.status ?? MessageStatus.Normal
  const revoked = status === MessageStatus.Revoked
  // 只有文本消息能编辑 —— 图片 / 表情 / 视频的正文是 URL 或表情字符。
  const editable = message.type === MessageType.Text && !revoked

  const closeMenu = () => {
    setMenuOpen(false)
    setAnchor(null)
  }

  /*
    「点外面关」用 document 上的 pointerdown 判定 —— 不用 mouseleave：
    鼠标移开就关的话，光标从按钮移到菜单的途中（两者之间有缝）菜单就没了，
    菜单项根本点不中。这跟 ComposerTools 的 ToolPanelRegion 是同一个范式。
  */
  useEffect(() => {
    if (!menuOpen) return
    const handlePointerDown = (e: PointerEvent) => {
      const region = regionRef.current
      const menu = menuRef.current
      // 点在入口或菜单里 —— 不关。
      if (e.target instanceof Node && (region?.contains(e.target) || menu?.contains(e.target))) return
      closeMenu()
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
  }, [menuOpen])

  // 菜单开着时按 Esc 关掉。
  useEffect(() => {
    if (!menuOpen) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') closeMenu()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [menuOpen])

  // 进编辑态就把光标放进输入框，并全选原内容（直接改比从头敲方便）。
  useEffect(() => {
    if (!editing) return
    const el = inputRef.current
    if (!el) return
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }, [editing])

  // 撤回。幂等 —— 后端对已撤回的消息返已撤回状态而不是报错。
  const handleRevoke = async () => {
    closeMenu()
    setBusy(true)
    try {
      await revoke(message.conversation_id, message.id)
    } catch (e) {
      toast(errorMessage(e, '撤回失败'), 'error')
    } finally {
      setBusy(false)
    }
  }

  // 进编辑态。
  const startEdit = () => {
    closeMenu()
    setDraft(message.content)
    setEditing(true)
  }

  // 提交编辑。内容没变就直接退出 —— 没必要白跑一趟后端。
  const submitEdit = async () => {
    const content = draft.trim()
    if (!content) {
      toast('消息内容不能为空', 'error')
      return
    }
    if (content === message.content) {
      setEditing(false)
      return
    }
    setBusy(true)
    try {
      await edit(message.conversation_id, message.id, content)
      setEditing(false)
    } catch (e) {
      toast(errorMessage(e, '编辑失败'), 'error')
    } finally {
      setBusy(false)
    }
  }

  // 取消编辑。内容改回原文。
  const cancelEdit = () => {
    setDraft(message.content)
    setEditing(false)
  }

  const onEditKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void submitEdit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancelEdit()
    }
  }

  // 父组件（消息行）右键时调它 —— 菜单落在光标旁边。
  useImperativeHandle(ref, () => ({
    openAt: (x: number, y: number) => {
      setAnchor({ x, y, mode: 'pointer' })
      setMenuOpen(true)
    },
  }))

  // 已撤回的消息没有菜单 —— 内容都没了，没什么可撤回 / 可编辑的。
  if (!isSelf || revoked) return null

  if (editing) {
    return (
      <div className="message-edit-box">
        <textarea
          ref={inputRef}
          className="message-edit-input"
          value={draft}
          rows={1}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onEditKeyDown}
          placeholder="修改消息内容"
        />
        <div className="message-edit-actions">
          <button className="btn btn-ghost btn-sm" onClick={cancelEdit} disabled={busy}>
            取消
          </button>
          <button className="btn btn-primary btn-sm" onClick={submitEdit} disabled={busy}>
            {busy ? '发送中' : '发送'}
          </button>
        </div>
      </div>
    )
  }

  // 右键气泡直接开菜单 —— 桌面端的正规交互。
  const openAtPointer = (e: React.MouseEvent) => {
    e.preventDefault()
    e.stopPropagation()
    setAnchor({ x: e.clientX, y: e.clientY, mode: 'pointer' })
    setMenuOpen(true)
  }

  /*
    点「⋯」按钮开菜单 —— 菜单挂在 body 上（portal），没法用 CSS 的
    right: calc(100% + 6px) 贴按钮，所以这里自己算坐标：
    落在按钮**左边**，垂直居中对齐按钮。

    自己的消息在右侧，菜单往左开。
  */
  const openBesideButton = () => {
    const btn = regionRef.current?.querySelector('.message-more-btn')
    if (!(btn instanceof HTMLElement)) {
      setAnchor(null)
      setMenuOpen(true)
      return
    }
    const r = btn.getBoundingClientRect()
    setAnchor({ x: r.left, y: r.top + r.height / 2, mode: 'button' })
    setMenuOpen(true)
  }

  return (
    <>
      <div className="message-actions-region" ref={regionRef}>
        <button
          className={`message-more-btn ${menuOpen ? 'is-active' : ''}`}
          onClick={() => {
            if (menuOpen) {
              closeMenu()
              return
            }
            openBesideButton()
          }}
          onContextMenu={openAtPointer}
          title="更多操作"
          aria-label="更多操作"
          aria-expanded={menuOpen}
          aria-haspopup="menu"
          disabled={busy}
        >
          <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="12" cy="5" r="1.6" />
            <circle cx="12" cy="12" r="1.6" />
            <circle cx="12" cy="19" r="1.6" />
          </svg>
        </button>
      </div>

      {menuOpen && (
        <MenuPortal anchor={anchor} menuRef={menuRef}>
          {editable && (
            <button className="message-action-item" role="menuitem" onClick={startEdit}>
              编辑
            </button>
          )}
          <button className="message-action-item is-danger" role="menuitem" onClick={handleRevoke}>
            撤回
          </button>
        </MenuPortal>
      )}
    </>
  )
  },
)

/**
 * 菜单浮层 —— 挂到 document.body 上。
 *
 * 为什么用 portal：消息列表在 .message-scroll 里，那个容器 overflow-y: auto。
 * 菜单在里面会被滚动容器裁掉（贴着视口边缘时尤其明显），
 * 而且 position: fixed 也会被有 transform 的祖先改成相对定位。
 * 挂到 body 上就没有这些麻烦。
 *
 * 落点两种，anchor.mode 区分：
 * - pointer —— 跟着光标（右键打开），夹在视口内。
 * - button —— 贴在「⋯」按钮左边、垂直居中（点按钮打开）。
 */
function MenuPortal({
  anchor,
  menuRef,
  children,
}: {
  anchor: { x: number; y: number; mode: 'pointer' | 'button' } | null
  menuRef: React.RefObject<HTMLDivElement | null>
  children: React.ReactNode
}) {
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null)

  useEffect(() => {
    if (!anchor) {
      setPos(null)
      return
    }
    // 菜单尺寸要等渲染出来才知道 —— 先按估算值夹，渲染后再按实际值夹一次。
    const el = menuRef.current
    const w = el?.offsetWidth ?? 96
    const h = el?.offsetHeight ?? 80
    const pad = 8
    let left = anchor.x
    let top = anchor.y
    if (anchor.mode === 'button') {
      // 按钮左边、垂直居中。
      left = anchor.x - w - 6
      top = anchor.y - h / 2
    }
    if (left < pad) left = pad
    if (top + h + pad > window.innerHeight) top = window.innerHeight - h - pad
    if (top < pad) top = pad
    setPos({ left, top })
  }, [anchor, menuRef])

  // 渲染一帧后再按实际尺寸校正一次 —— 第一次 effect 时菜单还没量过。
  useEffect(() => {
    if (!anchor) return
    const el = menuRef.current
    if (!el) return
    const w = el.offsetWidth
    const h = el.offsetHeight
    if (!w || !h) return
    setPos((prev) => {
      if (!prev) return prev
      const pad = 8
      let left = prev.left
      let top = prev.top
      if (anchor.mode === 'button') {
        left = anchor.x - w - 6
        top = anchor.y - h / 2
      }
      if (left < pad) left = pad
      if (top + h + pad > window.innerHeight) top = window.innerHeight - h - pad
      if (top < pad) top = pad
      return left === prev.left && top === prev.top ? prev : { left, top }
    })
  }, [anchor, menuRef])

  return createPortal(
    <div
      ref={menuRef}
      className="message-action-menu"
      role="menu"
      style={pos ? { left: pos.left, top: pos.top } : undefined}
    >
      {children}
    </div>,
    document.body,
  )
}
