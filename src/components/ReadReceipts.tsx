/** 已读回执 —— 自己发的消息旁边显示「谁读了」。 */
import { useEffect, useState } from 'react'
import type { MessageInfo } from '../api/message'
import { useMessageStore } from '../stores/message'

interface ReadReceiptsProps {
  /** 要查回执的消息。 */
  message: MessageInfo
  /** 当前用户 uid —— 自己的消息才显示回执。 */
  selfId: string
  /**
   * 会话里的对方人数 —— 「已读 / 总数」的分母。
   *
   * 单聊是 1，群聊是别的成员数。
   */
  peerCount: number
  /**
   * 成员 uid → 昵称，用来把回执里的 uid 显示成昵称。
   */
  nicknameOf: (userId: string) => string
  /**
   * 这条消息是不是当前要显示回执的那条。
   *
   * 已读回执是「读到第 N 条」的锚点语义 —— 只有最新一条自己发的消息
   * 有意义。别的消息不显示回执标记，免得界面上挂一堆拉不到的占位。
   */
  active: boolean
}

export function ReadReceipts({ message, selfId, peerCount, nicknameOf, active }: ReadReceiptsProps) {
  const [open, setOpen] = useState(false)
  const receipts = useMessageStore((s) => s.receipts[message.id])
  const loadReceipts = useMessageStore((s) => s.loadReceipts)

  const isSelf = message.sender_id === selfId
  // 自己发的消息才需要知道对方读没读。
  const show = active && isSelf && peerCount > 0
  // 单聊只有一个对方 —— 「0/1 已读」的数字没带来任何额外信息，
  // 跟微信一致：单聊显示「已读 / 未读」，群聊才显示「N/M 已读」。
  const isSingle = peerCount === 1

  // 展开时才拉 —— 每条消息都预拉一个请求太浪费。
  // 最新那条自己发的消息由 ChatPanel 预取，所以这里多半已经有数据。
  //
  // 单聊不展开 —— 展开也只有一个人名，没有信息量。所以不拉。
  useEffect(() => {
    if (!open || !show || isSingle || receipts) return
    void loadReceipts(message.conversation_id, message.id)
  }, [open, show, isSingle, receipts, message.conversation_id, message.id, loadReceipts])

  if (!show) return null

  // 回执里可能有自己 —— 自己的回执不算「对方读了」。
  const others = (receipts?.list ?? []).filter((r) => r.user_id !== selfId)
  const readCount = others.length
  const allRead = readCount >= peerCount

  // 单聊就是一行字，没有可展开的内容 —— 用 span 不是 button。
  //
  // 颜色跟群聊不一样：单聊的「已读 / 未读」只是两个字，
  // 不需要强调 —— 用跟「未读」一样的弱化灰就够。
  // 绿色留给群聊那种带数字的「2/5 已读」，那里颜色才有信息量
  // （一眼能看出还有谁没读）。
  if (isSingle) {
    return (
      <div className="read-receipts">
        <span className="read-receipt-toggle is-single">
          {/* 还没拉到回执时不显示「未读」—— 那是在说一个还不知道的事实。 */}
          {receipts ? (allRead ? '已读' : '未读') : '…'}
        </span>
      </div>
    )
  }

  return (
    <div className="read-receipts">
      <button
        className={`read-receipt-toggle ${allRead ? 'is-read' : ''}`}
        onClick={() => setOpen((v) => !v)}
        title="查看已读回执"
      >
        {/* 还没拉到回执时不显示「未读」—— 那是在说一个还不知道的事实。 */}
        {receipts ? (allRead ? '已读' : `${readCount}/${peerCount} 已读`) : '…'}
      </button>

      {open && (
        <div className="read-receipt-panel">
          {!receipts ? (
            <p className="read-receipt-empty">加载中…</p>
          ) : others.length === 0 ? (
            <p className="read-receipt-empty">还没有人读</p>
          ) : (
            <ul className="read-receipt-list">
              {others.map((r) => (
                <li key={r.user_id} className="read-receipt-item">
                  {nicknameOf(r.user_id) || '未知用户'}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  )
}
