# 果小哨 v4.0.6 发布说明

本版是基于全仓库代码审查与线上 PostgreSQL 实测体检完成的常规补丁更新，完善了深色模式适配与 383 款大陆商品的全量英文翻译，并加固了后端事务并发、会员多档升级排序、支付会话稳定性、库存监测时钟偏移自愈、到期提醒瞬时重试以及独立服务端连接池/HTTP2 适配能力。截至 `2026-12-07 07:40 +08:00`，`v4.0.6` 已完成本地全量检验、微信开发者工具 CLI 编译上传（AppID `wxe96ad9e77b602f1b`）与 `flowermean.com` 独立服务端生产切换验收；**正式发布前仍需**在微信公众平台将 `4.0.6` 设为体验版，并在真机上完成界面、支付、真实微信订阅收信复验后提审发布。

本次消费端源码指纹为 `sha256:de1124f8c1218a5fc0115ecc11c8e042258d67a37095c197301b0b4393eb8fe1`。

## 本版能力与优化范围

### 1. 前端体验、深色模式与英文全量覆盖
- **深色模式补全**：`app.js` 在冷启与切回前台时初始化并同步系统深浅色状态，`language.js` 同步页面 `_themeMode`，并为 `deadlines`、`guide`、`notice-board`、`notification-test` 四个页面补齐 `<page-meta page-style="color-scheme:{{_themeMode || 'light'}};" />`；修复 `target-picker` 无图占位框深色刺眼、`config-sheet` 桌面停靠态 `--elevated` 语义与 `markets` 关注列表换行排版。
- **支付会话固定与授权手势**：`preview-server.js` 新增短时 checkout Bearer 会话固定（`pinForMs: 25000`），避免支付前 `wx.login` 与后台读刷新竞态导致会话轮换；`markets/watch.js` 在用户点击同步上下文内先行调用订阅授权、补充权限锁定引导，并保证异常与切换账号后释放操作锁。
- **全量英文翻译**：在 `translate.js` 与 `render.wxs`（保持字节一致与纯 ES5）中统一归一化 `\u00a0` 并禁止单行规则跨换行匹配；补齐全部 30+ 缺失大陆商品英文标题（383/383 款大陆 SKU 翻译后残留汉字数为 0），补全历史选配副标题、服务详情多行弹窗与传输层错误文案。
- **生命周期与弱网读优化**：`api.js` 将 `member.checkOrder`、`notificationTest.status` 加入安全可重试读集合并移除未使用的 `query.recent`；修复 `reminder-nudge` 提交中误点遮罩、`notification-test` 卸载清理定时器及 `mine` 提醒清理二次确认跨账号/退后台防护。

### 2. 后端并发、会员权益、数据保留与监测引擎
- **事务冲突与多档权益公平性**：`cloudbase-repo.js` 对事务首次插入触发的并发唯一键冲突纳入有界退避重试；`membership-entitlements.js` 改为高档位权益优先消耗（年卡 > 月卡 > 周卡），同步移除 `owner-annual-gift.js` 冗余数组旋转；对异常日志中的 `appid:openid` 键统一脱敏。
- **订单对账与过期清理**：`listReconcileOrders` 优先处理未履约与未回执订单，防止大量已履约订单挤占补单窗口；释放 `pay_order_*` 租约时直接移除记录，并在 `purgeExpiredData` 补齐 `orderLeases`、`deadlineAuthorizations`、`redemptionAttempts` 与 `removedDeadlines`（按 `removedAt`）清理。
- **监测引擎自愈与提醒边界**：`collector.js` 修复租约丢失误触熔断、单样本未确认闪烁误吞后续真实补货、以及常驻模式按日触发数据保留清理；`capacity-budget.js` 与 `scheduler.js` 增加超 5 分钟未来时钟偏移自愈并约束 `Retry-After` 上限（`upstream-guard.js` 上限 30 分钟）；`notifier.js` 改为带 `ownerId` 围栏的 `finishNotification` 事务提交；`engine/deadline.js` 为微信瞬时错误码与确定未发出的异常增加有界重试。

### 3. 独立服务端适配层加固（`flowermean.com`）
- **PostgreSQL 事务异常连接回收**：`postgres-documents.cjs` 在事务 `ROLLBACK` 失败时通过 `client.release(true)` 主动销毁异常连接，避免带脏事务状态的连接回池复用；`api-server.cjs` 与 `monitor-daemon.cjs` 为连接池增加 `idle_in_transaction_session_timeout: 15000` 兜底。
- **Apple 上游连接池边界与 IPv4 策略**：`apple-client.cjs` 启用自定义 IPv4 `lookup` 与 HTTP/2 会话池上限（最多保留 64 条会话并按最久未使用淘汰），防止长期驻留进程会话表无限增长。

## 用量、时效与迁移回退说明
- **读写与时效**：`users.js` 跨自然日且当日未产生奖励时跳过多余的 `listLedger` 扫描，`query-alternatives.js` 合并为单次 `getProducts` 批量读取，`notification-test.js` 在真实时钟下复用有界 `WeakMap` 发送器缓存；所有改动不减少监测采样、不遗漏 `unknown` 状态、不缓存发送资格。
- **兼容与回退**：全部接口协议、数据库集合与现有线上 `4.0.5` 数据完全向后兼容，无破坏性 Schema 变更；线上已保留 `/opt/flowermean/gxs-prod-20261203-v405-r1` 目录作为即时回退目标，如需回退可直接切回软链 `/opt/flowermean/gxs-prod-current` 并重启服务，无需数据回滚。

## 验收与未验证项（分级记录）
- **已完成 · 本地源码 / 单元测试 / 离线 Chromium 预览**：
  - 监控端镜像同步检查（`node tools/build-monitor.mjs --check`）、双语词典构建检查（`node tools/i18n/build.mjs --check`）、海外目录检查（`node tools/catalog/build-market-catalog.mjs --check`）。
  - 静态检查（`npm run check`，668 文件 0 错）与全量自动化测试（应用 `npm test` `2,302/2,302` 通过，含新增 `tests/audit-hardening-and-i18n.test.mjs`；服务端适配层 `42/42` 通过）。
  - 离线 Chromium 预览布局检查（浅色/深色各 `84/84`）与主题对比度检查（浅色/深色各 `105/105`，`belowTarget: 0`，`primaryMinimum: 5.36`）。
  - 本地发布前检查（`node tools/release/check.mjs`，`sourceChecksPassed: true`，源码指纹核对通过）。
- **已完成 · 微信开发者工具 CLI 编译上传（`2026-12-07 07:38 +08:00`）**：
  - AppID `wxe96ad9e77b602f1b`，源码提交 `71f5947`，回执记录于本地 `output/upload-4.0.6.json`。
  - 上传包体积：总包 `1,361,562 B`（1.3 MB）、主包 `1,220,339 B`（1.2 MB），分包 `/pages/deadlines/` `22,376 B`、`/pages/guide/` `21,735 B`、`/pages/history/` `55,898 B`、`/pages/notice-board/` `8,058 B`、`/pages/notification-test/` `33,156 B`。
- **已完成 · 独立服务器 `flowermean.com` 生产发布与在线验收（`2026-12-07 07:40:06 +08:00`）**：
  - 发布目录 `/opt/flowermean/gxs-prod-20261207-v406-r1`（应用提交 `71f5947`，服务端提交 `2cdac42`，归档 SHA-256 `c264367a359729fda604a928927f6c8c420102ecff907a5821a69841e29b72b2`），`package-lock.json` 与 `4.0.5` 一致，`SHA256SUMS`（109 项）与 `DEPENDENCY-SHA256SUMS`（139 项）全部核验通过。
  - `gxs-prod-api.service`、`gxs-prod-monitor.service`、`caddy.service`、`postgresql.service` 均为 `active`，重启后零报错。
  - 本地 API 健康检查 `127.0.0.1:18880/api/guoxiaoshao/health` 返回 `HTTP 200`（`version: "4.0.6"`，`paymentReconcileEnabled: true`）。
  - 公网 `https://flowermean.com/api/guoxiaoshao/action`：`system.ping` 返回 `HTTP 200` 与 `version: "4.0.6"`；`market.catalog`（`CN`、`compact-v1`）全量 gzip `45,815 B`（原文 `272,451 B`），`ifVersion` 命中返回 gzip `479 B`（原文 `1,369 B`，`unchanged: true`）。
  - 采集端 `/ready` 返回 `HTTP 200`（`state: "healthy"`，CN `3/3` 目标均为新鲜有效观测，`0` 过期、`0` 未知、`upstreamPaused: false`），首轮补单对账完成（`scanned: 2`、`reconciled: 2`）。
- **尚未执行（需维护者在公众平台与真机完成）**：
  - 在微信公众平台将 `4.0.6` 设为体验版，并在真机（iOS/Android）复验深浅色界面、英文切换与交互链路。
  - 生产环境真实账号支付/退款、真实微信订阅消息收信、提交微信审核及正式版发布。
