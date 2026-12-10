# 果小哨 Logo 生成记录

## 2026-12-10 · 4.0.8

内置 ImageGen 提供两张定稿，一张为透明的绿色口哨，另一张为绿底白哨头像。两张均保留向右上方的哨口、叶片、两道声线与哨身圆孔。生成文件名及原图 SHA-256 收录在同目录的 `logo-manifest.json`。

导出工具从透明图提取轮廓，过滤边缘的低透明度噪点，在正方形内留约 6% 的单侧余白，将 512 像素灰度蒙版存入 `whistle-mask.png`。头像按生成图的明暗覆盖度映射为品牌绿和白色，保留独立的头像构图，得到 `logo-mint-master.png`。仓库仅保留可复现的两张母版。

```sh
node tools/assets/prepare-logo.mjs
```

以上命令从母版导出 512 像素平台图、144 像素分享图，以及 81 像素透明页眉和小哨页签，刷新清单中的实际尺寸、字节数及哈希。更换定稿时，可依次传入头像原稿与透明原稿两个 PNG 路径。若 144 像素分享图的内容变化，请将 `miniprogram/utils/share.js` 中朋友圈缓存文件名更新为新图 SHA-256 的前 12 位。分享菜单回归会校验这个值。

## 2026-09-16 历史版本

生成方式：内置 ImageGen 图像编辑。日期：2026-09-16。

输入一为前一版白色口哨、叶片与声音线图标。输入二为用户提供的微信图标照片，原文件名 `b7582afc0b212f35f00be85c5182ab47.jpg`，仅作轻微边缘高光与浅厚度参考。该 JPEG 内含 MPO 标记；提交前只进行 PNG 格式转换，没有改变构图。未将用户参考照片放入源码包。

最终输出文件：`exec-b5436bbf-7293-4dc9-ae74-9988a066ca29.png`，原样复制为 `logo-mint-master.png`。

## 最终提示词

Edit image 1 as the FINAL 果小哨 app icon. Image 2 is the user's exact intended MATERIAL reference: a familiar WeChat icon with very SUBTLE soft edge sheen and very shallow depth, still primarily a simple green background and flat white symbol. Preserve the white whistle+leaf+two rays geometry from image 1 exactly, no chat bubbles. Apply ONLY a restrained surface treatment to the green rounded-square tile: a smooth very slight brighter-green top to deeper-green bottom transition centered around brand hue #00C375, a thin soft pale-green highlight along upper curved rim, a hairline darker-green lower rim suggesting barely-there thickness. White whistle stays near-flat matte white with just a whisper of mint at bottom, no beveled 3D sculpture, no internal glass rendering or refraction. The whole icon must look clean, readable and simple like the user reference, not a glass object or shiny toy. Straight front view, no perspective. Green tile should extend to the image edges at the midpoint of all four sides; only outside the rounded corners use perfectly uniform #F0FBF6 background. NO wide white margins, checkerboard, transparent effects, texture, glitter, chrome, glossy emerald jewel, heavy highlights, lens distortion, hard shadows, text or watermark. One square production app icon.

## 实际结果检查

最终图标保留少量浅薄荷外边距，未完全执行提示词中的边缘出血要求；实际接入时按完整正方形等比显示，没有切掉叶片、声线或口哨。采用不透明 PNG，避免透明棋盘格伪影。36px 小尺寸高光较弱，白色主体仍可区分。旧版过度玻璃雕塑图未作为正式 Logo 接入。
