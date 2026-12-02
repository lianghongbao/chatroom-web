/**
 * 图片 / 视频上传 —— 「先出气泡、后台传」。
 *
 * ## 为什么不等传完再发消息
 *
 * 原来的流程是全串行的：
 *
 *   选文件 → 签凭证 → 直传 OSS → 拿到地址 → 发消息 → 气泡出现
 *
 * 直传要走公网，几 MB 的图在弱网下要好几秒。这期间界面上什么也没有，
 * 按钮还是 disabled 的「上传中」，用户以为卡死了。
 *
 * 微信的形态是反过来：气泡**立刻**出现，里面先放本地图片，
 * 底下转圈表示还在传，传完了自动变成真图。
 *
 * ## 怎么做到
 *
 * 1. 选中文件后立刻 `URL.createObjectURL(file)` —— 本地 blob 地址，
 *    不走网络，秒出；
 * 2. 立刻插一条乐观气泡，content 放这个 blob 地址；
 * 3. 后台并行跑「签凭证 → 直传 OSS」；
 * 4. 传完把气泡的 content 换成 OSS 上的真地址，再走正常的发消息。
 *
 * ## blob 地址的寿命
 *
 * `createObjectURL` 出来的地址只在**当前页面**有效。刷新页面就没了 ——
 * 那种情况下这条消息发不出去（真地址还没拿到）。
 *
 * 所以 blob 地址只当「上传中的临时显示」，不是最终存的值：
 * 落库的一定是 OSS 上的真地址。
 */

/** 上传中的媒体占位。 */
export interface UploadingMedia {
  /**
   * 本地 blob 地址 —— 立刻能显示。
   *
   * 只在当前页面有效，不能拿去发消息（后端会拒）。
   */
  previewUrl: string
  /** 文件后缀（小写，不带点）—— 签凭证要用。 */
  ext: string
  /** 文件字节数。 */
  size: number
  /** 原始 File —— 直传要用。 */
  file: File
}

/**
 * 选中文件后生成本地预览地址。
 *
 * 传完（不管成没成）要 revoke 掉 —— blob 地址不释放就一直占着内存。
 */
export function createPreview(file: File): UploadingMedia {
  return {
    previewUrl: URL.createObjectURL(file),
    ext: extensionOf(file.name),
    size: file.size,
    file,
  }
}

/** 释放本地预览地址。 */
export function releasePreview(media: UploadingMedia): void {
  if (!media) return
  URL.revokeObjectURL(media.previewUrl)
}

/**
 * 文件后缀（小写，不带点）。
 *
 * 从文件名解析 —— 不看 MIME 类型，后缀白名单是按扩展名判的。
 */
export function extensionOf(name: string): string {
  const i = name.lastIndexOf('.')
  return i >= 0 ? name.slice(i + 1).toLowerCase() : ''
}
