/**
 * 聊天视频上传 —— 选完立刻出预览，后台直传 OSS。
 *
 * 跟图片上传一个路子：气泡先出来，直传在后台跑。
 * 视频更大，后台传的收益更明显。
 */
import { useRef, useState } from 'react'
import { getVideoUploadToken } from '../api/message'
import type { VideoUploadToken } from '../api/message'
import { checkFileSize, uploadToOSS } from '../api/user'
import { toast } from '../utils/toast'
import { errorMessage } from '../utils/errors'
import { createPreview, extensionOf } from '../utils/mediaUpload'
import type { UploadingMedia } from '../utils/mediaUpload'

interface VideoUploaderProps {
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
 * 视频上传按钮。
 *
 * 大小上限不写死在前端 —— 签发凭证的回复里带了 max_size，
 * 那是服务端真正强制的那个值。前端按它做本地校验，只是为了省一次注定失败的直传。
 */
export function VideoUploader({ onPicked, variant = 'inline' }: VideoUploaderProps) {
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const handlePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    // 重置 input 的值 —— 选同一个文件两次也要能触发 change。
    e.target.value = ''
    if (!file) return

    // 本地预览 —— 气泡立刻出现。
    //
    // 放在签凭证**之前**：视频更大，签凭证 + 直传的等待更明显，
    // 先把气泡摆出来，用户马上能看到自己选的文件。
    const media = createPreview(file)
    onPicked(media)

    setUploading(true)
    try {
      const ext = extensionOf(file.name)
      const token: VideoUploadToken = await getVideoUploadToken(ext)

      // 超限的文件别白传一趟 —— 但气泡已经摆出来了，
      // 失败时下面会把这条撤掉。
      const tooBig = checkFileSize(file.size, token.max_size, '视频')
      if (tooBig) {
        toast(tooBig, 'error')
        onPicked({ ...media, previewUrl: '', file })
        return
      }

      const url = await uploadToOSS(token, file)
      onPicked({ ...media, previewUrl: url })
    } catch (err) {
      toast(errorMessage(err, '视频上传失败'), 'error')
      // 上传失败 —— 这条预览作废，调用方会把它撤掉。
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
          title={uploading ? '上传中…' : '发送视频'}
        >
          <span className="composer-attachment-icon">
            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round">
              <rect x="2" y="5" width="14" height="14" rx="2" />
              <path d="m16 10 6-3.5v11L16 14" />
            </svg>
          </span>
          <span className="composer-attachment-label">{uploading ? '上传中' : '视频'}</span>
        </button>
      ) : (
        <button
          className="composer-icon-btn"
          onClick={() => fileRef.current?.click()}
          disabled={uploading}
          title={uploading ? '上传中…' : '发送视频'}
          aria-label="发送视频"
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
            <rect x="2" y="5" width="14" height="14" rx="2" />
            <path d="m16 10 6-3.5v11L16 14" />
          </svg>
        </button>
      )}
      <input
        ref={fileRef}
        type="file"
        accept="video/mp4,video/webm,video/quicktime,video/ogg"
        onChange={handlePick}
        disabled={uploading}
        hidden
      />
    </>
  )
}
