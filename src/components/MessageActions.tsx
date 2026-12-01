/** 消息操作 —— 自己的消息右上角的「⋯」菜单 + 原地编辑框。 */
import { useEffect, useRef, useState } from 'react'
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

export function MessageActions({ message, selfId }: MessageActionsProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(message.content)
  const [busy, setBusy] = useState(false)

  const revoke = useMessageStore((s) => s.revoke)
  const edit = useMessageStore((s) => s.edit)
  const regionRef = useRef<HTMLDivElement>(null)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  const isSelf = message.sender_id === selfId
  const status = message.status ?? MessageStatus.Normal
  const revoked = status === MessageStatus.Revoked
  // 只有文本消息能编辑 —— 图片 / 表情 / 视频的正文是 URL 或表情字符。
  const editable = message.type === MessageType.Text && !revoked

  /*
    「点外面关」用 document 上的 pointerdown 判定 —— 不用 mouseleave：
    鼠标移开就关的话，光标从按钮移到菜单的途中（两者之间有缝）菜单就没了，
    菜单项根本点不中。这跟 ComposerTools 的 ToolPanelRegion 是同一个范式。
  */
  useEffect(() => {
    if (!menuOpen) return
    const handlePointerDown = (e: PointerEvent) => {
      const region = regionRef.current
      if (!region) return
      if (e.target instanceof Node && region.contains(e.target)) return
      setMenuOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown, true)
    return () => document.removeEventListener('pointerdown', handlePointerDown, true)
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
    setMenuOpen(false)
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
    setMenuOpen(false)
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
    // Enter 提交，Shift+Enter 换行 —— 跟主输入框一致。
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault()
      void submitEdit()
    } else if (e.key === 'Escape') {
      e.preventDefault()
      cancelEdit()
    }
  }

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

  return (
    <div className="message-actions-region" ref={regionRef}>
      <button
        className={`message-more-btn ${menuOpen ? 'is-active' : ''}`}
        onClick={() => setMenuOpen((v) => !v)}
        title="更多操作"
        aria-label="更多操作"
        aria-expanded={menuOpen}
        disabled={busy}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
          <circle cx="12" cy="5" r="1.6" />
          <circle cx="12" cy="12" r="1.6" />
          <circle cx="12" cy="19" r="1.6" />
        </svg>
      </button>

      {menuOpen && (
        <div className="message-action-menu">
          {editable && (
            <button className="message-action-item" onClick={startEdit}>
              编辑
            </button>
          )}
          <button className="message-action-item is-danger" onClick={handleRevoke}>
            撤回
          </button>
        </div>
      )}
    </div>
  )
}
