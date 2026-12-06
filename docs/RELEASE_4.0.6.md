# 果小哨 v4.0.6 发布说明

本版是基于全仓库代码审查与线上 PostgreSQL 实测体检完成的常规补丁更新，完善了深色模式适配与 383 款大陆商品的全量英文翻译，并加固了后端事务并发、会员多档升级排序、支付会话稳定性、库存监测时钟偏移自愈及到期提醒瞬时重试能力。当前 `v4.0.6` 仅完成本地源码构建、单元测试、设计规范与离线 Chromium 深浅色检查；**尚未执行** Git 提交推送、微信开发者工具上传编译、真机验收、独立服务器 `flowermean.com` 部署切换、真实微信收信与正式版微信质检。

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

## 用量、时效与迁移回退说明
- **读写与时效**：`users.js` 跨自然日且当日未产生奖励时跳过多余的 `listLedger` 扫描，`query-alternatives.js` 合并为单次 `getProducts` 批量读取，`notification-test.js` 在真实时钟下复用有界 `WeakMap` 发送器缓存；所有改动不减少监测采样、不遗漏 `unknown` 状态、不缓存发送资格。
- **兼容与回退**：全部接口协议、数据库集合与现有线上 `4.0.5` 数据完全向后兼容，无破坏性 Schema 变更；如需回退，可直接切回上一版发布包与服务端目录，无需数据回滚。

## 验收与未验证项（分级记录）
- **已完成（本地源码 / 单元测试 / 离线 Chromium 预览）**：
  - 监控端镜像同步检查（`node tools/build-monitor.mjs --check`）、双语词典构建检查（`node tools/i18n/build.mjs --check`）、海外目录检查（`node tools/catalog/build-market-catalog.mjs --check`）。
  - 静态检查（`npm run check`）与全量自动化测试（`npm test`，含新增回归测试 `tests/audit-hardening-and-i18n.test.mjs`）。
  - 离线 Chromium 预览布局检查与浅色/深色主题对比度检查（`tools/ui-preview/check-layout.mjs`、`check-theme-colors.mjs`）。
  - 本地发布前检查（`node tools/release/check.mjs`，`sourceChecksPassed: true`，源码指纹核对通过）。
- **尚未执行（需维护者确认后另行操作）**：
  - 微信开发者工具编译、真机 iOS/Android 验收与微信公众平台体验版上传。
  - 个人独立服务器 `flowermean.com` 新版本发布切换（含服务层 `postgres-documents.cjs` 与 `apple-client.cjs` 专项改进）。
  - 生产环境真实账号支付/退款、真实微信订阅消息收信与正式版微信质检。
