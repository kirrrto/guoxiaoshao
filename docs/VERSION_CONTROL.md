# 版本基线与发布回退

当前源码版本和验收进展见[仓库首页](../README.md)。历史版的代码和验收记录可按对应 Git 提交查阅。

仓库已同步到 [kirrrto/guoxiaoshao](https://github.com/kirrrto/guoxiaoshao)，GitHub Actions 已实际运行。本地提交、远端提交、云函数部署、前端上传、审核和正式发布分别记录，不能相互替代。

## 版本更新

根 package.json、根锁文件、三个云函数的包和锁文件、前端 config/version.js、README 与对应 RELEASE_<版本>.md 使用同一版本。服务端 system.ping 从包版本读取。发布检查拒绝这些文件的版本漂移。当前发布说明保存在 `docs/`，已移出的历史发布说明可在 Git 历史中查阅。

1. 安装根目录和三个云函数的锁定依赖。
2. 后端共享代码修改后执行 `node tools/build-monitor.mjs`，不直接改生成文件。
3. 执行 `node tools/build-monitor.mjs --check`、`npm test`、`npm run check`、`node tools/release/check.mjs`。
4. 按修复分组提交，推送并核对远端 commit 和对应 Actions 结果。
5. 发布个人服务器时，配对私有适配层和本仓库的业务源码提交。将校验过的归档解到独立目录。切换后核对 API、采集进程的实际工作目录和源码哈希，查看已关注目标最近一次成功采样时间，并确认旧云定时器仍停用。
6. 上传消费者前端并完成真机验收，再按微信流程审核、发布。源码标签不证明真机验收或前端发布已完成。

需要核验旧版云部署时，下载三个云函数到同一个目录，然后执行 `node tools/release/verify-deployment.mjs --download-dir <目录> --out <报告.json>`。该只读检查比对实际 JS/JSON 内容及包元数据，识别同版本旧代码、遗漏函数和额外旧运行文件；云控制面 config.json、云安装可能改写的 lock 文件及 node_modules 不参与哈希。运行配置、触发器、实际安装依赖与业务结果仍须单独核实。不能把源代码检查报告的 `passed=true` 当作 `publicationReady=true`。

## 文件与证据

.env、私钥、project.private.config.json、node_modules/、output/ 不进入 Git。密钥值和签名下载地址不得写入验收记录。Git 保存脱敏文本、检查结果和哈希；原始云函数归档保存在发布者本地安全位置。

历史记录：2026-09-16 曾以 `06b6a57` 保存完整工作区并标记 v1.1.2，随后有 v1.1.3 等源码快照；旧快照不代表当前线上状态。

## 回退

先保存当前工作和云函数归档，在隔离目录检出目标提交，不用 git reset --hard 覆盖未提交工作。代码回退不会自动回退数据库、会员订单或已发消息。

- 1.1.6 起已有按来源订单记录的权益账本。存在在途支付或新账本后，不可用只写 expiresAt 的旧版覆盖，见 [支付回退说明](archive/releases/RELEASE_1.1.6.md#回滚注意事项)。
- v1.4.1 库存确认状态新增兼容字段，旧记录可继续读取，无需批量改写用户数据。回退旧算法会重新带回中断确认和短暂抖动问题，应优先向前修复。
- 消息已经开始发送而结果不确定时，不可清空状态或手动返还次数来强行重试，避免重复发送。
- 只更新本项目的三项函数，不删除共享环境中的其他函数、索引、数据或触发器。
