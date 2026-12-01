# chatroom-web

chatroom 的前端。React 19 + TypeScript + Vite，一个进程对接全部五个后端服务。

## 快速开始

```bash
npm install
npm run dev
```

打开 http://localhost:5173 。后端五个服务要先跑起来（端口见下表），
前端通过 vite proxy 转发，不存在跨域问题。

## 后端服务对应关系

| 服务 | 本地端口 | 前端用到的路径前缀 |
|---|---|---|
| `chatroom-user` | 8000 | `/api/user` |
| `chatroom-friend` | 8001 | `/api/friend` |
| `chatroom-conversation` | 8002 | `/api/conversation` |
| `chatroom-message` | 8003 | `/api/message` |
| `chatroom-ws-gateway` | 8004 | `/ws` |

代理规则在 `vite.config.ts`。要连远端环境时改那里的 `BACKEND` 常量即可。

## 功能

- **登录 / 注册** —— 双 token（access 15 分钟 + refresh 7 天）。
  access 过期会自动用 refresh 换新的，刷新请求做了并发去重
  —— refresh token 是一次性的，并发刷新会让后几次全部失败。
- **会话列表** —— 游标分页，未读角标，搜索过滤。
- **聊天** —— WebSocket 实时收消息，历史消息游标分页（往上滚加载更早的）。
- **断线重连补消息** —— 重连成功后发 `resume` 帧，带断线前最后一条消息 id，
  后端把断线期间漏掉的消息补回来。
- **撤回 / 编辑** —— 自己发的消息可以撤回（2 分钟内）或编辑（仅文本）。
  撤回后消息变成「已撤回」占位，编辑过的消息标「已编辑」。
  对方的客户端会**实时收到**状态变更 —— 后端走同一个 `message` 帧广播，
  前端按 `message_id` 找到本地那条消息改状态。
- **已读回执** —— 自己发的消息旁边显示对方读没读。
  单聊显示「已读 / 未读」，群聊显示「N/M 已读」。
- **好友** —— 申请 / 同意 / 拒绝 / 删除，好友列表，申请收件箱。
- **会话管理** —— 单聊、群聊，建群、加人、踢人、改群名、转让群主、解散、退群。
- **个人资料** —— 改昵称、头像、改密、登出。
- **在线状态** —— 导航栏底部的小圆点显示 WS 连接状态。

## 图片 / 视频缓存

聊天图片和视频存在 OSS/CDN 上。**看过的图片和视频会缓存在浏览器本地**，
再打开同一个会话不用重新下载 —— 断网也还能看到看过的图。

两层缓存，各管一段：

| 层 | 谁负责 | 管什么 |
|---|---|---|
| HTTP 缓存（浏览器自带） | 服务端给响应头 | 新上传的对象带 `Cache-Control: public, max-age=31536000, immutable`，浏览器直接缓存一年 |
| Cache Storage（Service Worker） | `public/sw.js` | 兜住老的、没有缓存头的对象；图片上限 60 条、视频上限 20 条，超了先进先出地腾地方 |

几个细节：

- **只缓存跨域资源**（OSS / CDN）。应用自己的图片资源不缓存 —— 开发期改了
  资源不会被旧缓存挡住。
- **图片和视频分两个桶**（`chatroom-img-v2-{uid}` / `chatroom-video-v1-{uid}`）：
  视频占地方得多，淘汰策略不一样 —— 混在一个桶里视频会把图片全挤掉。
- **视频走的是另一条路**，跟图片不一样：
  - 图片是 `<img>` 直接请求，Service Worker 拦下来存进缓存就行。
  - 视频**不能**这么做：`<video>` 加载媒体时，Chromium 的媒体加载器会
    **绕过 Service Worker** 直接把 `Range: bytes=0-` 发到网络层
    （实测同一个页面上，404 的视频会走进 SW 的 fetch 事件，
    成功的视频一次都不进）。就算拦下来也不对 ——
    媒体加载器要能分片的 206 响应，缓存里存的是完整文件，
    手写 Range 切片容易出「Content-Range 对不上」这类难查的问题。
  - 所以改成：页面先 `fetch(url)`（**一定**经过 SW，命中缓存就用本地那份），
    拿到 blob 用 `URL.createObjectURL` 喂给 `<video>`，播放走本地内存。
    代价是整个视频要先下完才能播（不能边下边播），
    换来的是「第二次打开同一个会话秒开」。
- **视频用 cors 模式拉**，不是 no-cors。no-cors 拿到的是 opaque 响应，
  body 读不到 —— 页面那边 `blob()` 出来是 0 字节，播不了。
  cors 要求服务端发 CORS 头。
  **CDN 的 CORS 头是写死一个 Origin 的**，不跟着请求的 Origin 走 ——
  那个 Origin 必须在白名单里，否则 cors 拉不到，视频就只能走原始地址播、
  进不了本地缓存。核对方法：

  ```bash
  curl -sD- -o/dev/null "<视频地址>" -H "Origin: https://chat.lamborai.com" \
    | grep -i access-control-allow-origin
  ```

  回的 Origin 跟实际部署的域名对不上就是这个坑。
  （OSS 桶自己的 CORS 规则是**按请求的 Origin 回**的，配置对了就没这问题。）
- **opaque 响应不入库**：body 是空的，存进去占着配额不干活，
  而且会把已经存好的 cors 响应顶掉 —— 之后离线打开就是播不出。
  所以 SW 只在 `response.type !== 'opaque'` 时才写缓存。
- **跨域资源在 Service Worker 里是 opaque 响应**，读不到状态码，
  所以「加载失败」（比如对象被删）会被当成成功缓存下来。
  气泡里的 `<img onError>` / `<video onError>` 会通知 worker 把它踢掉 ——
  否则一次 404 变成永久裂图。
- **配额按条数算**：Chromium 给每条 opaque 响应按 ~8MB 记账（防跨域体积泄漏），
  60 张 ≈ 480MB 记账，手机上还能接受。
- 缓存**按用户分桶**：同一个浏览器里换账号登录，上一个账号的图进不了新账号的桶。
- 资料页有「清理缓存」一行，图片和视频一起清（标签里分别写着各有多少条）。

验收脚本：

- `node tests/image-cache.test.cjs` —— 跑的是仓库里真实的 `public/sw.js`，
  用本地起的服务器（照着 OSS 造的：带 CORS 头、支持 Range）。
- `node tests/video-bubble.test.cjs` —— 走**真实 UI**：注册 → 签凭证 → 直传 OSS →
  建会话 → 发视频消息 → 视频能播 → 进了本地缓存 → 断网还能播。
  内嵌了一段真的能播的 WebM（973 字节）—— 塞假的会让 `<video>` 报 error，
  缓存刚存进去就被踢掉。
- `node tests/cdn-video-cache.test.cjs` —— 对着**真实 CDN** 再验一遍
  （CORS 规则、Range 都是真的）。要带 `VIDEO_URL` 环境变量。

## 目录结构

```
chatroom-web/
├── src/                          # 应用源码
│   ├── main.tsx                  # 入口：挂载 React，注册 Service Worker
│   ├── App.tsx                   # 应用外壳：左侧导航 + 会话列表 + 主区域
│   ├── api/                      # 后端接口封装，一个服务一个文件
│   │   ├── client.ts             # fetch 封装：token 注入、401 自动刷新重试、错误处理
│   │   ├── user.ts               # user 服务：登录、注册、资料、改密
│   │   ├── friend.ts             # friend 服务：好友申请、同意、拒绝、删除
│   │   ├── conversation.ts       # conversation 服务：会话、成员、群管理、未读数
│   │   ├── message.ts            # message 服务：发消息、历史分页、已读未读
│   │   └── ws.ts                 # WebSocket 客户端：帧协议、心跳、断线重连、resume
│   ├── stores/                   # zustand store
│   │   ├── auth.ts               # 登录态、当前用户
│   │   ├── conversation.ts       # 会话列表、未读数
│   │   ├── message.ts            # 消息列表、实时消息合并
│   │   └── presence.ts           # 成员在线状态
│   ├── components/               # 组件
│   │   ├── ChatPanel.tsx         # 聊天主面板：消息列表 + 输入框
│   │   ├── ConversationList.tsx  # 会话列表
│   │   ├── ConversationDetails.tsx  # 会话详情（改名、改头像、成员管理）
│   │   ├── MessageBubble.tsx     # 单条消息气泡
│   │   ├── ComposerTools.tsx     # 输入区工具栏：表情 / 附件面板
│   │   ├── EmojiPicker.tsx       # 表情选择器
│   │   ├── ImageUploader.tsx     # 图片上传
│   │   ├── VideoUploader.tsx     # 视频上传
│   │   ├── GroupAvatarUploader.tsx  # 群头像上传
│   │   ├── GroupNameEditor.tsx   # 群名编辑
│   │   ├── NewChatDialog.tsx     # 新建会话弹窗
│   │   ├── VideoBubble.tsx       # 视频气泡（走本地缓存，见 utils/videoCache.ts）
│   │   ├── ImageLightbox.tsx     # 图片查看器
│   │   ├── UserProfileModal.tsx  # 用户资料弹窗
│   │   ├── Avatar.tsx            # 头像
│   │   ├── Modal.tsx             # 通用弹窗外壳
│   │   └── Toast.tsx             # 轻提示
│   ├── pages/                    # 页面
│   │   ├── AuthPage.tsx          # 登录 / 注册页
│   │   ├── FriendsPage.tsx       # 好友页
│   │   └── ProfilePage.tsx       # 个人资料页
│   ├── styles/                   # 全局样式
│   │   ├── global.css            # 变量重置与基础排版
│   │   └── app.css               # 组件样式
│   └── utils/                    # 工具函数
│       ├── format.ts             # 时间格式化
│       ├── errors.ts             # reason → 中文文案映射
│       ├── conversation.ts       # 会话展示辅助（标题、头像、预览文案）
│       ├── imageCache.ts         # 图片缓存（Service Worker 交互）
│       ├── videoCache.ts         # 视频缓存（拉 blob 喂给 <video>）
│       └── toast.ts              # 轻提示
├── public/                       # 静态资源，直接由 Vite 拷贝
│   ├── sw.js                     # Service Worker —— 图片 / 视频本地缓存
│   └── favicon.svg               # 站点图标
├── tests/                        # 验收脚本（Chromium + CDP）
│   ├── helpers.cjs               # 公共部分：BASE、check()、uiRegister()、finish()
│   ├── review.test.cjs           # 主验收流程
│   ├── friends-list.test.cjs     # 好友列表验收
│   ├── group-avatar.test.cjs     # 群头像验收
│   ├── image-cache.test.cjs      # 图片 / 视频缓存验收
│   ├── video-bubble.test.cjs     # 视频气泡验收（真实 UI 全流程）
│   ├── cdn-video-cache.test.cjs  # 视频缓存验收（对着真实 CDN）
│   ├── profile-page.test.cjs     # 资料页验收
│   ├── message-actions.test.cjs  # 撤回 / 编辑入口验收
│   └── chromium-env.sh           # 验收环境准备
├── index.html                    # Vite 入口 HTML
├── vite.config.ts                # 构建配置与后端代理规则
├── package.json                  # 依赖与脚本
└── tsconfig.json                 # TypeScript 配置（拆分为 app / node 两份）
```

## 与后端交互的两个约定

**JSON 字段名是 snake_case。** Kratos v3 走 HTTP 时用的是 `encoding/json` codec
（不是 protojson），字段名取生成代码的 json tag —— `user_id`、`created_at`。

**成功响应没有包装层，错误响应有。** 这是 Kratos v3 的默认行为：
handler 返回的 proto message 直接被 marshal 成响应体，而 error 走 Kratos 内置的
`DefaultErrorEncoder`，输出 `{code, reason, message}`。

成功 —— `POST /api/user/login` 返回 200，响应体就是 `LoginReply` 本身：

```json
{
  "token": "eyJhbGciOiJIUzI1NiIs...",
  "user_id": "01a22cd9-ca45-7ecb-abd5-22535e044efb",
  "access_token": "eyJhbGciOiJIUzI1NiIs...",
  "refresh_token": "eyJhbGciOiJIUzI1NiIs...",
  "expires_in": 899,
  "token_type": "Bearer"
}
```

失败 —— HTTP 状态码 + `{code, reason, message}`，业务错误码看 `reason`：

```json
{"code":401,"reason":"USER_BAD_CREDENTIALS","message":"invalid username or password"}
```

**`reason` 是契约，`message` 不是。** 前端按 `reason` 分支，文案只用来展示 ——
后端随时会改 message 的措辞。

所以前端解析收敛在 `src/api/client.ts` 一处，别的地方不要自己 `fetch`：

```ts
import { isReason } from '../api/client'

// 抛异常时按 reason 判断
if (isReason(e, 'USER_NOT_FOUND')) { ... }

// 展示文案用 errorMessage —— 它先查 reason 映射表，miss 了才退回 message
toast(errorMessage(e, '查找失败'), 'error')
```

`src/utils/errors.ts` 里的 `REASON_MESSAGES` 覆盖了后端的全部 reason，
新增后端错误码时要同步补上映射，否则用户会看到英文原文。

**枚举传数字。** `{"type": 2}` 是群聊，传字符串 `"GROUP"` 后端会 unmarshal 失败。

## 命令

```bash
npm run dev      # 开发服务器
npm run build    # 类型检查 + 生产构建
npm run lint     # oxlint 检查
npm run preview  # 预览生产构建
```

## 验收脚本

`tests/` 下是 Chromium + CDP 的验收脚本，跑真实浏览器、点真实 UI。
公共部分在 `tests/helpers.cjs`：`BASE`、`check()`、`uiRegister()`、`finish()`。

```bash
source tests/chromium-env.sh        # 补 Playwright Chromium 缺的图形库
node tests/review.test.cjs         # 主验收流程
node tests/profile-page.test.cjs    # 资料页
node tests/friends-list.test.cjs    # 好友列表
node tests/group-avatar.test.cjs    # 群头像
node tests/image-cache.test.cjs     # 图片 / 视频缓存
node tests/video-bubble.test.cjs    # 视频气泡（真实 UI 全流程）
node tests/cdn-video-cache.test.cjs # 视频缓存（对着真实 CDN，要带 VIDEO_URL）
node tests/message-actions.test.cjs # 撤回 / 编辑入口
```

有断言失败时退出码为 1。`group-avatar` 依赖真实的 OSS 上传和 CDN 刷新，
离线环境下那几条会失败。`video-bubble` 同样依赖真实的 OSS 上传。

`review.test.cjs` 里的重连用例要重起网关，它会在后端仓库里 build 二进制。
后端仓库的位置从环境变量拿，默认是同级的 `../chatroom`：

```bash
CHATROOM_BACKEND_DIR=/path/to/chatroom node tests/review.test.cjs
```

后端服务用后端仓库的 `make run-all` 起，本仓库没有启后端的脚本。

