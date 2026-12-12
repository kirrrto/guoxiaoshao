---
name: 果小哨
description: 浅灰底白色托盘、六级字号、主绿操作与随主题切换的会员通行证
colors:
  background: "#F3F4F2"
  surface: "#FFFFFF"
  surface-top: "#EFF1EE"
  elevated: "#FFFFFF"
  pressed: "#E2E6E2"
  text: "#111412"
  text-secondary: "#545956"
  text-muted: "#5F6561"
  line: "rgba(17, 20, 18, 0.08)"
  primary: "#00C375"
  primary-ink: "#073C2C"
  accent-text: "#006B3F"
  warning: "#895806"
  warning-surface: "#FBF1DC"
  danger: "#A83E3E"
  danger-surface: "#FBECEC"
  pass: "#F8F9F6"
  pass-gold: "#805D26"
  dark-pass: "#1B1F1C"
  dark-pass-gold: "#E9CE9A"
  dark-background: "#0B0D0C"
  dark-surface: "#171A18"
  dark-surface-top: "#252927"
  dark-elevated: "#1F2320"
  dark-text: "#EEF2EF"
  dark-text-secondary: "#B7C0BB"
  dark-text-muted: "#9BA59F"
  dark-accent-text: "#5CE0A8"
typography:
  fontFamily: '-apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Helvetica, sans-serif'
  display: "28px / 600"
  title: "22px / 600"
  headline: "17px / 600"
  body: "15px / 400"
  sub: "13px / 400"
  caption: "12px / 400"
  weights: "400 | 600"
  lineHeights: "1.25 | 1.4 | 1.5"
rounded:
  tray: "20px"
  control: "12px"
  tile: "10px"
  pill: "999px"
spacing: "2 4 8 12 16 20 24 32 40 px"
components:
  button-primary:
    backgroundColor: "{colors.primary}"
    textColor: "{colors.primary-ink}"
  tray:
    backgroundColor: "{colors.surface}"
    rounded: "{rounded.tray}"
  pass:
    backgroundColor: "{colors.pass}"
    accent: "{colors.pass-gold}"
---

# 果小哨设计基准

> **令牌与规则以源码为准。** 颜色、字号、间距定义在 [`miniprogram/app.wxss`](miniprogram/app.wxss)；公共组件在 [`miniprogram/styles/common.wxss`](miniprogram/styles/common.wxss)；可执行约束在 [`tests/design-system.test.mjs`](tests/design-system.test.mjs)。改令牌必须同步改本文件与测试。本文件约束后续界面维护（含其他模型），不授权生产部署。

## Overview

**Creative North Star:「让布局本身来传达信息」**

果小哨是微信里的工作台：查门店取货、留意补货、记住到期。用统一的字号、留白和哨标建立辨识度。绿色强调主操作和有效的取货状态。

「查询」「小哨」「其他站点」页头统一使用「我的小哨」的透明绿色哨标 `whistle-green.png`。加载和就绪状态共用 28 × 28 px 的 `.page-mark.page-mark-glyph` 样式。

保留：主绿 `#00C375`、系统中文字体、四个原生 tab、精确 SKU、直接关注路径、影响购买/退款/授权/库存判断的事实。
拒绝：网页式通栏横线、卡片套卡片、页内自造字号、冗长规则段落、绿字大标题、字符充当图标。

本规范于 2026-11-21 按当前消费端源码重写，与 V3.7.2 界面重构一并生效。历史 shadcn 参照仅说明「层级与语义色」的思想来源，**不得**把 React / Tailwind / OKLCH / Noto Sans / Lucide 带进小程序。

## 硬规则（改界面前先读）

样式规则由 `tests/design-system.test.mjs` 检查。标题文案结合渲染场景验收，首页空选配和已选门店的对照见 `tools/ui-preview/check-retail-preview.mjs`。违反即失败，不要为了「好看一点」绕过。

1. **字号只有六级**：`--fs-display` 28 · `--fs-title` 22 · `--fs-headline` 17 · `--fs-body` 15 · `--fs-sub` 13 · `--fs-caption` 12。页面与组件的 `font-size` 只能写 `var(--fs-*)`，禁止 `clamp`、`rpx`、裸 `px`、`max()`。
2. **字重只有两种**：`400` 与 `600`。不要 `500` / `650` / `700`。
3. **行高只有三档**：`--lh-tight` 1.25 · `--lh-snug` 1.4 · `--lh-normal` 1.5。
4. **字体栈只在 `page` 声明一次**；别处不写 `font-family` / `font` 简写。等宽数字用 `font-variant-numeric: tabular-nums`（已在 `page`），货号不要换 Menlo。
5. **颜色只引用令牌**；字面色值只能出现在 `app.wxss` 的 token 定义里。深色只改 `app.wxss` 的 `@media (prefers-color-scheme: dark)`，页面不得再写一套 dark 覆盖。
6. **间距只走 `--sp-*`**：2 / 4 / 8 / 12 / 16 / 20 / 24 / 32 / 40。允许 `calc(var(--sp-N) * -1)` 与 `+ env(safe-area-inset-bottom)`。
7. **圆角只走 `--radius-*`**：tray 20 · control 12 · tile 10 · pill。
8. **托盘不投影**；唯一允许的阴影是抽屉 `--shadow-sheet`。浅色托盘无描边，靠 `--surface` 与浅灰底分层。
9. **不用 `rpx`、不用 `!important`、不用毛玻璃 blur、不用装饰性渐变**（渐变只能作为已命名令牌，如 `--pass-fill`）。
10. **按钮三级**：主 `.btn-primary`（绿底墨绿字）· 次 `.btn`（中性填充）· 文字 `.btn-text`。已退役：`btn-outline` / `btn-ghost` / `btn-neutral` / `ui-action--neutral`。
11. **图标用边框绘制或 PNG**：`ui-chevron` / `ui-check` / `ui-plus` / `ui-close`；模板里禁止 `› ✓ ＋ ✕` 等字符图标。
12. **展开入口不写「展开 / 收起 / 查看」文案**——方向标已经说明状态。
13. **触控高度**：主按钮 `--btn-height` 48px；通用点击区至少 `--tap` 44px。
14. **绿色分工**：`--green` 只做填充；可读绿字用 `--green-text`；绿底上的字用 `--green-ink`。禁止 `color: var(--green)`，禁止把标题/门店名整段染绿。
15. **标题本身要够清楚**。页面、卡片和抽屉标题默认独立呈现。常驻小字若只是复述名称、解释按钮或重复紧邻的内容，直接删除。门店和机型规格属于识别信息。扣次、退款、库存观测时间和失败原因放在对应的操作或结果处，详细规则放进已有详情。验收时对照空状态和有数据的画面，看去掉一行后用户还能否正确作决定。

## Colors

浅灰页面承托白色内容区。浅灰控件区分次要操作。

| 令牌 | 用途 |
| --- | --- |
| `--bg` | 页面与导航栏底 |
| `--surface` | 内容托盘（`.card`） |
| `--surface-top` | 托盘上的控件、选中套餐行 |
| `--elevated` | 抽屉 / 弹窗浮层 |
| `--pressed` | 按下态 |
| `--text` / `--text-2` / `--text-3` | 正文 / 次要 / 辅助 |
| `--green` / `--green-ink` / `--green-text` / `--green-soft` | 主按钮填充 / 按钮字 / 状态字 / 浅绿底 |
| `--warn*` / `--bad*` | 警示与错误，成对使用 |
| `--pass*` | 会员通行证的浅色、深色与年卡强调色 |

**会员通行证**随系统切换浅色和深色。账户区保留一枚品牌标志，权益区不重复叠放水印。文字和数字沿用页面层级。金色 `--pass-gold` 不得出现在通行证以外。有效会员与未开通权益展台共用 `.member-pass` 材质；年卡仅用金色强调剩余天数，不为整页换金皮。

深色模式跟随系统。主绿填充 `--green` 与墨字 `--green-ink` 两模式相同；其余表面与文字在 dark 块中覆盖。`theme.json` 的导航/页面底必须等于对应模式的 `--bg`。

## Typography

一张图上的字号角色必须一眼能数清：

- **Display 28**：极少用（大日期等）
- **Title 22**：页标题、账户身份、余额主数
- **Headline 17**：卡标题、套餐名、主按钮字
- **Body 15**：默认正文、列表行
- **Sub 13**：次要说明、行内动作
- **Caption 12**：脚注、标签、下限可读字

标题与数字用 `600`，说明用 `400`。不要为「更高级」加第三种字重。

## Layout

四个原生 tab 依次为查询、小哨、其他站点、我的。默认进入大陆查询，已有关注和明确选过的地区各自保存。系统文案与四个原生入口共用整套语言偏好，首次随微信语言，在「我的」可手动切换。门店与商品保持准确身份，私人输入保留原文。

页面结构：**当前状态 → 主操作 → 可展开详情**。

查询、小哨、其他站点和我的按小程序窗口的可用宽度布局。从 900px 起，主体最大宽度为 1200px。查询从左侧分别修改商品和门店，右侧在未查时展示快捷入口，查完展示结果。小哨左侧选择关注，右侧显示库存及提醒。我的将会员区与常用操作并排。窄窗口使用手机单栏。改变窗口尺寸只调整展示，保留当前选择和编辑草稿。
托盘（`.card`）是一组内容的唯一容器——**禁止托盘内再套灰色圆角小卡**。组内用 `1px solid var(--line)` 分隔。

- **查询**在首次选配前展示可查品类。图片使用随包商品图，每张图都能进入对应的配置草稿。缺图保留品类名和完整选配入口。已选的商品行与门店行分别可点。选择门店时直接显示搜索区。过期结果保留观测时间并撤下可取货指示。
- **小哨**：到期事项按「哪天到期、什么事项、何时提醒」阅读。库存关注突出真实观测与可执行动作。「定位有货」只滚动到仍然有效的可取货配置，保留原顺序。
- **其他站点**按站点选择当地配置和门店。选配卡以当前商品规格为标题，下方显示当地货号；同一机型和颜色共用包内商品图。宽窗口将选配与结果并排，窄窗口依次展示。结果显示门店当地的观测时间。「管理」可增减单家门店、设置该条关注的提醒语言。全小程序的界面语言在「我的」设置。后台监测、订阅授权和发送状态分别展示。
- **我的**将身份与语言选择放在同一行。年卡只在剩余天数上点金。展开提醒记录时才读取列表，授权异常仍在操作处显示。

窄屏（320）、浅/深色、1.3 倍字号、键盘与安全区要在离线预览与真机分别记录；本规范的 44px / 12px 是离线下限，不是微信认证。

## Elevation & Depth

分层靠明度，不靠描边叠阴影：

- 浅色：浅灰底 → 白色托盘；托盘无边框、无投影。
- 深色：`--bg` → `--surface` → `--elevated` / `--surface-top`。
- 抽屉从底部升起，使用 `--shadow-sheet`；遮罩用 `--scrim`。

主按钮按下时轻微缩放至 `scale(0.985)` 并降低透明度。动效仅用于解释状态变化，共用 `--ease` / `--ease-out` 与 `--dur-fast` / `--dur` / `--dur-sheet` 节奏：展开内容使用 `.ui-reveal`，商品图出场使用 `.ui-product-enter`，结果行与列表行依次出现使用 `.ui-stagger-item`（配合 `.ui-stagger-1` 至 `.ui-stagger-5`），仅首次出现或新结果时播放，减少动态时静止；遮罩淡入使用 `.ui-scrim-enter`，居中弹窗使用 `.ui-dialog-enter`，底部抽屉使用 `.ui-sheet-enter` 并在拖动顶栏下滑时 1:1 跟手、未过阈值平滑回弹。查询、小哨和其他站点共用绿色库存哨点 `.ui-live-dot`，仅在观测仍有效、库存确认可取货时以 2.8 秒周期轻缓呼吸；旧记录、未知状态与关注状态保持静止。开启系统「减少动态效果」后，进入/循环动画与按钮缩放/过渡全部关闭。

## Components

### 按钮与行内动作

| 类 | 角色 |
| --- | --- |
| `.btn.btn-primary` | 唯一主操作 |
| `.btn` | 次操作（中性填充） |
| `.btn-text` | 低优先级文字操作 |
| `.ui-action` | 行内小动作；`--plain` 透明底 |
| `.ui-disclosure` | 列表展开行；右侧方向标 |

禁用与加载必须同时锁住外观与处理函数。原生 `view` 充当控件时补齐 `aria-role` / `aria-label` / `aria-disabled`。

### 表单与选配抽屉

抽屉顶部显示当前商品和精确规格。仅当本机型与容量下的颜色可唯一对应到包内图片时才显示色图，保留颜色名称。保存才提交，取消保留原稿。保存中同步锁定 picker 与输入。失败保留可恢复草稿。占位用 `placeholder-class`，深浅色分别检查对比度。

### 关注卡与库存状态

先读配置身份与观测，再读动作。有货 / 无货 / 未知 / 陈旧 / 失败含义不得合并。观测时间是库存时间，不是页面刷新时间。查询、关注、监测、授权、受理、收信分步表达。

### 到期提醒

小哨首页的每一行用短月名和日号标出到期日，跨年补年份。事项名下显示一行北京时间的提醒计划，待授权、发送失败等情况在同一处给出状态。服务关闭时在列表中说明一次「仅保存」。管理页保留完整日期、授权操作和微信受理说明。

### 会员与购买

- 当前套餐以服务端 `planId` 为准，不按剩余天数猜档。
- 会员「身份页」通行证：剩余天数、有效期、三项实际权益格（已保存关注可点进关注、每配置门店数、其他站点可点进查看或升级解锁）；无可升级套餐时隐藏「升级套餐」入口。
- 非会员「解锁页」：默认展开套餐列表并默认推荐年卡；卡面随所选套餐联动展示关注配置数、每配置门店数与「其他站点 可查阅/不含」，不再重复堆砌旧三条与收起入口。
- 套餐行：名 + 时长 + 一句名额 + 价（原价删除线、日均可在窄屏隐藏）；选中行抬起为 `--surface-top`。
- 购买按钮旁只保留退款与不自动续费两句；名额细则走「名额与续费常见问题」。
- 价格、时长、名额、退款以服务端与当前条款为准。

### 公告与更新记录

普通公告在公告页。首页只提示有效维护、告警、待恢复授权与真实故障。更新公告每页 3 个版本，有「上一页 / 下一页 / 收起」按钮样式入口（见 [product-copy.mdc](.cursor/rules/product-copy.mdc)）。

## Do's and Don'ts

### Do

- 先读 [PRODUCT.md](PRODUCT.md)、本文件与 [持续检查流程](docs/IMPECCABLE_WORKFLOW.md)。
- 只引用 `app.wxss` 令牌；改公共值后跑 `node --test tests/design-system.test.mjs`。
- 让布局解释关系；规则放进折叠或帮助页；保留购买/授权/退款/时效关键句。
- 状态同时用文案 + 形态（实心点 / 空心点 / 虚线环），不只靠颜色。
- 离线预览、微信编译、真机、云端、真实收信与发布**分别陈述**。

### Don't

- 不要在页面里发明第七种字号、第三种字重、或新的圆角体系。
- 不要用重复说明、装饰徽章、网页通栏线、毛玻璃堆高级感。
- 不要为简洁删掉影响判断的事实；也不要用少采样 / 缓存资格制造「更干净」的假状态。
- 不要把 Web 字体、框架或检测截图当成原生验收。
- 不要把本规范当成生产发放、上传或合并的授权。

## 维护检查清单

改任何 WXML/WXSS 后：

1. `node --test tests/design-system.test.mjs`
2. 受影响路径的离线预览（320 / 375 / 深色）
3. 核对：首屏是否仍一眼可读；规则是否仍可访问；绿是否仍只出现在动作与就绪态

证据目录与版本说明随发布包登记；未在真机验证的项必须写明「未验证」。
