# 果小哨 v3.9.6 发布说明

v3.9.6 提升小程序启动速度与登录状态保持、精简查询与状态提示，并全面加固独立高速服务器（`https://flowermean.com`）直连、原生 HTTP/2 采样与虚拟支付对账稳定性，同时在「版本记录」同步本版更新小结。正式发布仍需完成本版微信后台质检与真机核验，并在版本管理提交审核。[README](../README.md)

本次消费端源码指纹为 `sha256:65f4751def420e23f3245b32f923462bba208fccb77091497206512dd03cdeb8`，供微信后台质检关联本包。

## 版本记录与界面精简

- **「版本记录」新增 `3.9.6` 更新小结**：[release-notes.js](../miniprogram/config/release-notes.js) 首条补充 `3.9.6`「启动提速与提示精简」用户摘要，并在 [common.js](../tools/i18n/source/common.js) 与打包字典中同步完整英文对照翻译。
- **查询页与通知横幅精简**：移除“部分门店复用近期核实结果”冗余黄条与标题切换；在 [cloudbase-repo.js](../cloudfunctions/gxs_api/lib/repo/cloudbase-repo.js)、[monitor-readiness.js](../cloudfunctions/gxs_api/lib/monitor-readiness.js) 与 [query-notice.js](../miniprogram/utils/query-notice.js) 中解耦前台 `queryUpstreamState` 与后台监测冷却态，并在前台查询成功后自动刷新通知栏，消除后台冷却导致的「取货接口状态异常」误报。
- **冷启动与首屏加速**：`store.js` 落盘裁剪并自动迁移精简目录缓存字段（`compactCatalogRaw`），`App.onLaunch` 非阻塞预热首屏请求，`query` 页按需懒加载非启动模块并免除 `30s` 新鲜期内账户重锁闪烁。

## 直连性能与服务端加固

- **移除隐式 CloudBase 回退与 7 天长效会话**：未生效 `request合法域名` 时立即返回可识别的 `request_domain_not_configured` 错误；独立网关 Bearer Token 默认有效期延至 7 天并兼容旧 15 分钟令牌；`system.ping`、`catalog.get`、`market.catalog` 免登录直通与 `allowSharedPaymentCache`、`mine` 下单前会话锁定、`xpay_*` 与加密多 `<List>` 推送兼容保持完备。
- **独立服务器原生 HTTP/2 与 PostgreSQL 优化**：苹果取货上游全面采用池化 `node:http2` 避开 `undici` WAF `541`，双栈隔离与自适应采集平稳控频；`listReconcileOrders` 收口 30 天外未支付历史订单对账噪音，PostgreSQL 命中主键与 btree 索引。

## 本地验收与回退

- 移除临时本地覆盖配置，保持 `urlCheck: true` 与发布校验门禁通过（其中已知质检项真机复测记录待真机核验后补录）。
- 服务端采用不可变目录原子软链切换，保留历史目录供秒级回退；Phase-1 过渡期服务端继续兼容已发版老客户端协议。
