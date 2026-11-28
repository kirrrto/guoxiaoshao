# 果小哨 v4.0.0 发布说明

果小哨 v4.0.0 区分重构了「我的」页面中的非会员「解锁页」与会员「身份页」，新增商品图与列表行的轻缓出场动效，精简查询页冗余等待文案并移除空闲占位卡片，在「版本记录」同步本版更新小结，同时解除消费端工程的旧版云开发目录绑定并禁止消费端 AppID 回退至 `wx.cloud`。个人云服务器（`flowermean.com` / `gxs-prod-20261129-v400`）已同步升级至 `4.0.0` 并完成后台采集双栈自愈与 30s 刷新调优；`4.0.0` 消费端代码包已通过微信开发者工具 CLI 上传至开发版（总包 `1,348,241` 字节 / `1.3 MB`，主包 `1,209,425` 字节 / `1.2 MB`），完整改动随本版提交推送至 GitHub。**正式发布仍需在微信公众平台设为体验版并完成本版微信后台质检复测、体验版真机验证（含虚拟支付收银台与订阅消息实际收信）及发布审核。**[README](../README.md)

本次消费端源码指纹为 `sha256:e5471f292bc9edb9e32ece1da68f86df8a1eaa0694a019283422656f3f89d3e7`，供微信后台质检关联本包。

## 页面与权益

- **非会员「解锁页」**：进入「我的」即展开周卡、月卡、年卡套餐并默认推荐年卡（上下文购买独立实验开关开启时除外）；黑金通行证卡片随所选套餐联动展示关注配置数、每配置门店数及「其他站点 可查阅/不含」，保留日均参考价、退改/不自动续费两句条款与「名额与续费常见问题」入口。
- **会员「身份页」**：剩余天数以主数字突出展示（年卡保留暖金），通行证底部由两格扩展为三格（已保存关注可点进关注、每配置门店数、其他站点可点进查看或引导升级解锁），无可升级套餐（如年卡）时自动隐藏「升级套餐」入口。
- **查询、小哨与站点界面精修**：新增 `.ui-product-enter`（商品图出场）与 `.ui-stagger-item`（列表依次出现）动效（开启「减少动态效果」时保持静止）；「查询」页仅在慢请求时提示进度文案，空闲时不展示空的「门店取货结果」占位卡，查询过程中展示骨架行；「小哨」与「其他站点」同步补齐轻缓出场动效，站点排列保持美国、香港、台湾、日本。
- **多语言与版本记录**：同步补齐新增界面文案及 `4.0.0` 更新公告的英文词典（`tools/i18n/source/account.js`、`common.js` 并重打包 `miniprogram/i18n/en.js`）。
- **独立服务器工程解耦与直连锁定**：移除 `project.config.json` 中失效的 `cloudfunctionRoot` 绑定，在 `preview-server.js` 中将开发者工具空 `envVersion` 按 `develop` 识别并直连 `https://flowermean.com`，在 `app.js` 中禁止消费端 AppID 静默回退 `wx.cloud`。

## 用量与回退

- 本仓内 `cloudfunctions/` 与 `tools/collector/` 仅同步版本号 `4.0.0`，未改动核心接口契约或数据库表结构；所有套餐价格、时长、配置与门店名额仍完全以服务端返回的 `priceFen` 与 `limits` 为准。
- 独立个人服务器 `flowermean.com` 已部署至 `/opt/flowermean/gxs-prod-20261129-v400` 并更新 `apple-client.cjs` / `monitor-daemon.cjs` 后台双栈 `v6 <-> v4` 自动切换及 `30s` 采样周期调优；服务端保留 `/opt/flowermean/gxs-prod-20261128-v396-r5` 目录及 `/var/tmp/gxs-runtime-backup-20261129.json` 运行时文档备份供秒级切回。
- 非会员进入「我的」即可看到套餐。开启 `growthEvents` 时，`offer_viewed` 曝光会在首次可见时记录，并按账户、套餐、上下文去重；默认推荐年卡不适用于上下文购买推荐。
- 前端回退时恢复 `v3.9.6` 小程序包即可。

## 本包验收

- **全量自动化测试与源码校验**：`npm test` 共 **2,262** 项全部通过（基线 2,254 项 + 新增 `tests/membership-unlock-frontend.test.mjs` 6 项 + 新增 `tests/shanghai-preview-transport.test.mjs` 2 项），0 失败、0 跳过；`npm run check`（`tools/check-source.mjs`）0 错误；`node tools/build-monitor.mjs --check`、`node tools/catalog/build-market-catalog.mjs --check`、`node tools/i18n/build.mjs --check` 全部通过。
- **微信开发版 CLI 上传回执（`output/upload-4.0.0.json`）**：`cli upload -v 4.0.0` 退出码 `0`；总上传包 `1,348,241` 字节（`1.3 MB`），主包 `1,209,425` 字节（`1.2 MB`），分包 `/pages/deadlines/` `22,034`、`/pages/guide/` `21,672`、`/pages/history/` `55,867`、`/pages/notice-board/` `7,995`、`/pages/notification-test/` `31,248` 字节。
- **独立服务器（`flowermean.com` / `gxs-prod-20261129-v400`）**：`verify-prod.cjs` 18/18 项通过；上线后实测 `https://flowermean.com/api/guoxiaoshao/action` 返回 `version: 4.0.0`（200），`gxs-prod-monitor.service` 6 个活跃门店组以 30s 周期连续运行 126 批次（0 报错、0 警告、0 熔断，观测年龄 18–21s）。
- **离线 Chromium 全量 UI 预览检查（非微信原生实测）**：
  - CI 全分组检查全部 0 失败：`v343`（浅/深色各 `156/156`）、`v350`（常规与大字号浅/深色共 `4×102` 全部 0 失败）、`check-retail-preview`（`96/96` 0 失败）、`v2`（浅/深色各 `318/318`）、`stock`（浅/深色各 `39/39`）、`nudge`（浅/深色各 `9/9`）、`admin`（浅/深色各 `18/18`）、`markets`（`90/90`）、`language`（`54/54`）、`membership-native`（浅/深色各 `100/100`、1.3 倍大字号与 `native-tabs` `400/400`、`8/8` 自检）、`desktop`（`36` 张快照、`84` 个分栏用例）、`sheets`（`105` 张快照、`432/432` 用例）与 `baseline`（浅/深色 `84/84`、`native-tabs` `273/273`、对比度浅/深各 `105/105`）。
- **微信本地编译器校验**：在 `miniprogram/` 下使用微信开发者工具内置 `wcc` 与 `wcsc` 批量编译全部 13 个 WXML（含 `i18n/render.wxs`）与 16 个 WXSS，均退出码 `0`。
- **未验证项**：真机页面布局与手势、真实虚拟支付收银台签名与回调、订阅消息实际发送与收信、微信后台质检复测（`config/wechat-quality-findings.json` 中 4 个历史 open finding）均**未验证**，待体验版实测与提审前逐项核验。
