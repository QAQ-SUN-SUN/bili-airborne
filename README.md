# 空降助手 · Bili Airborne（Loon）

在哔哩哔哩 iOS 客户端里接入 [BilibiliSponsorBlock](https://github.com/hanydd/BilibiliSponsorBlock)（bsbsb.top）的社区片段数据。

## 功能

- 按 BV 号 SHA-256 前 4 位查询，不向服务器发送明文 BV 号
- 可选类别：sponsor、selfpromo、exclusive_access、interaction、intro、outro、preview、filler、music_offtopic
- 最短片段时长过滤、只取当前分 P、重叠片段合并
- 本地缓存（默认 60 分钟）
- 推送通知列出片段起止时间（同一视频 10 分钟内只推一次）
- 在进度条看点（VideoPoint）里标出片段；原有看点会被切分保留
- 可自定义服务器地址和查询策略，调试模式会推送失败原因

新版客户端（9.17 及以后）不能再用弹幕 + Chronos 的方式自动跳过，默认只能通过通知和进度条标记手动跳转。插件提供一个默认关闭的实验开关，尝试借用番剧的「跳过片头片尾」实现自动跳过，见下文。

## 工作方式

| 阶段 | 接口 | 做什么 |
| --- | --- | --- |
| http-request | `bilibili.app.{view,viewunite}.v1.View/ViewProgress` | 解析 aid/cid → 转成 BV 号 → 哈希前缀查询 → 缓存 → 通知，片段写入 `$persistentStore` |
| http-response | 同上 | 读取刚才的片段，写入 `ViewProgressReply` 的看点 |

| http-request | `bilibili.app.playerunite.v1.Player/PlayViewUnite` | 仅在打开「实验：自动跳过」时：同样查询片段，写入另一份 `$persistentStore` |
| http-response | 同上 | 把片段写成番剧的跳过片头片尾数据 |

协议字段：

- viewunite：`ViewProgressReply.video_guide(1) → VideoGuide.video_point(2) → VideoViewPoint{points(1), point_permanent(3)}`
- view（iPad 等旧版）：`ViewProgressReply{points(4), point_permanent(6)}`
- `VideoPoint{type(1), from(2), to(3), content(4), cover(5)}`，单位是秒

gRPC 帧支持 gzip、zlib 和 raw deflate 解压，写回时不压缩（flag=0）。protobuf 里没改动的字段按原始字节回写。

## 实验：自动跳过

9.17 起 App 会校验 Chronos 包的 RSA 签名，旧版「特殊弹幕 + 改过的 Chronos 包」的自动跳过失效。这个开关改用番剧自带的「跳过片头片尾」：

- `PlayViewUniteReply.supplement` 写入 `PGCAnyModel`，其中 `business.clip_info` 每段一个 `ClipInfo{start, end, clip_type=OP, toast_text}`
- `play_arc_conf` 打开 `SKIPOPED(33)`，关闭「一起看」`FREYAENTER(31)`、`FREYAFULLENTER(32)`
- `play_arc.video_type` 改为 PGC，去掉各清晰度的 `need_vip`，`episode_info` 使用占位番剧信息

字段组合参考 [qingmeng1/bilijump-ai](https://github.com/qingmeng1/bilijump-ai) 的 Surge 模块，本插件尚未在真机验证。已知风险：

- 视频被当成番剧播放，观看历史、续播、清晰度选择、充电专属视频的提示等可能异常
- 中间的片段能否跳过取决于播放器是否只认开头结尾附近的 OP/ED
- 需要在哔哩哔哩「设置 → 播放设置」里打开自动跳过片头片尾

打开调试模式时，注入成功会推送「已注入自动跳过」。出现异常请关掉开关。

## 安装

1. 在 Loon 里添加插件，地址填：

   ```
   https://raw.githubusercontent.com/QAQ-SUN-SUN/bili-airborne/main/bili-airborne.plugin
   ```

   插件里的 `script-path` 已指向本仓库的 `bili-airborne.js`，推送到 main 后 Loon 更新插件即可拿到新版。
2. 确认 Loon 已开启 MITM 并信任证书。
3. 关掉其他插件（例如 Sparkle）自带的空降助手。
4. 第一次使用时打开「调试模式」，确认请求有被拦截到。

## 测试

```bash
node tests/run.js bili-airborne.js
```

测试会在 node 里模拟 Loon 环境，覆盖这些内容：SHA-256、AV→BV、inflate（与 zlib 对照）、参数解析、请求和响应两个阶段、看点切分、异常路径。

## 待真机确认

- Loon 传入 `$argument` 的具体格式（脚本已兼容数组、JSON、`[a, b]` 字符串三种）
- `$httpClient` 的 `timeout` 单位（另有 3.5 秒兜底计时）
- 和其他插件的响应脚本作用于同一接口时，是否会冲突

## 许可

GPL-3.0。数据处理思路参考 [kokoryh/Sparkle](https://github.com/kokoryh/Sparkle)（GPL-3.0），片段数据来自 bsbsb.top 社区。
