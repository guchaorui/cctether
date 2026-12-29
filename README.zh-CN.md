# cctether

[English](README.md) | 简体中文

[Chrome 应用商店](https://chromewebstore.google.com/detail/cctether/mbkadoolgknacadjkfjjajldmllbkdib) · [npm](https://www.npmjs.com/package/cctether) · [Releases](https://github.com/guchaorui/cctether/releases)

cctether 让 Claude Code（或者任何 MCP 客户端）用上你自己的 Chrome 浏览器。它由两部分组成：一个 Chrome 插件，和一个跑在 Claude Code 所在电脑上的小服务。插件主动连到这个服务，服务再通过 MCP 把浏览器的本领交给 Claude：读页面、截图、点击、输入，还能看控制台和网络请求。全程走你自己的连接，中间没有 Anthropic 或任何第三方的中转服务器。

## 为什么做这个

官方的「Claude in Chrome」要经过 Anthropic 的中转服务器（`bridge.claudeusercontent.com`）。下面这些情况用不了：

- 用 API key 或 `claude setup-token` 登录 Claude Code；
- 通过 Amazon Bedrock、Google Cloud 或 Microsoft Foundry 使用 Claude；
- 在 WSL 里跑 Claude Code；
- 所在的网络连不上那个中转服务器。

cctether 这些情况都能用，因为浏览器连的是你自己跑的服务。Claude Code 可以和浏览器在同一台电脑上，也可以在远程服务器上。

## 工作原理

```
 浏览器                         跑 Claude Code 的电脑
+--------------------+        +--------------------------+        +-------------+
| cctether 插件      | -----> | cctether 服务            | <----> | Claude Code |
+--------------------+  wss   +--------------------------+  MCP   +-------------+
                  （连本机时用 ws://127.0.0.1）
```

- 是插件主动连出去，所以浏览器那台电脑不用开任何端口。
- 连别的电脑时，插件只用 `wss://`（HTTPS，经反向代理或隧道服务）。明文的 `ws://` 只允许连本机（`127.0.0.1`），SSH 隧道也算在内。
- 握手时双方要先证明自己有同一把密钥，之后每条消息都加密。

## 快速开始

跑 Claude Code 的那台电脑上要有 Node.js 22 或更新的版本（[下载](https://nodejs.org/zh-cn/download)）。有些 Linux 发行版自带的 `nodejs` 软件包比较旧（Ubuntu 24.04 的是 18），版本不够时安装向导会提示并停下。

1. 在那台电脑上打开终端，运行：

   ```
   npx cctether@latest setup
   ```

   它会问几个问题，然后：

   - 把 cctether 装到当前用户下（`npm install -g cctether`）；
   - 生成密钥；
   - 问你浏览器怎么连到这台电脑（见[几种连法](#几种连法)）；
   - 可选：装一个后台服务（Linux 上是 systemd 用户服务）；
   - 把 cctether 加到 Claude Code（`claude mcp add -s user ...`）；你愿意的话，还会让 Claude 以后遇到浏览器的事就自己用它；
   - 检查地址通不通；
   - 最后显示一个以 `cctether1:` 开头的连接码。

2. [从 Chrome 应用商店安装插件](https://chromewebstore.google.com/detail/cctether/mbkadoolgknacadjkfjjajldmllbkdib)。[详细步骤见下面](#安装插件)。
3. 打开插件的设置页，粘贴连接码。
4. 如果 Claude Code 开着，重开一次，然后让它用浏览器。

连接码要当密码对待，里面有密钥。

想让 Claude 帮你装？把 [docs/setup-with-claude.zh-CN.md](docs/setup-with-claude.zh-CN.md) 里的提示词粘贴到 Claude Code 里就行。安装向导由 Claude 运行，你只需要自己把连接码粘贴到插件里。

## 安装插件

1. 打开 **[Chrome 应用商店里的 cctether](https://chromewebstore.google.com/detail/cctether/mbkadoolgknacadjkfjjajldmllbkdib)**，点**添加至 Chrome**。Chrome 会列出这个插件能做什么，其中有一条听着很吓人的提示，是调试权限带来的，见[权限](#权限)。确认以后，插件的设置页会自动打开，先别关。
2. 点 Chrome 右上角的拼图图标，在 cctether 旁边点图钉，把按钮固定在工具栏上。纯灰色的图标说明还没配对。
3. 在设置页的「和服务器配对」里，把 `cctether setup`（或 `cctether pair`）显示的连接码整行粘贴进去，点**配对**。
4. 设置页顶部显示「已连接」，工具栏图标变成青绿色，就成功了。

商店版以后会自己更新。

说明：

- Edge 等 Chromium 内核的浏览器多半也能用，但没测过。不支持 Firefox 和 Safari。
- 如果浏览器那台电脑上开着 Clash 之类的代理软件，给你的服务器域名加一条「直连」规则。不然代理出问题时，cctether 也会跟着断。

### 也可以自己加载

用不了应用商店，或者想用某个发布版本里的文件时：

1. 到 [GitHub Releases 页面](https://github.com/guchaorui/cctether/releases)下载 `cctether-extension-<版本号>.zip`（不是结尾带 `-store` 的那个）。
2. 解压，得到一个叫 `cctether-extension` 的文件夹。
3. 把它放在一个固定的地方，比如「文稿」。Chrome 每次启动都要从这里读插件，**以后别删、别挪**。
4. 在 Chrome 地址栏输入 `chrome://extensions`，回车。
5. 打开右上角的**开发者模式**开关。
6. 点**加载已解压的扩展程序**，选 `cctether-extension` 文件夹。页面上会出现 cctether 的卡片，同时自动打开插件的设置页。
7. 照上面第 2 到第 4 步固定按钮、配对。

两种只留一种。它们不共用配对信息，同时装着还会抢同一条连接（其中一个会显示「另一个浏览器连上了」）。要换的话：先在 `chrome://extensions` 里移除旧的，装上新的，再配对一次（`cctether pair` 显示的还是同一个连接码）。

## 几种连法

| 情况 | 插件连的地址 | `setup` 里选 |
|---|---|---|
| Chrome 和 Claude Code 在同一台电脑 | `ws://127.0.0.1:27182/cctether` | 1 |
| Claude Code 在服务器上，走 SSH 隧道 | `ws://127.0.0.1:27182/cctether`（由隧道转过去） | 2 |
| Claude Code 在服务器上，走 HTTPS 和你自己的域名（Caddy、Cloudflare 隧道、nginx 等） | `wss://browser.example.com/cctether` | 3 |
| Chrome 在 Windows，Claude Code 在 WSL 里 | `ws://127.0.0.1:27182/cctether` | 1 |

每一种的详细步骤见 [docs/connect.zh-CN.md](docs/connect.zh-CN.md)。

## 平时怎么用

- Claude 只能用 **cctether** 标签组里的标签页。它自己新开的标签页会自动进组。
- 想让 Claude 看你已经打开的页面：点工具栏上的 cctether 按钮，再点**共享**；或者直接把标签页拖进 cctether 组。
- 想收回来：点**停止共享**，或者把标签页拖出组。
- Claude 操作页面时，Chrome 顶部会出现“cctether”已开始调试此浏览器的提示条。这是正常的，是 Chrome 的规定，去不掉。在提示条上点**取消**，cctether 会暂停。
- 随时可以点工具栏按钮里的**暂停**。暂停时 Claude 碰不了任何页面，正在做的事也会停下。点**继续**就恢复。
- 弹窗里能看到最近的操作记录：Claude 点了什么、输入了什么、读了什么、截了什么图。
- 如果安装时对「以后自己就用 cctether」选了「要」，任务需要浏览器时 Claude 会自己用 cctether；没选的话，跟它说一声就行（比如「用浏览器看看……」）。这个设置是 `~/.claude/CLAUDE.md` 里一小段带标记的说明，删掉就撤销了。

### 工具栏图标

| 图标 | 意思 | 怎么办 |
|---|---|---|
| 青绿色 | 已连接 | 不用管 |
| 灰色带蓝点 | 正在连接 | 等几秒 |
| 灰色带红点 | 连不上 | 点图标看原因。它会自己重试。常见的是服务器没开，或者网络、代理有问题 |
| 灰色带橙点 | 另一个浏览器连上了 | 服务同一时间只连一个浏览器。想用这个浏览器，点「在这里重新连接」 |
| 暂停符号 | 已暂停 | 点图标，再点「继续」 |
| 纯灰色 | 还没配对 | 在设置页粘贴连接码 |

## 命令

`cctether help` 能看到完整说明。

| 命令 | 作用 |
|---|---|
| `cctether setup` | 一步步装好一切，从这里开始。可以重复运行。 |
| `cctether init [--port N] [--url URL]` | 生成密钥和设置。第一次用到时会自动做。 |
| `cctether pair [--url URL]` | 显示要粘贴到插件里的连接码。 |
| `cctether check` | 测试插件用的地址能不能连到这台电脑上的服务，后台服务和 Claude Code 启动的是不是这一份 cctether，以及 `upload_file`（上传文件）和 `save_as`（把值存成文件）能不能用各自的文件夹。用 `save_as` 存下的文件还没删的话，也会提醒。 |
| `cctether status [--json]` | 服务在运行吗？有浏览器连着吗？ |
| `cctether rotate` | 换一把新密钥，旧的连接码立刻失效。 |
| `cctether daemon [--takeover]` | 在前台运行服务。systemd 后台服务用的是 `--takeover`：Claude Code 已经拉起过一个的话，由它接手。 |
| `cctether stop` | 停掉正在运行的服务。开着的 Claude Code 会话会把它再启动起来，装了后台服务的话 systemd 也会；想让它一直停着，先关掉这些会话，再用 `systemctl --user stop cctether`。 |
| `cctether mcp` | 在 stdin/stdout 上提供 MCP（Claude Code 会运行它）。 |
| `cctether version` | 显示版本号。 |

选项：`--url URL` 是插件要连的地址（会记住，下次不用再给），`--port N` 是本机服务的端口（默认 27182）。在任何命令后面加 `--help`，只显示说明，不会真的运行。要在脚本里跑 `setup`，还有 `--yes`、`--mode local|ssh|https`、`--no-install`、`--no-service`、`--no-mcp`、`--claude-md` / `--no-claude-md` 和 `--lang en|zh`。

设置存放在 `$CCTETHER_HOME`；没设的话是 `$XDG_CONFIG_HOME/cctether`；再没有就是 `~/.config/cctether`。

## 工具

Claude 能用这 26 个工具：

| 工具 | 作用 |
|---|---|
| `list_tabs` | 列出 cctether 组里的标签页（哪些静音了、哪些在出声），附上浏览器信息。 |
| `open_tab` | 在组里新开一个标签页，并设为当前页；Claude 要的话先静音，或者一开始就用小心模式。 |
| `close_tab` | 关掉组里的一个标签页。 |
| `mute_tab` | 给组里的标签页静音，免得网页出声吵到你（用的是 Chrome 自己的标签页静音）。 |
| `careful_mode` | 去会显示密钥、令牌的页面时用：打开以后，这个标签页里 Claude 只看得到常见的词，截图换成示意图。见[小心模式](#小心模式)。 |
| `navigate` | 打开网址，或者后退、前进、刷新，等页面加载完再返回；也可以只等到某段文字或某个元素出现。 |
| `read_page` | 读页面（包括同源 iframe）：可见文字（需要时带上每个链接的网址）、带编号的可交互元素清单，或某个选择器的 HTML。内容长时会分段，也可以从某段文字开始读。 |
| `find` | 用 CSS 选择器和/或看得见的文字找元素，同源 iframe 里的也找。长得一样的，会写明各自在表格或列表的哪一行。 |
| `screenshot` | 截可见区域、整页、某个元素，或者某个滚动区域的全部内容。截元素时最多按 2 倍出图，小字和图标也清楚。每张截图有编号，图上的点可以直接拿去点。 |
| `resize_viewport` | 给一个标签页模拟视口宽高（比如手机宽度），不改真实的浏览器窗口。 |
| `set_color_scheme` | 让一个标签页按深色或浅色显示（用来检查深色模式），不改浏览器自己的设置。 |
| `click` | 点击某个元素（按编号、选择器或看得见的文字）或某个位置，用的是真实的鼠标事件。每行都有的按钮，可以说「写着 disk-1 的那一行的 Edit」。分不清要点哪个时不点，把候选列出来。 |
| `type` | 在元素或当前焦点处输入文字。很长的文字可以从上传文件夹里的文件读（见 `upload_file`），这时回答里不会念出打进去的字。 |
| `press_key` | 按键或组合键，比如 `Enter`、`Control+A`（浏览器在 Mac 上时是 `Meta+A`）。 |
| `scroll` | 滚动页面，或者滚到某个元素。 |
| `hover` | 鼠标悬停在元素或某个位置上。 |
| `drag` | 按住鼠标从一个元素或位置拖到另一个：可排序列表、滑块、分隔条、HTML 拖放。 |
| `select_option` | 在 `<select>` 下拉框里选值，也能用在声明了 `role=combobox` / `listbox` 的自定义下拉框上。 |
| `wait_for` | 等某段文字或某个元素出现（或消失），最多等 10 分钟。 |
| `evaluate` | 在页面里执行 JavaScript，结果以 JSON 返回（返回的是 Promise 时会等它）。长脚本可以在 cctether 的脚本目录里存一次，以后只传文件名。带上 `save_as`，脚本给出的那段字会存进一个私有文件，不写在回答里（见[不进对话的值](#不进对话的值)）。 |
| `upload_file` | 把文件交给页面上的上传框，或者拖进一个放置区。文件来自运行 Claude Code 那台电脑上 cctether 的上传文件夹（`~/.config/cctether/uploads`）：Claude 先把文件复制进去。一次最多 20 MiB。 |
| `console_messages` | 读控制台消息和没被捕获的错误。 |
| `network_requests` | 列出网络请求，或查看某一条的详情：真正收发的请求头和响应头、带上了哪些 cookie（名字、过期时间、属性，不给值）、正文。可以只要其中一半。 |
| `handle_dialog` | 接受或关闭 alert、confirm、prompt 和「离开网站？」弹框。 |
| `list_extensions` | 列出浏览器里装的插件。 |
| `reload_extension` | 重载某个插件（开发插件时有用）。 |

## 权限

插件只申请下面这些 Chrome 权限，没有别的：

| 权限 | 为什么需要 |
|---|---|
| `debugger` | 所有页面操作：真实的鼠标键盘输入、截图、控制台、网络、JS 弹框、在页面里执行脚本。Chrome 顶部的调试提示条也是因为它。 |
| `tabs` | 读标签页的标题和网址，开关标签页。 |
| `tabGroups` | 建 cctether 标签组，判断标签页在不在组里。 |
| `storage` | 存连接码、设置和最近的操作记录。 |
| `alarms` | 定时检查连接，断了自己连回去。 |
| `management` | 列出和重载插件（`list_extensions`、`reload_extension`）。 |

安装时 Chrome 会提示这个插件可以「读取和更改您在所有网站上的所有数据」「访问页面调试程序后端」。凡是带 `debugger` 权限的插件，Chrome 都会这样提示，因为这个权限确实很大。真正的限制在 cctether 自己的代码里：每个操作页面的工具，都会先检查这个标签页在不在 cctether 标签组里（[extension/background/tabs.js](extension/background/tabs.js)）。代码没有压缩，你可以自己看。插件没有另外申请网站权限，也不会往网页里放常驻的脚本：读页面用的代码是插件自带的，只在调用工具时才运行。

## 安全和隐私

- 双方先证明自己有同一把 256 位的密钥（挑战—应答式握手）。服务端没证明它有密钥之前，插件不执行任何指令。
- 握手之后，每条消息都用 AES-256-GCM 加密。就算有代理能解开 HTTPS，也看不到、塞不进指令。
- 连别的电脑时，插件只用 `wss://`。明文的 `ws://` 只允许连本机。
- Claude 只能用 cctether 标签组里的标签页。你可以随时暂停。
- `upload_file`，还有从文件打字的 `type`，都只从 cctether 自己的上传文件夹读，电脑上别的地方的文件读不到。`upload_file` 只把文件交给 Claude 为这个标签页指明的那个网站。文件会一直留在那个文件夹里，直到你或者 Claude 删掉，所以别把机密的东西留在里面。
- `evaluate` 带 `save_as` 时，只往 cctether 的 `saved` 文件夹里写。里面已有的文件不会被覆盖，存下的文件 cctether 也不会自己删。
- 服务只接受这个插件，会对失败的尝试限流，并且只认路径 `/cctether`。
- 没有统计，没有遥测。除了你自己的服务，数据不会发往任何地方。
- 连接码是秘密。万一泄露，在服务器上运行 `cctether rotate`，再重新配对。

### 小心模式

有的页面会把机密直接显示出来：只显示一次的 API 令牌、一整张环境变量表。Claude 在那里读到、截到的东西，都会留在对话里。去这种页面之前，Claude 可以先给标签页打开小心模式（`careful_mode`，或者 `open_tab` 带上 `careful`）。你也可以直接说一句「这一步用小心模式」。

- 打开以后，Claude 只看得到认得的普通字：常见的词、有名的产品名、`CF_ACCESS_CLIENT_SECRET` 这样的变量名。其余的（数字、密钥、网址）一律写成 `‹hidden›`。截图换成照着网页的文字和方框重新画的示意图，藏掉的画成灰条。点按钮、打字照常。
- 打开以后不能关，关掉标签页才算完。它开出来的新标签页、它的复制品，也都是小心的。
- 它不去认哪些是密钥，所以不会因为没见过某种格式就漏掉。但它防的是不小心，不是保证。**还会露出来的：用普通单词做的密码、恢复短语、用汉字或俄文等文字写的密码和验证码，还有网站的名字。** 碰到这些，那一步请自己做。
- 没打开它的标签页，一切照旧，没有新的保护。

到底哪些会给出去，写在 [SECURITY.md](SECURITY.md#careful-mode)（英文）。

### 不进对话的值

有时候网页上显示着一个别的程序要用的值，比如要写进服务器配置的令牌；有时候反过来，文件里的一个值要填进网页的框里。这两件事，值都不用经过对话：

- **从网页存到文件：** `evaluate` 带上 `save_as`。脚本给出的那段字，会用这个名字存成一个私有文件，放在跑 Claude Code 那台电脑的 `~/.config/cctether/saved` 里，回答里只说存在哪。回答还会提醒 Claude：让要用它的程序自己去读这个文件，别打印出来，用完就删。
- **从文件填到网页：** `type` 带上 `file`，文件放在上传文件夹里。回答里不念这段字；能核对的时候，只说框里现在的内容和它是不是一样。

这两种调用的回答里，网页上的字一个都没有，因为网页可能把这个值写到任何地方，标题和网址里也可能。脚本出错时，Claude 只知道是哪一类错、错在哪一行哪一列，所以脚本最好先拿假数据试一遍。小心模式里这两样照样能用。

它防的是不小心，不是保证。**值只是不出现在这几次回答里，网页上该显示的还是显示着：** 这时一截图、一读页面，它照样进对话；网址或标题里有它的话，`list_tabs` 也会带出来。这种网页要先打开小心模式（小心模式同样不是保证）。还有哪些管不到，见 [SECURITY.md](SECURITY.md#values-that-stay-out-of-the-conversation)（英文）。

插件和服务都要 0.17.0 或更新的版本。插件旧的话，这两种调用会直接被拒绝。服务旧的话没有 `save_as`，从文件打字时回答里也照样念出框里的字，所以服务记得也更新。

### 平时要留意的

网页里可能藏着写给 AI 看的指令（提示词注入），而 Claude 是在你已经登录的浏览器里干活的。银行、邮箱、管理后台这类敏感页面不要放进 cctether 组，也留意弹窗里 Claude 在做什么。

更多内容：[SECURITY.md](SECURITY.md)、[PRIVACY.md](PRIVACY.md)（隐私政策，英文）和 [docs/PROTOCOL.md](docs/PROTOCOL.md)。

## 更新

**从 Chrome 应用商店装的插件会自己更新。** 新版本要过了商店审核才会推送，所以它可能比服务稍微落后一点。这没关系：两边真的配合不了时，弹窗会告诉你该更新哪一边。

**服务**要你自己更新，在跑 Claude Code 的电脑上：

1. `npm install -g cctether@latest`
2. 重启服务。装了后台服务的：`systemctl --user restart cctether`。没装的：`cctether stop`，Claude Code 下次用到时它会自己再启动。

有两种情况不一样：

- **装好以后换过 Node.js 版本**（比如用 nvm 或 fnm 换的）。这时后台服务和 Claude Code 启动的还是旧的那份 cctether。第 2 步改成在终端里再运行一次 `cctether setup`，它问要不要替换 Claude Code 里的「cctether」时选「要」。密钥和设置都会保留。
- **Node.js 是用 Volta 装的。** 两步都不用做，改成运行 `npx cctether@latest setup`。

拿不准就运行 `cctether check`，光重启不够的时候它会告诉你。

已经开着的 Claude Code 会话不用重开：cctether 会告诉它们哪些工具是新增的、改了的（0.6.2 起；用更早版本开的会话，要重开才看得到新工具）。

**自己加载的插件**：下载新的 zip，用新文件替换 `cctether-extension` 文件夹里的内容，然后在 `chrome://extensions` 里点 cctether 卡片上的重新加载按钮。

配对信息都会保留。

## 出问题时

- 在跑 Claude Code 的电脑上运行 `cctether check`。它像插件一样去连连接码里的地址，并用大白话告诉你哪里不对。`cctether status` 能看服务有没有在运行、有没有浏览器连着。
- 「连不上服务器」：服务没在运行，或者网络挡住了。先看 `cctether status`。浏览器那台电脑上的代理软件，可能要给你的域名加一条直连规则。
- 「服务器身份不对」或「服务器不再接受这个浏览器」：密钥换过了（比如运行过 `cctether rotate`）。运行 `cctether pair`，用新的连接码重新配对。
- 「另一个浏览器连上了」：服务同一时间只连一个浏览器。点「在这里重新连接」就切回来。
- 「请更新插件」或「请更新服务器上的 cctether」：见[更新](#更新)。
- 「这台电脑的 27182 端口已经被……占着」：别的程序，或者别的用户的 cctether，占了这个端口。运行提示里给的命令（`cctether setup --port ……`），再用新的连接码重新配对。
- 各种连法的更多细节：[docs/connect.zh-CN.md](docs/connect.zh-CN.md)。

## 占用大吗？

- **Claude 的上下文：** 26 个工具的说明一共约 6500 个 token，占 20 万上下文的 3% 多一点。新版 Claude Code 在 MCP 工具多的时候会按需加载：Claude 真正用到浏览器之前，上下文里只有工具名（约 150 个 token）和一小段说明（约 150 个 token）。
- **跑 Claude Code 那台电脑的内存：** 服务本身约 75 MB；每开一个 Claude Code 窗口，多一个约 55 MB 的转接小进程。
- **浏览器：** Claude 不用的时候插件什么也不做，只有每 10 秒一次很小的心跳。

## 已知的限制

- 别的网站的 iframe、加了 sandbox 的 iframe 读不到也搜不到，里面的控制台消息和网络请求也拿不到。同源 iframe 和页面本身一样能用，只是还不能把 iframe 里滚动的内容一次截全；用 CSS 旋转、缩放过的 iframe 能读，但不能按位置点。
- 封闭的 shadow DOM 读不了。开放的可以：`read_page`（正文文字和可交互元素清单）、`wait_for` 等文字、按文字找元素都能看到里面的；CSS 选择器和 `read_page` 给的 HTML 进不去。
- PDF 里的文字读不了，不管是单独打开的还是嵌在网页里的，因为 Chrome 不让插件进它的 PDF 阅读器。给 PDF 截图没问题。
- 用一个在别处泄露过的密码登录以后，Chrome 可能会弹出它自己的提醒。关掉它之前，在页面上点什么都没有反应。cctether 看不到也关不掉这个提醒，要你自己关。
- `reload_extension` 能让代码改动生效，但 `manifest.json` 的改动不行，那种要你自己在 `chrome://extensions` 点重新加载。
- 很长的整页截图会被缩小（为了不超过图片尺寸上限），所以会很窄。
- `resize_viewport` 模拟的是「窄的桌面视口」，不是手机：UA、触摸、像素比都不变，所以能检查这个宽度下的布局，不能代替真手机上的效果。
- `set_color_scheme` 改的是「网页以为系统是深色还是浅色」；网页自己带的主题开关、自己存下来的主题，它不去动。
- `upload_file` 是用脚本事件给上传框设文件，和网页自己的代码能做的一样；它应付不了浏览器弹出的「选择文件」窗口。大多数网页和上传组件都认这种方式。非要真人亲自选的网页不认；有些放置区（比如 react-dropzone）不认不是真的拖进来的文件，这时改成给它的上传框设文件就行。文件只能来自上传文件夹；别的网站的 iframe 里的上传框、选文件夹都不支持。
- 在[小心模式](#小心模式)里，拖动、上传、按坐标点、控制台、网络请求和网页的 HTML 都用不了。满是数字或者冷僻名字的页面，在里面不太好操作。
- `mute_tab` 用的是 Chrome 自己的标签页静音。插件一旦给某个标签页静音或取消静音，Chrome 就不再按「网站声音设置」管这个标签页，直到它关掉。所以 cctether 静音过的标签页拖出组以后还是静音的（cctether 不碰组外的标签页），右键标签页选「取消网站静音」也不会出声：把它拖回组里让 Claude 取消静音，或者关掉重新打开这个网页。
- 一个服务同一时间只连一个浏览器。
- 服务端不能直接在 Windows 上运行，请用 WSL。

### 还没测过的

- 用 macOS 当跑 Claude Code 的电脑。
- WSL（Chrome 在 Windows，Claude Code 在 WSL 里）。

这两种应该能用，但还没有人试过。欢迎反馈：[提 issue](https://github.com/guchaorui/cctether/issues)。

## 卸载

1. `claude mcp remove -s user cctether`；如果安装时加过，再删掉 `~/.claude/CLAUDE.md` 里那段 cctether 说明。然后把开着的 Claude Code 都关掉，不然它们会把服务再启动起来。
2. 如果装过后台服务：`systemctl --user disable --now cctether`，然后删掉 `~/.config/systemd/user/cctether.service`。
3. 先 `cctether stop`，再 `npm uninstall -g cctether`。别漏了前一条：不然服务还在运行，一直占着端口，以后重装时 cctether 就启动不了。
4. 删掉设置文件夹：`~/.config/cctether`（如果设过 `$CCTETHER_HOME`，就删那个）。脚本、上传和存值的文件夹（`scripts`、`uploads`、`saved`）也在里面，用 `save_as` 存下的文件会一起删掉。
5. 在 Chrome 的 `chrome://extensions` 里移除插件。如果是自己加载的，再删掉 `cctether-extension` 文件夹。

## 开发

```
extension/   浏览器插件（MV3，零依赖，不用打包）
server/      npm 包 cctether：命令行、服务、MCP
test/e2e/    端到端测试：无界面 Chrome for Testing + 插件 + 服务
docs/        设计文档（SPEC）、连接指南
deploy/      Caddyfile 和 systemd 服务的示例
scripts/     图标、截图、插件打包、商店宣传图
store/       Chrome 应用商店的上架文字和图片
```

- 服务端单元测试：`cd server && npm test`
- 端到端测试：`node --test test/e2e/*.test.mjs`（需要 Chrome for Testing，或设置 `CHROME_PATH`）
- 打包插件 zip：`node scripts/pack-extension.mjs`（可复现：同样的源码打出一模一样的 zip，别人能自己核对发布的文件）

## 许可证

[MIT](LICENSE)
