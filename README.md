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
- 9.17.0 以前的客户端：自动跳过（替换 Chronos 包 + 空降弹幕）

9.17.0 及以后的客户端会校验 Chronos 包签名，无法自动跳过，只能通过通知和进度条标记手动跳转。

## 工作方式

| 阶段 | 接口 | 做什么 |
| --- | --- | --- |
| http-request | `bilibili.app.{view,viewunite}.v1.View/ViewProgress` | 解析 aid/cid → 转成 BV 号 → 哈希前缀查询 → 缓存 → 通知，片段写入 `$persistentStore` |
| http-response | 同上 | 读取刚才的片段，写入 `ViewProgressReply` 的看点 |

| http-response | `ViewProgress`（仅 9.17 以前） | 把 `chronos` 换成 kokoryh/chronos 中改过的包并去掉签名 |
| http-request | `bilibili.community.service.dm.v1.DM/DmSegMobile`（仅 9.17 以前） | 查询片段，写入 `$persistentStore` |
| http-response | 同上 | 在本段弹幕里追加 `action="airborne:<结束毫秒>"` 的弹幕，播放到片段开头 2 秒后由 Chronos 跳到结尾 |

客户端版本从 User-Agent（如 `bili-universal/91601100`）读取，build 号小于 `91700000` 才会处理，否则这两步什么都不改。

App 会直接从 `raw.githubusercontent.com` 下载改过的 Chronos 包，这个域名被 MITM 时下载失败，整个弹幕层都不显示。插件的 MITM 列表已带上 `-raw.githubusercontent.com` 排除它；如果弹幕仍然消失，检查是否有其他插件或全局设置对它做了 MITM。

协议字段：

- viewunite：`ViewProgressReply.video_guide(1) → VideoGuide.video_point(2) → VideoViewPoint{points(1), point_permanent(3)}`
- view（iPad 等旧版）：`ViewProgressReply{points(4), point_permanent(6)}`
- `VideoPoint{type(1), from(2), to(3), content(4), cover(5)}`，单位是秒
- `ViewProgressReply.chronos(2) → Chronos{md5(1), file(2), sign(3)}`
- `DmSegMobileReq{pid(1), oid(2), type(3), segment_index(4)}`，每段弹幕 6 分钟；`DmSegMobileReply.elems(1) → DanmakuElem{progress(2) 毫秒, action(10), ...}`

gRPC 帧支持 gzip、zlib 和 raw deflate 解压，写回时不压缩（flag=0）。protobuf 里没改动的字段按原始字节回写。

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

GPL-3.0。数据处理思路参考 [kokoryh/Sparkle](https://github.com/kokoryh/Sparkle)（GPL-3.0），旧版自动跳过使用的 Chronos 包来自 [kokoryh/chronos](https://github.com/kokoryh/chronos)（GPL-3.0），片段数据来自 bsbsb.top 社区。
