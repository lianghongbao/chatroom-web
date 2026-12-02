/**
 * 聊天图片上传 —— 选完立刻出预览，后台直传 OSS。
 *
 * 原来的流程是「传完才发消息」，弱网下界面上好几秒没动静，
 * 用户以为卡死了。现在选完文件就先把本地预览交给调用方（气泡立刻出现），
 * 直传在后台跑。
 */
import { useRef, useState } from 'react'
import { getImageUploadToken } from '../api/message'
import type { ImageUploadToken } from '../api/message'
import { checkFileSize, uploadToOSS } from '../api/user'
import { toast } from '../utils/toast'
import { errorMessage } from '../utils/errors'
import { createPreview, extensionOf } from '../utils/mediaUpload'
import type { UploadingMedia } from '../utils/mediaUpload'

interface ImageUploaderProps {
  /**
   * 选中文件后立刻回调 —— 带本地预览地址，气泡马上出现。
   *
   * 传完 OSS 后同一个回调还会来一次，那次带的是真地址。
   */
  onPicked: (media: UploadingMedia) => void
  /**
   * 按钮形态。
   *
   * `inline` —— 工具栏里的小图标按钮。
   * `panel` —— 「+」号面板里的图标 + 文字，微信的样式。
   */
  variant?: 'inline' | 'panel'
}

/**
 * 图片上传按钮。
 *
 * 凭证是按 uid 签的（key 前缀锁在 chat_image/<uid>/），跟会话无关，
 * 所以这里不需要 conversationId。
 */
export function ImageUploader({ onPicked, variant = 'inline' }: ImageUploaderProps) {
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const handlePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    // 重置 input 的值 —— 选同一个文件两次也要能触发 change。
    e.target.value = ''
    if (!file) return

    // 本地预览 —— 气泡立刻出现。
    //
    // 放在签凭证**之前**：签凭证是一次网络往返，弱网下也要等几百毫秒。
    // 先把气泡摆出来，用户马上能看到自己选的那张图，
    // 后面的签凭证 + 直传都在后台跑。
    const media = createPreview(file)
    onPicked(media)

    setUploading(true)
    try {
      const ext = extensionOf(file.name)
      const token: ImageUploadToken = await getImageUploadToken(ext)

      // 超限的文件别白传一趟 —— 但气泡已经摆出来了，
      // 失败时下面会把这条撤掉。
      const tooBig = checkFileSize(file.size, token.max_size, '图片')
      if (tooBig) {
        toast(tooBig, 'error')
        onPicked({ ...media, previewUrl: '', file })
        return
      }

      const url = await uploadToOSS(token, file)
      onPicked({ ...media, previewUrl: url })
    } catch (err) {
      toast(errorMessage(err, '图片上传失败'), 'error')
      // 上传失败 —— 这条预览就作废了，调用方会把它撤掉。
      onPicked({ ...media, previewUrl: '', file })
    } finally {
      setUploading(false)
    }
  }

  return (
    <>
      {variant === 'panel' ? (
        <button
          className="composer-attachment-item"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title={uploading ? '上传中…' : '发送图片'}
        >
          <span className="composer-attachment-icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="3" width="18" height="18" rx="2" />
              <circle cx="8.5" cy="8.5" r="1.5" />
              <path d="m21 15-5-5L5 21" />
            </svg>
          </span>
          <span className="composer-attachment-label">{uploading ? '上传中' : '图片'}</span>
        </button>
      ) : (
        <button
          className="composer-icon-btn"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title={uploading ? '上传中…' : '发送图片'}
          aria-label="发送图片"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="18" height="18" rx="2" />
            <circle cx="8.5" cy="8.5" r="1.5" />
            <path d="m21 15-5-5L5 21" />
          </svg>
        </button>
      )}
      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif"
        onChange={handlePick}
        disabled={uploading}
        hidden
      />
    </>
  )
}
