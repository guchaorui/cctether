# cctether

**开工前先读 `docs/SPEC.md` 和 `docs/HANDOFF.md`。**
- SPEC 是需求原文加方案，是唯一的施工图。
- HANDOFF 是交接，写着现在做到哪、下一步做什么。
- 主人自己的环境和部署细节在 `CLAUDE.local.md`。这个文件不进仓库，会自动加载。

这里只写概况和规矩。和 SPEC 不一致时以 SPEC 为准，并把这里改对。

## 项目概况

- cctether = 浏览器插件 + 跑在 Claude Code 那台机器上的常驻服务（MCP）。
  - 插件主动连到服务。服务把读页面、截图、点击、输入、看控制台和网络请求这些能力，交给 Claude Code 用。
  - 全程走用户自己的连接，不经过 Anthropic 的中转服务器。
- 起因：官方 Claude in Chrome 插件要经过 Anthropic 中转。主人的 Mac 有时连不上 Claude，这条链就断了。
- 要开源（MIT），给有同样需求的人用。所以不能写死主人的环境，界面和 README 都要中英双语。
- **当前：第二阶段全部做完，已公开发布（npm、GitHub、Chrome 应用商店），现在是 0.16.0（2026-11-27：0.6.2 让开着的会话在服务升级后拿到新工具，0.7.0 加了 `drag`，0.8.0 加了 `upload_file`，商店 0.8.0 当天过审；0.8.1、0.8.2 是在干净的 Ubuntu 上从头装一遍以后修的，主要是 systemd 服务里上传被拒；0.8.3 让安装向导和 `check` 主动发现上传文件夹用不了；2026-11-28 的 0.9.0 加了 `mute_tab`，商店 0.9.0 于 2026-11-29 过审；2026-12-02 的 0.9.1 让截元素时按 2 倍出图，并修了大截图在 `cctether mcp` 里被丢；2026-12-11 的 0.10.0 让 `network_requests` 能只看头、给出 cookie 的名字和过期时间，值一律不给；2026-12-15 的 0.10.1 让服务端把结果里网址的账号密码一律换掉；2026-12-22 的 0.10.2 能读开放的 shadow DOM；2026-12-25 的 0.11.0 修了一次全面检查查出来的问题，`type` 能往网页终端和代码编辑器里打字，商店当天过审；同一天的 0.11.1 修了拖动停在半路时的问题，其中一个会让 Chrome 崩溃；同一天的 0.12.0 让 `read_page` 能从某段文字读起、`network_requests` 能只要正文、`type` 能读文件，并把重名报错和框里的 PDF 说清楚；2026-12-26 的 0.13.0 让用过不止一页的会话每次都要写明 `tab`，`find` 会指出只在参数里提到某网站的链接；同一天的 0.13.1 只改服务端，让和 `wait_for` 一起发出的截图、读取等它有了结果再做；2026-12-28 的 0.13.2 让 Chrome 的警告页上也能断开调试、说清打不开的网页是谁拦的、分页处不露账号密码；同一天的 0.14.0 让 `read_page` 能带上链接的网址；2026-12-29 的 0.15.0 是「点得准」：能说「写着 disk-1 的那一行的 Edit」，一段字只是按钮上的一部分就不点，网页把一行换成别的记录以后旧编号作废；同一天的 0.16.0 是小心模式：会显示密钥的页面，先打开它，之后只给认得的普通字，截图换成示意图）。新对话从 `docs/HANDOFF.md` 第零节开始，后续优化的候选清单在第二节。**

## 仓库结构

```
extension/          浏览器插件：MV3，零依赖，不打包，用户能直接「加载已解压的扩展程序」
  background/       service worker：main.js → app.js（总调度）、connection.js + crypto.js（连接和加密）、
                    tabs.js（标签组范围）、debugger.js（调试器）、netinfo.js（网络请求的脱敏和明细对应，纯函数）、page-scripts.js（在页面里跑的库，含同源 iframe）、words.js + vocab.js（小心模式：哪些字给出去，纯函数和词表）、said.js（每句话里哪些字是网页的）、careful.js（哪些标签页是小心的）、tools/（26 个工具；careful.js 是小心模式的唯一出口，sketch.js 画示意图）、badge.js（图标）
  popup/ options/   弹窗、设置页；文字全在 shared/strings.js（中英）
  shared/           contract.js（后台和界面之间的约定）、pairing.js（连接码）、i18n、ui.css
  icons/            图标；源文件和生成脚本是 scripts/icons.mjs
server/             npm 包 cctether：bin/cctether.js 命令行；src/ 里 gateway（插件入口）、control（控制入口）、
                    mcp、shim（cctether mcp）、listwatch（服务换版本后通知客户端工具清单变了）、daemon、protocol、config、tools（工具定义，唯一来源）、evalfile（evaluate 读脚本文件）、uploads（upload_file 和 `type` 的 `file` 读上传目录）、retry（没等到结果时该不该说「再试一次」）、logins（结果里网址的账号密码换掉）、
                    setup（安装向导）、check（自检）、system（探测 npm/systemd/claude）、text（setup 和 check 的中英文案）
test/e2e/           端到端测试：无界面 Chrome for Testing + 插件 + 服务；lib/ 是自写的 CDP 客户端和 Chrome 启动器。按主题分文件：
                    mouse（点击）、pictures（截图和视口）、keyboard（打字、清空、终端）、loading（打开网页、等待）、reading（读页面）、links（带网址的正文、拆开的账号密码）、choosing（点得准：按钮的名字、`row`、旧编号）、careful（小心模式：每个工具在放满假密钥的页面上走一遍）、
                    sessions（多个会话、暂停、标签页范围）、ui（弹窗和设置页）、tools（其余工具）、warnings（Chrome 的警告页、打不开的网页）、fullstack、security、harness
docs/               SPEC（施工图）、HANDOFF（交接）、install-mac.zh-CN.md（Mac 安装步骤）、
                    connect.md / connect.zh-CN.md（各种连法）、setup-with-claude.md / .zh-CN.md（让 Claude 帮别人装的提示词）、
                    PROTOCOL.md（协议说明，英文）
deploy/             通用部署示例（Caddy、systemd），不放主人的真实配置
scripts/            e2e.sh（跑端到端测试）、icons.mjs（生成图标）、screenshots.mjs（界面批量截图，输出到 screenshots/，不进仓库）、
                    pack-extension.mjs（打插件 zip 到 dist/，可复现；--flat 打商店用的）、store-images.mjs（商店宣传图）
store/              Chrome 应用商店要填的内容（listing.md 中英）和宣传图（images/）
.github/workflows/  ci.yml（每次 push 跑测试和打包）、release.yml（推 v* 标签：跑测试、发 npm、建 Release 草稿）
README.md / README.zh-CN.md / SECURITY.md / PRIVACY.md   给用户看的说明（README 中英文，其余英文）
```

## 命令

- 服务端单元测试：`cd server && npm test`（约 2 分半）
- **浏览器测试默认放到主人的 Mac 上跑**（主人 2026-12-25 定的）：前面加 `mac-test`，用 `scripts/e2e.sh` 起（每个文件一个进程、一起跑，各打一行结果）。
  - 全套（3–6 分钟；在开发机上一个一个跑要 25 分钟以上）：`mac-test --mac --artifacts test-logs --timeout 900 bash scripts/e2e.sh`
  - 只跑几个文件：`mac-test --artifacts test-logs bash scripts/e2e.sh mouse pictures`；只跑名字对得上的几条：`… bash scripts/e2e.sh 'mouse::another row'`；除了这几条都跑：`'mouse::!another row'`（两份合起来就是整个文件，可以拆开同时跑；全套里最慢的 `sessions` 已经自动拆成三份）
  - 每个文件的完整输出在 `test-logs/<文件名>.log`（不进仓库）。没过的先看这里；同一时间只跑一个，后跑的会盖掉前一次的。
  - 跑的是命令发出那一刻工作区里的代码。退出码 69 = Mac 没连着，75 = 连接断了、结果不算，重跑；1 = 有没过的。
  - Mac 正忙时会排队，所以放后台跑，不干等。全套用 `--mac`：Mac 没连着就报错，不会悄悄落到开发机上跑 25 分钟。
- **必须留在开发机（Linux）上跑的**，直接 `scripts/e2e.sh …` 或 `node --test …`，不加 `mac-test`：
  - 有界面的：Mac 上不弹窗口。先 `Xvfb :97 -screen 0 1280x900x24 -nolisten tcp &`，再 `CCTETHER_HEADED=1 DISPLAY=:97 scripts/e2e.sh tools`（tools 里多测 1 项弹框，其余文件也能这样跑）。
  - 指定 Chrome 或 Node 版本的（比如和 GitHub 上一样的 Chrome 稳定版、Node 22）：`CHROME_PATH=… scripts/e2e.sh`。
  - 要用工作区以外的文件的（`/tmp` 里的试验脚本、旧版本的副本、新旧版本混着测）：`mac-test` 只带工作区里的文件过去。
  - 可能吃光内存的试验：不拿主人的 Mac 冒险，在开发机上用 `systemd-run --user --scope -q -p MemoryMax=2G -p MemorySwapMax=0` 包起来跑。
  - 服务端单元测试不是浏览器测试，也留在开发机上：有几项测的是 Linux 的 systemd 和沙盒。
- 界面截图：`mac-test --mac --artifacts screenshots --timeout 540 node scripts/screenshots.mjs [过滤词]`，看 `screenshots/sheet-*.png`。一定在 Mac 上出图：开发机没有苹方字体，图不能当准。
- 重新生成图标：`node scripts/icons.mjs`
- 打插件 zip：`node scripts/pack-extension.mjs`（`--check` 只核对两边版本号一致）
- 本机试 setup：一定要带临时配置目录和别的端口，并加 `--no-service`，不然会碰到主人在用的服务：
  `CCTETHER_HOME=/tmp/xxx node server/bin/cctether.js setup --yes --mode ssh --port <空闲端口> --no-service --no-mcp`
  试完停掉：`CCTETHER_HOME=/tmp/xxx node server/bin/cctether.js stop`
- 本机试命令行：`node server/bin/cctether.js help`；临时配置目录用 `CCTETHER_HOME=/tmp/xxx`

## 规矩

- **第零标准是好看**（见全局 CLAUDE.md）。
  - 插件的弹窗和设置页，中文/英文 × 浅色/深色四种组合都要截图自己看。
  - 未配对、连接中、已连接、已暂停、出错这几种状态也都要看。
  - 挑完毛病、改到满意，再给主人看。
- **语言**：
  - 和主人对话一律用简体中文大白话。
  - 给主人看的文档也一样，包括本文件和 docs/ 下的 SPEC、HANDOFF。
  - 代码、注释、提交信息、日志用英文，因为是开源项目。
  - 界面文字一律走语言包，代码里不写死。
  - README 以英文为主，另附 README.zh-CN.md。
- **仓库里不放主人的私人信息**：服务器 IP、域名、主机名、个人路径、密钥，一律写进 `CLAUDE.local.md`。仓库已经公开，push 上去别人马上能看到，git 历史里也不能有这些。每次提交前看一眼 diff。
- **连接码和密钥不进对话**：要配对时，让主人自己在终端里跑命令、复制结果。Claude 不把它们打印出来，也不贴进对话。
- **安全是这个项目的命根子**（SPEC §6）。
  - 给 Claude 的每句话都用 `say` 模板写（`background/said.js`），网页来的字不用 `+` 拼、不装进 `own(…)`，也不在过规则之前剪短、转大小写：不然小心模式会漏。细节在 HANDOFF 第零节「0.16.0」。
  - 改认证、连接、权限、标签页范围相关的代码，必须配测试。
  - 拿不准就停下来问。
- **改需求、架构、协议或阶段范围**：先改 docs/SPEC.md，在 §13 记一笔，再改代码。
- **版本号**：`server/package.json` 和 `extension/manifest.json` 永远一致（SPEC §8.3）。改了哪一边，两边一起加。发新版本的步骤在 HANDOFF 第三节。
- **依赖越少越好**。
  - 插件零依赖、不打包，用户能直接审读源码。
  - 服务端只用必要的包，并锁精确版本。
  - 新增依赖先在 SPEC 里写明理由。
- **git**：
  - 提交后直接 push 到 guchaorui/cctether（2026-11-08 起公开）。
  - 改回私有、删仓库、改已经 push 的历史，都要先问主人。
  - **发布新版本**（推 `v*` 标签 → npm、GitHub Release，再升级主人的服务器）：2026-11-26 起主人授权「以后做完了可以直接发」。一件事做完（测试全过、GPT 复审过、提交并 push、GitHub 上的测试也过）就直接发，不用再问；发完照常向主人汇报。商店的新包还是由主人上传。
  - 推 `v*` 标签就等于发布到 npm，没有第二道确认（SPEC §8.3）：没做完、没审过的不推。
- **派 subagent** 按全局 CLAUDE.md：写关键逻辑和做审查用 Opus，文档和清单明确的小改用 Sonnet，机械杂活用 Haiku。
- **主人的 Mac 不一定连得上 claude.ai**。要主人定的事都写在对话里，Artifact 链接只能当补充。
- **每个阶段收尾**：测试全过 → 审查 → 修 → 提交并 push → 更新 HANDOFF → 停下来等主人试用确认。
