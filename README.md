<div align="center">

<img src="resource/icon.png" alt="MaaPetit" width="220" height="220" />

# MaaPetit

**简体中文** · [English](README.en.md)

✨ 一款《星布谷地》（Petit Planet）游戏小助手 ✨

[![版本](https://img.shields.io/github/v/release/architect9331/MaaPetit?include_prereleases&label=release&color=2f7d57)](https://github.com/architect9331/MaaPetit/releases)
[![Stars](https://img.shields.io/github/stars/architect9331/MaaPetit?color=d6a24a)](https://github.com/architect9331/MaaPetit/stargazers)
[![下载量](https://img.shields.io/github/downloads/architect9331/MaaPetit/total?color=4a9f76)](https://github.com/architect9331/MaaPetit/releases)
[![平台](https://img.shields.io/badge/platform-Windows%2010%2F11%20x64-237483)](https://github.com/architect9331/MaaPetit/releases)
[![QQ用户群](https://img.shields.io/badge/QQ用户群-1131051992%20%7C%201139251633-4c8bf5)](#交流与反馈)
[![许可](https://img.shields.io/badge/license-AGPL--3.0--only-54665e)](LICENSE)

基于图像识别与 MaaFramework 构建，覆盖《星布谷地》日常领奖、3D 自动寻路、多场景自动钓鱼、常驻探索辅助，以及农作物、花朵杂交与料理食谱三大内置规划工作台。

Powered by [MaaFramework](https://github.com/MaaXYZ/MaaFramework) & [MXU](https://github.com/MistEO/MXU)

[下载最新版](https://github.com/architect9331/MaaPetit/releases) · [用户手册](docs/manual.md) · [更新日志](CHANGELOG.md) · [构建指南](BUILDING.md)

</div>

## 下载与安装

前往 [Releases](https://github.com/architect9331/MaaPetit/releases) 下载 **Windows x64 运行包**（`MaaPetit-v*-win-x86_64.zip`），完整解压到不含特殊权限限制的文件夹后启动 `MaaPetit.exe`。

[已有 Mirror酱 CDK？前往 Mirror酱高速下载 →](https://mirrorchyan.com/zh/projects?rid=MaaPetit&source=maapetit_readme)

首次使用请参阅[快速开始](docs/manual.md#快速开始)，选择 16:9 窗口或 16:10 全屏配置，并核对游戏按键与任务预设。客户端支持 Mirror酱 与 GitHub（含自定义镜像站）在线增量更新。

## 功能一览

- 📅 **日常与福利**：一键完成飞件箱、活动中心签到与领奖、络米足迹手册、万象收藏、星空街市每日交游与兑换码兑换；支持游戏自动启停，纯界面领奖任务可在后台运行。
- 🗺️ **3D 自动寻路**：追踪地图信标自动奔跑、翻越障碍与绕行栈桥，可一键找艾莎莎尼传送至星空街市，或自动前往任意指定友邻身边。
- 🎣 **多场景自动钓鱼**：
  - **海岸巡逻**：内置离线 AI 识别全天候海域、木码头与普通/金边鱼影，沿海岸线往返巡逻并贴边绕过木码头，支持按全部 / 金边优先 / 仅金边筛选鱼影、闭环瞄准抛竿收线与遇尽头自动掉头续跑。
  - **星空街市绕桥**：围绕街市拱桥四个桥角点位按 H 形路线往返巡航，支持运河专属识鱼、抢鱼回避与浮漂防游走实时收竿。
  - **定点钓鱼**：自动瞄准鱼影抛竿、咬钩提竿、红线防断线、自动跳过新图鉴气泡、零饥饿自动吃食物并汇总本轮渔获。
- 🧭 **常驻辅助**：支持快捷键（默认 `F9`）与鼠标侧键随手启停，提供独立分类管理弹窗，内置自动对话（可避开友邻功能菜单与黑名单词）、自动拾取（支持雪球屏蔽与黑白名单）、自动提竿、自动吃食物（饥饿值归零与力气不足双轨识别）、自动跳跃、自动赶海、自动捕虫、星空街市自动节奏挑战、辅助做菜、足迹手册自动领取与万象收藏自动领取共 11 项辅助。
- 🌱 **农作物与堆肥规划工作台**：涵盖 17 种作物与 68 种焕彩果王（含 17 种稀有材质）的九宫格颜色诱变速查与保底计数、肥料桶隐藏 N-P-K 零溢出凑档计算器、格连菜市 12:00 / 20:00 行情与串门出货收益试算，以及 153 种果实图鉴与 1–12 级升级路线追踪。
- 🌸 **花朵杂交工作台**：覆盖常驻、星海与赛季全花系，提供多代配方反查、空间 + 数量双约束排阵求解器（支持地形涂抹、防串色与次日产出期望分布估算）及本地收集进度追踪。
- 🍳 **料理食谱工作台**：收录全量 165 道料理（简单菜 / 招牌菜 / 宴客菜 / 自由烹饪 / 秘制菜 / 奇迹盛宴 / 神秘料理），支持按分类、厨具、品质、恢复力气、基础售价与 Buff 触发概率多维速查、宽屏双栏手头食材反查与本地图鉴收集追踪。
- ⏱️ **状态看板与多主题**：提供中英双语界面、06:00 日切与格连菜市刷价倒计时、浅色/深色模式与 8 套内置配色主题，以及定时执行与运行结果推送。

![MaaPetit 主界面：日常任务、快捷工作台、常驻辅助与运行日志](docs/images/overview-light.png)

<details>
<summary>🎣 看看自动钓鱼与常驻辅助</summary>

![海岸巡逻自动钓鱼：鱼影目标策略、自动吃食物与渔获统计](docs/images/fishing-coastal.png)

![常驻辅助：11 项探索与生活辅助开关，支持快捷键一键启停](docs/images/resident-assist.png)

</details>

<details>
<summary>🌱 看看农作物与堆肥规划工作台</summary>

![农作物工作台：17 种作物与 68 种焕彩果王九宫格诱变速查与保底计数](docs/images/crop-workbench.png)

![肥料桶 N-P-K 计算器：隐藏配比与零溢出凑档方案一键填入](docs/images/crop-fertilizer.png)

</details>

<details>
<summary>🌸 看看花朵杂交工作台</summary>

![花朵杂交工作台：空间与数量双约束排阵计算器](docs/images/flower-workbench.png)

</details>

<details>
<summary>🍳 看看料理食谱工作台（全量 165 道）</summary>

![料理食谱工作台：全 165 道料理分类计数、Buff 触发概率与碎钱售价速查](docs/images/cooking-workbench.png)

![手头食材反查：宽屏双栏勾选食材，右侧实时展示立即可做与差 1 种食材料理](docs/images/cooking-pantry.png)

</details>

<details>
<summary>🌙 看看深色主题与多套配色</summary>

![深色主题主界面](docs/images/overview-dark.png)

![外观设置：多语言、昼夜主题与 8 套内置强调色](docs/images/settings-appearance.png)

</details>

## 使用说明

完整配置步骤、各任务说明、三大工作台用法与常见问题排查统一收录在[用户手册](docs/manual.md)，欢迎按需查阅：

[快速开始](docs/manual.md#快速开始) · [主界面怎么用](docs/manual.md#主界面怎么用) · [日常领奖与福利](docs/manual.md#日常领奖与福利) · [自动钓鱼](docs/manual.md#自动钓鱼) · [常驻辅助](docs/manual.md#常驻辅助) · [内置规划工作台](docs/manual.md#内置规划工作台) · [常见问题](docs/manual.md#常见问题)

## 参与开发

欢迎提交代码、分享实机截图与使用反馈。开发环境与打包流程见[构建指南](BUILDING.md)，模块架构与目录说明见[架构文档](docs/architecture.md)。

## 交流与反馈

- 💬 **用户 QQ 群**：**1131051992**（1 群） / **1139251633**（2 群）  
  使用问题、功能建议、实机截图反馈与闲聊摸鱼，欢迎加入交流（任选其一即可）。
- 👨‍💻 **开发 QQ 群**：**1136899996**  
  这是干活群，欢迎开发者加入一起造轮子！（仅限技术讨论、代码贡献与开发调试，日常使用问题请去用户群哦）

也可以直接提交 [GitHub Issue](https://github.com/architect9331/MaaPetit/issues) 反馈问题或建议。

如果 MaaPetit 帮你省下了时间，欢迎点个 [⭐ Star](https://github.com/architect9331/MaaPetit) 支持我们！

## 致谢

- [MaaFramework](https://github.com/MaaXYZ/MaaFramework)：自动化框架。
- [MXU](https://github.com/MistEO/MXU)：桌面客户端基础。
- [Mirror酱](https://mirrorchyan.com/zh/projects?rid=MaaPetit&source=maapetit_readme)：高速下载与更新分发。
- [XXB](https://github.com/mywen35-beep/XXB)：钓鱼咬钩图标与红线张力检测思路参考。
- [MaaCommonAssets](https://github.com/MaaXYZ/MaaCommonAssets) / [PaddleOCR](https://github.com/PaddlePaddle/PaddleOCR)：OCR 模型。

感谢参与开发、反馈问题和分享实机样本的朋友！

<a href="https://github.com/architect9331/MaaPetit/graphs/contributors">
  <img src="https://contrib.rocks/image?repo=architect9331/MaaPetit" alt="Contributors" />
</a>

## Star History

<a href="https://www.star-history.com/#architect9331/MaaPetit&Date">
 <picture>
   <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=architect9331/MaaPetit&type=Date&theme=dark" />
   <source media="(prefers-color-scheme: light)" srcset="https://api.star-history.com/svg?repos=architect9331/MaaPetit&type=Date" />
   <img alt="Star History Chart" src="https://api.star-history.com/svg?repos=architect9331/MaaPetit&type=Date" />
 </picture>
</a>

## 开源许可

本项目代码采用 **[AGPL-3.0-only](LICENSE)**。第三方组件及素材的许可与来源见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) 和 [licenses/](licenses/)。
