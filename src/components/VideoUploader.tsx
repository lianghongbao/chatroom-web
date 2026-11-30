/** 聊天视频上传 —— 签凭证 → 直传 OSS → 拿回地址。 */
import { useRef, useState } from 'react'
import { getVideoUploadToken } from '../api/message'
import type { VideoUploadToken } from '../api/message'
import { checkFileSize, fileExt, uploadToOSS } from '../api/user'
import { toast } from '../utils/toast'
import { errorMessage } from '../utils/errors'

interface VideoUploaderProps {
  /** 视频上传成功后回调。传的是 OSS 上的公开地址。 */
  onUploaded: (url: string) => void
  /**
   * 按钮形态。
   *
   * `inline` —— 工具栏里的小图标按钮。
   * `panel`  —— 「+」号面板里的图标 + 文字，微信的样式。
   */
  variant?: 'inline' | 'panel'
}

/**
 * 视频上传按钮。
 *
 * 流程跟图片上传完全一样：签凭证 → 客户端直传 OSS → 把地址提交给后端。
 * 服务端不碰文件字节。
 *
 * 大小上限不写死在前端 —— 签发凭证的回复里带了 max_size，
 * 那是服务端真正强制的那个值（也写进了 OSS policy）。
 * 前端按它做本地校验，只是为了省一次注定失败的直传。
 */
export function VideoUploader({ onUploaded, variant = 'inline' }: VideoUploaderProps) {
  const [uploading, setUploading] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)

  const handlePick = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0]
    // 重置 input 的值 —— 选同一个文件两次也要能触发 change。
    e.target.value = ''
    if (!file) return

    setUploading(true)
    try {
      const ext = fileExt(file.name)
      const token: VideoUploadToken = await getVideoUploadToken(ext)
      // 上传前先按后端给的额度拦一道 —— 别浪费一次注定失败的直传。
      const tooBig = checkFileSize(file.size, token.max_size, '视频')
      if (tooBig) {
        toast(tooBig, 'error')
        return
      }
      const url = await uploadToOSS(token, file)
      onUploaded(url)
    } catch (err) {
      toast(errorMessage(err, '视频上传失败'), 'error')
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
