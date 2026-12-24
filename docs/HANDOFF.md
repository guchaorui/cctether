# 交接

> 2026-12-24 更新。新窗口读 `CLAUDE.md`、`CLAUDE.local.md`（这两个会自动加载）、`docs/SPEC.md` 和本文第零、一节，就能接上。

## 零、现在到哪了（先看这里）

> **2026-12-24：给 0.10.2 做了一次全面检查，只查没改代码。下一步：主人定修哪些，然后一起修、一起发**（主人 2026-12-24：「到时候一起修吧」）。
> - **先看**开发机本地的 `audit-2026-12/清单.md`（不进仓库；大白话，65 条，按轻重排，写了建议修不修、改动多大）。证据和修法按名字查同目录的 `verdicts.md`；复现脚本、报告、试验用的补丁也在里面。清单末尾「修的时候要注意」列了哪几个补丁不能照搬。
> - **怎么查的**：9 个检查员分头找，每条都实际跑代码复现；另外 9 个专门去推翻；GPT 看过一遍；在主人的 Mac 上实测了几条；统计了主人过去的真实使用记录（1662 次调用，出错约 3%，几乎都是正常提示）。
> - **功能方面最要紧的**：网页缩放不是 100% 时，截图截的位置不对，按图点会点偏（SPEC 902 行说「照常能用」是错的）；网页上的代码编辑器里 `type` 带 `clear` 没有清掉旧内容，却说清掉了（主人的 Mac 上复现）；打开 PDF 要等到超时（主人的 Mac 上复现）；日期框输不进去；只有图标的按钮没有名字。
> - **只在测试 Chrome 里有的**：后台标签页滚动滚两倍、等不到动画的结果。主人的 Mac 上没有（见「坑」→「测试」）。
> - 下面这件 nvm 的事放进同一批做。

> **原定的下一步（主人 2026-11-28 定）：做「用 nvm 装 Node 的人，在没加载 nvm 的环境里 Claude Code 起不来 cctether」**（第二节第 1 条第一小条）。照全局 CLAUDE.md 的流程：先改 SPEC、方案给 GPT 挑刺、做、测、复审、发布。已知的情况和思路：
> - 现象：setup 注册给 Claude Code 的是 `[<npm 全局 bin>/cctether, 'mcp']`（`server/src/system.js` 的 `mcpCommand`），靠脚本第一行 `#!/usr/bin/env node` 找 node。nvm 的 node 只在交互 shell 里（`.bashrc` 加载 nvm 以后）才在 PATH 上。2026-11-27 在干净的 Ubuntu 上实测：`ssh 服务器 '~/.nvm/versions/node/v26.13.1/bin/cctether version'` 报 `env: 'node': No such file or directory`。会碰上的场合：`ssh 服务器 'claude -p …'`、定时任务、systemd 里跑 Claude、项目的 `.nvmrc` 把 node 切到 22 以下的旧版本。
> - systemd 服务单元写的是 node 的完整路径（`process.execPath`），所以「环境里找不到 node」影响不到它。但是**换了 Node 版本以后**，它还指着旧版本的那个目录：照 README 升级，重启的还是旧的一份；旧 Node 删掉以后就起不来。`check` 给的建议也没用，只有重跑 `cctether setup` 能修好（2026-12-24 实测）。这次一起处理。
> - **fnm 的坑**（2026-12-24 用真的 fnm 实测）：它给每个终端建一个临时目录放在 PATH 上（`…/fnm_multishells/<pid>_<时间>/bin`）。在 PATH 上找「node 和 cctether 在同一个目录」会找到这个临时目录，重启以后就没了。要先看 `process.execPath` 旁边有没有 `cctether`，有就用那一个。
> - 思路（还没定，要先给 GPT 挑刺）：`node` 和 `cctether` 在同一个 bin 目录里时（nvm、官方压缩包、`/usr/bin`、Homebrew 的 `/opt/homebrew/bin`），注册成 `[<那个目录>/node, <cctether>, 'mcp']`；用那个目录里的 `node` 而不是 `process.execPath`，因为 Homebrew 的 `process.execPath` 是带版本号的 Cellar 路径，升级就失效。不在同一个目录时（比如 `npm config set prefix ~/.local` 配系统 node）照旧。
> - 要注意：已经注册过的用户重跑 setup，现有注册和新的不一样，会被问要不要替换（`--yes` 时不替换，只提示）；`cctether check` 也许可以顺便查出「注册的命令在没有 nvm 的环境里起不来」。用 nvm 时每换一个 Node 版本，全局装的 cctether 和注册的路径都跟着那个版本目录走，这一点改不了，文档里可以提醒。
> - 测试：setup 的单元测试（`server/test/setup.test.js` 里有假的 `self`、假的 npm 前缀），以及在开发机上用 `env -i PATH=/usr/bin:/bin` 起注册的命令，确认能跑。

> **2026-12-22：0.10.2，能读开放的 shadow DOM 了**（已发布：npm、GitHub Release、主人的服务器；商店 2026-12-23 过审）。起因：另一个项目的 Claude 读 linen.ai 的评测页，两次 `read_page` 都是「no visible text」，最后靠截图看数字。规则在 SPEC §5.2「读进 shadow DOM」，实验在 §11 第 22 条，经过在 §13 v0.30。
> - **原因**：取文字用的是浏览器的 `innerText`，它不进 shadow DOM，也看不到经 `<slot>` 插进组件的字。所以 `wait_for` 等不到屏幕上有的字，组件里的按钮在清单里没有名字。
> - **做法**：页面库加了 `textOf()`，有 shadow DOM 的那几层自己照 `innerText` 的规则拼，其余照旧用原生。普通网页的结果和 0.10.1 逐字相同（比过）。按文字找元素、可交互清单、点击前「有没有被挡住」的检查，也都照画出来的树走。
> - **改这块要知道的**：`flatKids` / `flatParent` 是画出来的树的下一层 / 上一层，`kidsOf` / `parentOf` 是 DOM 里的，别混用；没画出来的元素直接取 `innerText` 会得到里面全部的字（`<noscript>` 就是），要先用 `checkVisibility()` 问。
> - **怎么验证改没改坏**：`plain.html` 那条测试的办法很好用，给普通网页的元素加上只有一个 `<slot>` 的 shadow DOM，画面不变，读出来的字也应该不变。真实网站也能这样比。
> - **在真 Mac 上试过**（2026-12-23，Chrome 158，商店版 0.10.2）：`read_page` 读 https://linen.ai/evals ，分数、价格、图表标签都读得出来，和整页截图一致；清单里按钮都有名字，图表链接的地址正常；`wait_for` 等得到里面的文字；按文字点「Annui Financial」「View test」都点到了。没有要主人做的了。

> **2026-12-15：0.10.1，结果里网址的账号密码一律换掉**（已发布：npm、GitHub Release、主人的服务器；商店不用传）。起因：做 0.10.0 的实验时发现，网页用 XHR 带账号密码请求时，请求网址里的 `user:pw@` 照原样给，旁边的 `Authorization` 头却藏了。规则在 SPEC §5.2「网址里的账号密码一律不给」，实验在 §11 第 21 条，经过在 §13 v0.29。
> - **查出来的范围**：页面本身用带账号密码的网址打开时（Claude 自己 `navigate` 过去，或用户这样打开后共享），Chrome 在标签页地址、历史、`document.URL`、页面里每个相对地址的请求、控制台出处、报错堆栈里都带着 `user:pw@`；WebSocket 地址、重定向的 `Location` 头也照原样带。只有 `location.href` 和 Referer 是 Chrome 自己去掉的。
> - **做法**：在服务端统一处理（`server/src/logins.js`），插件交来的每段文字结果和错误信息交给 Claude 之前过一遍：`://`、`:\/\/` 或 `//` 开头那段里有 `@`，`@` 前面的换成 `[login hidden by cctether]`；那段紧跟 `…`（插件截短过）就整段换成 `[cut off, hidden by cctether]`。页面内容（`read_page`、`evaluate`、正文）也一起过。只改了服务端，旧插件一样有效；插件只改了详情结尾一句文案（不再说网址「照原样给」）。
> - **生效看常驻服务**：`cctether mcp` 只转发，处理在常驻服务里，升级后要重启服务（照常的升级步骤就会重启）。
> - **把关**（涉及凭据，GPT、Gemini 两家都审了）：GPT 方案挑刺找出两个漏口，都改了：插件在交给服务端之前就把长网址截短了（`@` 被截掉以后认不出，改成紧跟 `…` 的整段换掉），`Location: //user:pw@host` 不写协议的抓不到。复审又提 2 条：多一个斜杠的 `http:///` 抓不到（顺带补了反斜杠和不带斜杠的 `https:`）、错误信息没限长，都改了；改的时候自己发现并修了两处连带问题（连着的 `http:` 让扫描变成平方级；一段末尾的 `:` 吃掉下一个网址的开头会漏）。核验确认，只多出一处轻微误伤（第一层目录带 `@` 的路径），记进已知误伤。Gemini 独立复审只提一处：网站自己写的 `Location` 原始头里夹 Tab 会断开；没改代码，把「不保证」的范围写准（原始头是网站自己的原文，用户的账号密码出现在 Chrome 规整过的网址里），Gemini 核验认可这个取舍。细节在 SPEC §13 v0.29。
> - **主人要做的**：没有必须做的。插件只改了一句文案，商店的包可以等下次插件有改动时一起传（`dist/` 里的 0.10.1 包或之后的版本都行）。
> - **在真 Mac 上试过**（2026-12-15，Chrome 158，商店的 0.10.0 插件 + 服务器 0.10.1）：`open_tab` 打开 `https://cctuser:cctpw123@httpbin.org/basic-auth/cctuser/cctpw123`（httpbin 的公开测试页，账号密码是编的；它要求把期望的账号密码也写在路径里，所以路径里本来就有这两个词）。页面回 `"authenticated": true`，Chrome 确实用这组账号密码登录了；`open_tab`、`list_tabs`、`network_requests` 列表和详情、`evaluate` 返回的 `document.URL`、`close_tab` 里，`@` 前面都是 `[login hidden by cctether]`。详情的请求头里没有 `Authorization`：和 §11 第 20 条一致，认证质询以后重试的那次，Chrome 给的还是第一次尝试的请求头。旧插件结尾那句还写着「shown as they are」，是预料中的（商店版 0.10.0）。
> - **承诺的边界**（SPEC 里写清楚了）：`evaluate` 想读总能读到；编码过的、被分页切开的、截图里的不保证；`pattern` 仍按原文比对。

> **2026-12-10～11：0.10.0，`network_requests` 只看头、cookie 给名字和过期时间**（已发布：npm、GitHub Release、主人的服务器、商店）。起因是另一个项目的 Claude 的反馈：带 `id` 查一条请求只想看请求头里有没有 `cf_clearance`，却连带吐出 2 万字正文；Cookie 头连名字都看不到，也读不到 HttpOnly cookie 的名字和过期时间。规则在 SPEC §5.2「网络请求：只看头，cookie 给名字和过期时间」，实验在 §11 第 20 条，经过在 §13 v0.28。新窗口从这一段开始：
> - **查出来的真相**：0.9.1 以前详情里的请求头是 Chrome 的「临时请求头」，根本没有 Cookie（也缺 Host、Sec-Fetch-* 这些），响应头里也没有 Set-Cookie；结尾那句固定的「Cookie 已隐藏」让那个 Claude 以为是被藏了。真正收发的头和 Chrome 的 cookie 清单在两个 ExtraInfo 事件里。
> - **做了什么**：① 新参数 `body`：带 `id` 时 `body: false` 不给正文、也不向 Chrome 要。② 详情换成真正收发的头，新增「Cookies sent」「Cookies Chrome considered but did not send」两节：名字、domain/path、HttpOnly/Secure/SameSite/分区、过期时间（UTC 加还剩多久），没带上的写 Chrome 给的原因；Set-Cookie 一行一个，被拒的写原因。③ 值一律不存不给：cookie 的值、Authorization 的凭据（只给 Bearer、Basic 这类方式名）、`X-XSRF-TOKEN`、`X-API-Key` 这类令牌头只给长度；收到事件当场处理，插件内存里也没有。网址、正文、别的头照原样给，结尾那句说清楚了。④ 明细和每一跳的对应照 DevTools 的做法，对应状态和 500 条列表分开存，对不上宁可不给。没加新工具。
> - **新文件**：`extension/background/netinfo.js`（脱敏、cookie 清单、对应，纯函数，不碰 `chrome`），单元测试 `server/test/netinfo.test.js`。端到端在 `test/e2e/tools.test.mjs` 的「headers as sent, cookie names and expiry」。测试钩子 `self.cctether` 多了 `existingSession`（测试用来查插件内存、监视调试命令）。
> - **把关**（涉及凭据，GPT、Gemini 两家都审了）：GPT 方案挑刺 6 条「必须改」全采纳（最要紧的：对应状态不能跟着列表一起清，否则前一跳的明细会安到后一跳；Cookie 头不拆名字；Set-Cookie 属性校验后重写）；复审 3 条都改（挤掉的请求连正文留在内存、Signed Exchange 预取、Expires 解析太宽）；核验两轮，又指出 3 处（其中一处是这次改出来的泄漏：照搬 Chrome 的宽松日期解析，会把连在一起的下一个 cookie 的数字值当年份写出来），都改了，剩一种分不出来的连写不追（值恰好长成日期的无名 cookie）。Gemini 独立审改后的版本，没找到泄漏路径，提 3 处（放弃时误标、对应状态去留不一致、WebSocket 说明缺一句）都改了，核验确认，没有新问题。HTTP 认证质询的担心补了实验，对齐没问题。细节在 SPEC §13 v0.28。
> - **商店 0.10.0 已过审**（2026-12-15 主人告知），主人 Mac 已自动更新。当天在真 Mac 上试过（Chrome 158，公开测试站 httpbin.org）：设一个测试 cookie 再跳转，跳转那一跳给出 HTTP/2 的真实请求头、`set-cookie: cctether_test=[value hidden by cctether, 14 characters]; Secure; Path=/`；下一跳「Cookies sent (1): cctether_test · httpbin.org/ · Secure · session」，`body: false` 没给正文；删掉 cookie 以后再请求显示「Cookies sent: none.」。测试 cookie 已删、标签页已关。HttpOnly、过期时间、没带上的原因只在测试 Chrome 里试过。
> - **可以请提反馈的那个项目再试一次 `cf_clearance`**（主人转告）。
> - **发布后在主人的环境里试过**（2026-12-11）：服务器升到 0.10.0，`cctether check` 全过；开着的会话不用重开就拿到了新的工具说明和 `body`。当时主人 Mac 上还是商店的 0.9.1 插件：带 `body: false` 会被插件拒绝，并附上「插件比服务旧，请更新」，不带 `body` 照旧能用。
> - **没做的**：「列出网站所有 cookie」的工具（理由在 SPEC：看相关请求就够，不想多一个能被拿去列别的网站 cookie 的工具）；响应体只给前 2 万字、没有翻页（以前就这样，没人提）；网址、正文里的密钥不管（承诺范围写清楚了；网址里的 `user:密码@` 记进第二节候选）。

> **2026-12-02：0.9.1，截元素时按 2 倍出图，已发布**（npm、GitHub Release、主人的服务器；商店的新包等主人上传。起因：另一个项目的子代理反馈：`screenshot` 带 `selector` 出的是 1 倍图，主人的 Mac 是 2 倍屏，转圈图标、小号等宽字看不清，只好改到服务器上的 Chromium 里按 2 倍截）。规则在 SPEC §5.2「元素截图按 2 倍出图」，实验在 §11 第 19 条，经过在 §13 v0.27。新窗口从这一段开始：
> - **做了什么**：给了 `ref` 或 `selector` 的截图（包括加 `full_page` 拼接的）每个 CSS 像素最多出 2 个图片像素，再按 Claude 的两个图片上限往下缩；视口和整页截图不变（最多 1 倍）。不看屏幕像素比：1 倍屏上 Chrome 按 2 倍重新渲染，一样清楚（按像素比挑的图片 `srcset` 除外）。不加参数。工具说明加了一句「要看清小字和图标就截那个元素」。
> - **顺手修的（以前就有）**：① `cctether mcp` 读服务回话一行最多 4 MiB，超了悄悄丢掉、那次调用一直没回音（花哨页面的 PNG 截图会碰上）：放宽到 64 MiB，超长行整行丢掉；服务那边因超长行断开以后，同一批数据里后面的请求不再执行。② 插件出图时文件超过约 3.9 MB（base64 长度）就缩小重截：插件更新了而 `cctether mcp` 还是旧版时不会再丢，也避开 Claude Code 自己把超过 5 MB 的图重新压缩（那样按图上的点点击会不准）。③ 别的调试工具（开发者工具的设备模式）模拟像素比时的纠正更准：按长边比、纠正后细调、留最接近的一张、最后核对尺寸和文件大小，不满足就报错不交图。
> - **GPT 把关**：方案挑刺 4 条都采纳（大图在中转层被丢、纠正漏掉细长元素、拼接截图会拉大充数、SPEC 说过头）；复审 3 条都改；核验三轮，前两轮又各指出几处（都改了，含一处这次自己引入的：服务断开后同一批里的请求还会执行），第三轮确认没有新问题。细节在 SPEC §13 v0.27。
> - **主人要做的**：上传商店的新包 `dist/cctether-extension-0.9.1-store.zip`（插件改了；服务端已发布）。过审后在 Mac 上截个元素看看清不清楚。
> - **测试**：端到端新增 2 条（「busy content stay under 4 MB」用随机噪点 canvas；「another debugging client」用另一个调试会话模拟 2、3、3.6、5 倍像素比，放在前台标签页上测），原有的截图测试改成 2 倍并加了「1 像素黑白条纹截出来是干净的 2 像素条纹」（拉大的会有灰边）、「漏了换算就会点到别处」的点。服务端新增：`lineSplitter` 的几种分块、`cctether mcp` 转发 6 MiB 的回话、服务因超长行断开后不执行同一批里的点击。测试的读像素工具改用 `createImageBitmap`（原来的 `<img>.decode()` 在读图页面被挪到后台时偶尔卡住）。

> **2026-11-28 晚：0.9.0，给标签页静音**（新工具 `mute_tab`、`open_tab` 的 `muted`、`list_tabs` 标出静音和正在出声的）。起因是另一个项目的 Claude 反馈「想让自己开的标签页静音，免得自动播放吵到主人，只好用 `evaluate` 包 `play()`」，主人问有没有必要做，Claude 建议做，主人定**默认不静音**。规则在 SPEC §5.2「静音 `mute_tab`，和 `open_tab` 的 `muted`」，经过在 §13 v0.26。新窗口从这一段开始：
> - **做法**：用 Chrome 自己的标签页静音（`chrome.tabs.update({ muted })`），跳转后还在、所有声音都管、页面感觉不到，不用调试器、不加权限。
> - **最要紧的一条 Chrome 规矩**（GPT 挑刺时指出，Claude 在 Chromium 源码里核实过）：插件一旦写过某个标签页的静音状态（静音或取消都算），Chrome 就不再按「网站声音设置」管它，直到关掉；右键「将网站静音 / 取消网站静音」对它不起作用。所以：能不写就不写（已经是要的样子就不写）；只取消 cctether 自己加的静音（别的报 `not_own_mute`）；**标签页离开组以后不管它**（原来想拖出组时自动取消，撤掉了：会让用户屏蔽了声音的网站响起来，也是「不碰组外标签页」唯一的例外）。代价是拖出组的标签页一直静音，README「已知的限制」写了怎么办（拖回组里让 Claude 取消，或关掉重开）。
> - **检查和写入之间的空档**（GPT 复审、核验两轮提的）：写之前读标签页、读组、再读标签页，期间收到范围相关的事件（换组、改名、挪窗口……，`tabs.js` 不防抖地计数）就从头再查，然后看暂停、马上写。`open_tab` 在挂完调试器、加载网址前再核对一次（还在组里、没暂停、要静音的还静音着），不满足就停在空白页；这道核对对不静音的 `open_tab` 也加了，修了一个以前就有的小问题（挂调试器期间被拖出组还会照样打开网页）。都有卡时间点的测试（拿掉修正会失败）。
> - **GPT 把关**：方案挑刺 5 条全采纳（撤掉自动取消是其中一条）；复审 3 条全改；核验两轮，第一轮又提 2 处（组改名、关掉时的说法）都改了，第二轮确认没有必须改的。没采纳的一条小的：`audible` 的标记叫 `playing sound`，没用它建议的 `audio recently detected`。
> - **商店 0.9.0 已过审**（2026-11-29 主人告知），主人 Mac 已自动更新。**当天在真 Mac 上试过**（Chrome 158）：`open_tab` 带 `muted` 开 example.com，用 `evaluate` 在页面里每秒放一声轻的 Web Audio；`list_tabs` 显示「muted, playing sound」，主人看到标签上有划斜线的喇叭、听不到声音；`mute_tab` 取消静音后主人听到了，关掉标签页声音就停。「被用户或别的插件静音的不取消」只在无界面 Chrome 里测过。

> **2026-11-28：0.8.3，安装向导和 `cctether check` 主动发现上传文件夹用不了**（主人定的下一步）。规则在 SPEC §8.1 第 6 步、§8.2，经过在 §13 v0.25。新窗口从这一段开始：
> - **做了什么**：服务多了管理命令 `uploads`，由服务自己（可能在沙盒里）查上传文件夹能不能用，说出原因和是哪个文件夹（路径、设备号、inode）。向导第 6 步和 `check` 去问它：能用打 ✓；原因是往上某个**自己的**文件夹同组或别人可写（Debian/Ubuntu 上早就有的 `~/.config` 常这样），向导在终端里问「改成只有你能写吗？会运行：chmod go-w -- <路径>」，同意才改；`--yes` 和 `check` 只打命令。上传文件夹本身缺写或进入权限时给 `chmod 700` 命令。别的原因只说明，不改。这些都只打 !，不算安装失败。
> - **改权限有多小心**（GPT 审了五轮，细节在 §13 v0.25）：只改按配置路径字面数出来的上传文件夹上级；从根逐级打开、每级不跟随链接（经 `/proc/self/fd`，只在 Linux 上）；核对设备号、inode、属主、写位以后对句柄 `fchmod`；同意以后再问服务、再逐级打开核对一遍才改；用 root 跑时不改；带路径的命令也只给核对得上的文件夹。没再追的残余风险写在 §13 v0.25「不再追的」。
> - **顺手修的**：安装向导在任何一道题上按 Ctrl+D，原来 Node 22 上会卡住、Node 24 上打出内部错误，现在必答题干净地停下（退出码 2），上传这道可选题当作「不改」；管理连接收到回答就彻底断开；两条以前就不稳的测试（shim 的「重启时正在进行的调用」、端到端的「上传中途弹框」）。
> - **还没做的**（第二节第 1 条里剩下的）：nvm 装的 Node 靠 `#!/usr/bin/env node` 找 node；Mac、WSL 当服务端没测过。

> **2026-11-27 晚到 11-28：在干净的机器上从头装了一遍（第二节第 1 条），修了测出来的问题，发了 0.8.1 和 0.8.2。** 新窗口从这一段开始：
> - **怎么测的**（全文在 SPEC §11 第 18 条）：主人开了一台谷歌云服务器（Ubuntu 24.04.5 精简镜像，IP 在 `CLAUDE.local.md`），Claude 照 README 当新用户：nvm 装 Node 26（长期支持版），`npx cctether@latest setup` 选 SSH 隧道，后台服务、linger、重启机器、Claude Code（官方一行命令装，没登录）注册都走了一遍；浏览器是开发机上的测试 Chrome（带工作区的插件），经 SSH 隧道配对；扮演 Claude Code 起 `cctether mcp` 调工具。另开了一个用户 `bob` 试 Ubuntu 自带的 Node 18 和 NodeSource 装到系统的 Node 22。
> - **0.8.1 修的**：① **`upload_file` 在 setup 装的 systemd 服务里一律被拒**：沙盒带来一个只映射本用户的用户命名空间，root 的目录在服务眼里属主是 65534。改成属主看不出来的目录只在本用户真实主目录的上级放行，检查完经 `/proc/self/fd` 从核对过的目录打开文件（SPEC §5.2「后台服务的沙盒里」）。② 照 setup 的提示 `npm config set prefix ~/.local` 以后，`~/.local` 不存在又被判成没权限。③ 先问「要不要装」，答了才说装不了。④ 换端口重启时提示写错。README 和「Node 太旧」的提示加了下载链接。
> - **0.8.2**：0.8.1 发布后在主人真 Mac 上试上传仍被拒，原因是主人的 `~/.config` 同组可写（771；Debian/Ubuntu 的 umask 002 常见结果）。试了两种放宽，GPT 都否了（SPEC §5.2「同组可写的文件夹」），规则不变，只让报错说清楚是往上第几层、提示 `chmod go-w`。主人的服务器上用 `chmod g-w ~/.config` 解决。另外修了一条以前就不稳的端到端测试。
> - **测出来、没改的**（第二节第 1 条）：nvm 装的 Node 靠 `#!/usr/bin/env node` 找 node；`check` 看不出上传能不能用；同组可写的文件夹要用户自己改（可以让 setup 主动发现并问）。另外 Node 26 在精简版 Ubuntu 上缺 `libatomic1`（Node 的事）；linger 要用户自己 `sudo`（setup 给了命令）。
> - **临时服务器**：测完要提醒主人删掉（忘了删每月一百多元）。
> - **GPT 把关**：0.8.1 方案挑过刺，复审 2 条、核验两轮（又提 3 条、1 条），都处理了；0.8.2 的两种放宽各审了一轮，都撤掉。细节在 SPEC §13 v0.23、v0.24。

> **2026-11-27：「上传文件」做完了，0.8.0 已发布**（npm、GitHub Release、主人的服务器；主人说「开工」，并说 0.7.0 的商店包先不传，全部做完一起传）。 新窗口从这一段开始：
> - **主人要做的**：① ~~上传商店的新包~~（主人 2026-11-27 已上传 `dist/cctether-extension-0.8.0-store.zip`，**当天过审**，主人 Mac 上已是 0.8.0）一次带上 0.6.x 的 iframe、0.7.0 的拖拽和这次的上传文件，0.7.0 的不用传了。商店介绍的功能列表多了「拖拽」和「上传文件」，调试器权限的理由也多了半句（`store/listing*.md` 已改），上传时顺手把介绍文字也更新。② 商店版过审以后，在真 Mac 上试一次上传文件（顺便看插件的内存，见下面），再请 Oracle 那个项目的 Claude 用一次（iframe、`file`、拖拽、上传文件）。
> - **下一步（主人 2026-11-27 定）：在干净的机器上从头装一遍**（第二节第 1 条）。商店 0.8.0 主人已经上传，过审以后主人开一台谷歌云服务器，开新窗口把外部 IP 给 Claude。配置已和主人说好：e2-small（2 核 2 GB）、Ubuntu 24.04 LTS、10–20 GB 标准盘、asia-southeast1、只开 SSH、什么都不预装；创建时加了 coding 的公钥（`~/.ssh/id_ed25519.pub`，用户名 `guchaorui`）。IP 记进 `CLAUDE.local.md`，不进仓库。测完提醒主人删掉服务器（忘了删一个月约一百元）。
>   - 怎么测：照 README 当新用户走。① 装 Node 22，`npx cctether@latest setup` 选 SSH 连法；② 看 systemd 用户服务和 linger 装好没有，重启机器确认自己起来；③ `cctether check`；④ 装 Claude Code，看 setup 能不能注册 MCP（不登录主人的账号）；⑤ 浏览器用 coding 上的测试 Chrome（`test/e2e/lib/chrome.js` 的 `launchChrome` 带工作区插件），经 SSH 隧道连到新机器的服务，配对后经 `cctether mcp` 调几个工具，包括 `upload_file`。不动主人 Mac 上的插件。结果和发现的问题报给主人，记进本文和 SPEC。
> - **0.8.0（`upload_file`）**：把运行 Claude Code 那台电脑上的文件交给网页的上传框，或者拖进放置区。规则在 SPEC §5.2「上传文件 `upload_file`」（含「施工时定下的细节」），经过在 §13 v0.22。要点：
>   - 文件只能来自 cctether 的上传文件夹（`~/.config/cctether/uploads/`，服务自己建，权限 700）。Claude 先把文件复制进去，再传文件名。不收路径、链接、硬链接；上面任何一级文件夹别人能改的话就不干。一次最多 10 个、合计 20 MiB。
>   - `tab` 和 `origin`（哪个网站）都必填，交付前那一刻再核对：还在标签组里、没暂停、没跳转、没弹框、还是那个网站、还是那个元素。中途出事就说「什么都没给」；说不准的时候说「可能已经给了，先看页面」。
>   - 协议多了一样：服务发给插件的大消息也能分段（只给上传文件用），插件在连接时声明自己会拼。旧插件配新服务：上传会说「请更新插件」，别的工具照常。
>   - 慢网也试了：20 MiB 经过限速 1 MiB/s 的转发，31 秒传完，连接没断。插件后台的内存峰值约 85 MiB（JS 堆 56 MiB 加 ArrayBuffer 28 MiB，测试 Chrome 里量的）。主人真 Mac 上的峰值和真实慢网还没测，要等商店过审。
>   - 真实组件试了 react-dropzone：给它的上传框设文件能用；往它的放置区「拖」进去不行（它要的东西合成的拖放给不出），所以工具会提示改用放置区里的上传框（SPEC §11 第 17 条）。
>   - 顺手补了 0.7.0 漏掉的：弹窗「最近操作」里的「拖拽」原来显示英文工具名 `drag`，现在中英文都有名字了，还加了测试防止再漏。
> - **GPT 把关**：方案在上次（v0.21）已经挑过刺。做完后复审提了 6 条，都改了，又核验了五轮才没有必须改的（细节在 SPEC §13 v0.22）。改出来的主要是：排队超时的调用不会被晚发（这条本来会造成重复点击）、用户按 Esc 能取消上传、慢网时分段改小到 16 KB、网页拿到文件后能写进去的东西（弹框文字、跳转后的地址、标题）不再带回给 Claude 和活动记录。开工时 GPT 的每周额度只剩 3%，复审完刚好重置（现在 1%，12/4 重置）。
> - **0.6.2、0.7.0（已发布）**：开着的会话在服务升级后拿到新工具（§13 v0.19）；新工具 `drag`（§13 v0.20）。

**2026-11-26：0.6.0 做完并已发布，随后补发 0.6.1**（npm、GitHub Release、主人的服务器；商店的新包等主人上传，直接传 0.6.1 的）。起因是又一个项目的 Claude 在 Oracle 云控制台里用 cctether，主人转来反馈：控制台把整个表单放在同源 iframe 里，`read_page` 只读回页眉页脚，按文字找「创建」说没有；400 多行的脚本每次都要整段贴。做的过程中它又补了两条：往 iframe 里的输入框打字报「不是文本框」（同一个原因）；14 KB 的脚本又整段贴了两遍。规则全在 SPEC §5.2「同源 iframe，和 `evaluate` 读脚本文件」，经过在 §13 v0.17。
- **同源 iframe 和页面本身一样能用**：读页面、按选择器和文字找、点击、输入、选下拉框、滚动、等待、截图都进得去；别的网站的、加了 sandbox 的写出它声明的地址（去掉参数）。跨页面不明确（好几个 iframe 都匹配、文字在不止一个页面里完全相同）就列出候选，不替 Claude 选。
- **`evaluate` 的 `file`**：只读 cctether 自己的脚本目录（`~/.config/cctether/scripts/`，权限 700，不能是链接），由服务读出来当 `expression` 发出去，旧插件也能用。主人服务器上已经在真链路上试过（读到了 example.com 的标题，`../config.json` 被拦下）。
- **顺手修的**：发给插件的消息太大时，原来会把加密计数弄乱、连接断掉（以前就有的问题）；在 iframe 里把元素滚进来时，外层页面会被带着挪几个像素；截图坐标原来查不出页面里的 div 滚动过。
- **GPT 把关**：方案挑了两轮刺，做完复审一轮（4 条要紧的、3 条次要的，都改了），核验两轮（第一轮又指出 4 处，都改了；0.6.0 发布后第二轮确认都修好了，又指出两处小的，改成 0.6.1，见 SPEC §13 v0.18，这两处没再送核验）。没采纳的和理由在 SPEC §13 v0.17。
- **还不支持**：把 iframe 里滚动的内容一次截全（提示 Claude 边滚边截）；在旋转、缩放过的 iframe 里按位置点击。

**顺带记一个这次自己用 cctether 时的不顺手**（全局 CLAUDE.md 要求汇报）：服务端升级以后，已经开着的 Claude Code 会话手里还是旧的工具清单，用不了新参数，只好自己写脚本走 `cctether mcp`（这次验证 `file` 又是这样）。2026-11-27 的 0.6.2 解决了（见上）。

**两个阶段都做完了，项目已经公开发布，主人自己每天在用。** 主人 2026-11-09 说先做到这里。2026-11-17 加了 `resize_viewport`、`set_color_scheme`（0.4.0），已发布，商店版 11-18 过审。

**2026-11-25：按另一个 Claude 的使用反馈做了 0.5.0。2026-11-26 主人同意后已发布**（npm、GitHub Release、主人的服务器）；商店的新包等主人上传、过审。 另一个项目的 Claude 在谷歌云控制台里用了八九十次 cctether，按能省多少排了六条反馈，主人转过来说「你看看能怎么优化吧」。做了的（规则在 SPEC §5.2「按另一个 Claude 的使用反馈改的六处」，GPT 意见在 §13 v0.15）：
- 按文字找元素、点击（`find`/`click`/`hover`/`scroll` 加 `text`），只对唯一一个完全相同的动手，否则列出候选。
- `select_option` 能用在声明了 combobox/listbox 的自定义下拉框上：只认它用 `aria-controls`/`aria-owns` 指明的列表，不猜。
- 截图有编号，`click`/`hover`/`scroll` 带 `screenshot` 就能直接用图上的坐标；截图后页面滚动、跳转、视口变了会拒绝。截图尺寸同时管 Claude 的两个上限（原来 16:9 的大视口坐标会差 7%）。
- `wait_for` 说明「一开始就有」、最长 10 分钟；`navigate` 能接着等某个条件；`evaluate` 会等返回的 Promise。
- `read_page` 清单去掉重复（藏起来的单选框用 label 代表），对话框、主要内容排前面，导航放最后。
- `screenshot` 给元素加 `full_page` 能把一个滚动区域整个截下来（边滚边截再拼）。
- 新服务端配旧插件时，参数报错会说明是插件太旧。

做完以后测试全过。GPT 复审提了 7 条，都改了，又核验了四轮才没有必须改的（细节在 SPEC §13 v0.15）。复审还顺带堵上了一个所有工具都有的时间差：标签页在「确认在组里」和「挂上调试器」之间被拖出组，原来会被操作一小会儿。**2026-11-26 商店 0.5.0 过审**，商店里的包和发布的逐个文件核对过。随后在主人的真 Mac 上用公开演示网站（MUI、Angular Material）试了新功能：截图编号点击、按文字点击、元素清单分组、整页截图的提示都正常；试出三处要改（自定义下拉框要等弹出动画放完再点、选完要等菜单关上；Angular 下拉框「显示的文字」算进了选项；截滚动区域时外面浮着的 cookie 提示框被截进每一段），**改成了 0.5.1**（SPEC §13 v0.16），测试全过，GPT 复审的 4 条都改了、核验过。**0.5.1 2026-11-26 已发布**（npm、GitHub Release、主人的服务器），商店版当天过审，主人的 Mac 已自动更新，三处修正在真 Mac 上复测过，都好了（SPEC §11 第 13 条）。除此之外没有做到一半的事。

已知还没解决的问题：有界面模式下有一条旧测试偶尔失败，原因还没查清（见「坑」→「测试」）。

| 在哪 | 版本 | 说明 |
|---|---|---|
| 仓库 `main` | 0.10.2 | 已公开（`guchaorui/cctether`），GitHub 上的测试全过 |
| npm（`cctether`） | 0.10.2 | 2026-11-09 起由 GitHub Actions 可信发布，带来源证明（发布后几分钟 npm 才查得到） |
| GitHub Release | v0.10.2 | 附插件 zip、npm 包和校验和；两个插件 zip 和本地打的一致（2026-12-24 核对过） |
| Chrome 应用商店 | 0.10.2 | 2026-12-23 过审。只改服务端的版本不传商店，所以商店版可以落后于 npm。[商店页面](https://chromewebstore.google.com/detail/cctether/mbkadoolgknacadjkfjjajldmllbkdib)，插件 ID `mbkadoolgknacadjkfjjajldmllbkdib` |
| 主人的服务器 | 0.10.2 | 2026-12-22 从 npm 装的，2026-12-24 `cctether check` 全过 |
| 主人的 Mac | 商店版 0.10.2 | Chrome 158，连接正常（升级服务时断开十几秒后自己连回来） |
| 官网主页 | 已有卡片 | site-ops 做的。要改卡片交给 site-ops |

- **测试**：0.10.2 时服务端 177 个，端到端 102 个（有 1 个平时跳过）。以前的说明：服务端 146 个（0.9.1 的：`mcp.test.js` 的 `lineSplitter`、`shim.test.js` 转发 6 MiB 的回话、`daemon.test.js` 超长行断开后不执行同一批里的请求；0.8.3 的在 `setup.test.js` 末尾：向导和 `check` 发现上传文件夹的问题、只在同意时改、核对不上不改不给命令、Ctrl+D；`uploads.test.js` 的 `uploadsDirStatus`；0.8.1 的在 `uploads.test.js` 末尾：沙盒里属主看不出来的几种情况，其中一个在开发机上用 `unshare --user --map-current-user` 真建命名空间，Ubuntu 24.04 这类不许建的地方会跳过；`setup.test.js` 末尾：npm 全局目录还没建出来、不能写时不提问；0.6.2 的在 `server/test/shim.test.js`：假的常驻服务 + 子进程跑的 `cctether mcp`；0.8.0 的上传目录在 `uploads.test.js`，分段协议在 `fragments.test.js`：带背压的限速转发、按规矩乱发的假服务）；端到端 96 个（95 个通过，1 个要有界面的 Chrome，GitHub 上会跳过；0.9.1 的截图测试搜 `rendered at 2×`、`busy content`、`another debugging client`）。静音的 5 个在 `tools.test.mjs` 末尾，测试页 `fixtures/pages/sound.html`（点一下放一段 Web Audio）；「别的插件」用测试插件 `fixtures/ext-logger` 的 `act.html` 页面来静音；卡时间点的办法是在后台给 `chrome.tabGroups.get`、`chrome.debugger.attach` 打补丁。上传文件的两个测试在 `tools.test.mjs` 末尾，测试页 `fixtures/pages/upload.html`、`upload-one.html`，经真服务的一个在 `fullstack.test.mjs`；拖拽的在它们前面，测试页 `fixtures/pages/drag.html`；iframe 的再前面，测试页 `fixtures/pages/frames.html`、`frame-inner.html`（别的网站用 localhost 对 127.0.0.1 来模拟）。
- **两个新工具在主人的真 Mac 上试过的（2026-11-18，Chrome 157，Retina 屏，系统是浅色）**：调到 390 宽、只改高度、调到比窗口还高（1280×2000）；截图是 1 图片像素 = 1 CSS 像素，按截图坐标点击点得中；强制深色、再恢复跟随系统；跳到别的页面后两个模拟都还在；恢复后回到真实大小（1710×806）；标签页在前台和在后台都试了；在一个真实网站上（nodejs.org）也试了。模拟自动结束后的提醒两种情况都试了：5 分钟没操作后，下一次截图的说明末尾带了一句提醒，再下一次就不带了；Mac 断线几分钟再连上后，按旧坐标点击被拒绝了一次，之后正常。两种情况下页面都回到了真实大小和浅色。
- **主人在真 Mac 上确认过的**：合盖再打开，连接很快恢复；常用快捷键都对（清单在 SPEC §13 v0.10）；商店版能连上服务端，整条链走通。
- **外部反馈**：GitHub 上目前 1 个 star，没有 issue（2026-12-24 查）。还没有别人用过的反馈。

**主人已经定了的，不用再问：**

- 发布前不加「在 GitHub 上点批准」（SPEC §8.3），推版本标签就等于发布。
- **做完了可以直接发布**（主人 2026-11-26：「以后做完了可以直接发」）：测试全过、GPT 复审过、提交 push、GitHub 上的测试过，就照第三节发布并升级主人的服务器，发完汇报。商店的新包仍让主人上传。
- 商店只在插件代码改了才提交新版本，商店版可以落后于 npm。
- npm 的发布权限（包的 Settings → Publishing access）：主人 2026-11-09 打开设置页，选的是第一项「要求两步验证，不接受绕过两步验证的令牌」。可信发布不受影响。Claude 看不到这个设置，只看过主人的截图。

**还等主人定的：**

- **请 Oracle 那个项目的 Claude 再用一次**（商店版更新以后）：看 iframe、`file`、拖拽、上传文件在真的控制台里好不好用。它的会话要是开在 0.6.2 之前，要重开一次 Claude Code。

- **请谷歌云那个项目的 Claude 再用一次**（不急，主人方便时）：看那六条反馈在真的控制台里是不是解决了。有新反馈就照这次的流程改。
- 中英文介绍（不急，主人不提就别催）：Claude 写过草稿给主人，发不发、发到哪由主人定。Claude 不代发。

## 一、新窗口怎么接手

1. 问主人这次想做什么。主人只说「继续优化」的话，把第二节的清单用大白话讲给主人，让主人选。清单里的事主人都还没同意做。
2. 动手前先确认现状没变：`git status`、`npm view cctether version`、`cctether check`。
3. 主人在用的服务就在这台开发机上。改代码不影响它，但试 setup 和起服务时要小心（见「坑」）。
4. 改完照 `CLAUDE.md` 的规矩走：改需求、架构或协议先改 SPEC；界面要截图看；安全相关要配测试；提交后 push；做完（测试、复审、GitHub 上的测试都过）直接发布，发完汇报（主人 2026-11-26 授权）。

## 二、接下来可以优化的（候选清单，按 Claude 的建议排序）

**先把「别人能不能装上」验证了。** 项目是给别人用的，这一段却测得最少：

1. ~~在一台干净的机器上从头装一遍~~：2026-11-27 做完（Ubuntu 24.04，SPEC §11 第 18 条），测出来的问题在 0.8.1 修了。剩下没改的两条：
   - **用 nvm 装 Node 的人**：注册给 Claude Code 的命令是 `…/bin/cctether mcp`，靠第一行 `#!/usr/bin/env node` 找 node。从交互终端起的 Claude Code 没问题；在没加载 nvm 的环境里（`ssh 服务器 'claude -p …'`、定时任务、项目里 `.nvmrc` 切到旧 Node）会起不来或用错 Node。可以考虑：`node` 和 `cctether` 在同一个 bin 目录时，注册成 `<那个目录>/node <cctether> mcp`（Homebrew 的也是稳定的链接路径）。要注意已经注册过的用户重跑 setup 会被问要不要替换。
   - ~~上传目录往上有同组可写的文件夹~~：0.8.3 做了，安装向导和 `check` 主动发现、向导问了才改（SPEC §8.1 第 6 步）。规则本身不要放宽：两种放宽 GPT 都否了，理由在 SPEC §5.2「同组可写的文件夹」。
   - ~~`cctether check` 看不出上传能不能用~~：0.8.3 一起做了（服务的管理命令 `uploads`）。
   - Mac、WSL 当服务端仍没测（下面第 2、3 条）。HTTPS 连法在干净机器上没测（要域名和开 80/443）。
2. **Mac 当服务端。** 代码里没有 Mac 的后台服务（launchd），setup 在 Mac 上不会装开机自启，靠 Claude Code 启动时把服务拉起来。文档写的是「没测过，欢迎反馈」。Claude 碰不到 Mac，要主人配合，或者等用户反馈。
3. **WSL 当服务端。** 同样没测过，开发机上测不了。

**再补工具的缺口。** 现在有 25 个工具（0.9.0 加了 `mute_tab`），这几件事 Claude 做不了：

4. ~~上传文件~~：2026-11-27 做完，0.8.0。
5. ~~拖拽~~：2026-11-27 做完，0.7.0。
6. **每个 Claude 窗口各用一个标签组。** 现在所有窗口共用一个「cctether」组，同时开几个窗口时看得到彼此的标签页，可能互相干扰。这会改标签页范围，属于安全相关，必须配测试。
7. **长页面分段截图。** 现在截整页时，很长的页面会被缩得很窄。
8. **真正的手机模拟。** 要有触摸、UA、手机的视口规则；现在的 `resize_viewport` 只是「窄的桌面视口」。别的媒体模拟（减少动画、打印样式）也还没做。

**iframe 里滚动的内容一次截全**（0.6.0 没做，SPEC §5.2「还不支持」）：GPT 认为要每一步核对 iframe 的位置和滚动、加锁、要求整个区域都在屏幕里。

**拖拽的后续**（0.7.0 没做，SPEC §5.2「拖拽 `drag`」）：拖到视口外时自动滚动；对话框关掉以后自动松开鼠标；从页面拖进 iframe（跨文档）没专门测过；拖的过程中 iframe 换了页面不会让它停下。

**上传文件的后续**（0.8.0 没做，SPEC §5.2「上传文件 `upload_file`」）：拦截「选择文件」窗口（点按钮才临时造输入框的网页用得上；GPT 认为要把时间窗口压到几秒、只认能证明的输入框，见 SPEC）；让 react-dropzone 这类放置区也认合成的拖放（要在页面里动 `getAsFileSystemHandle`，没做）；上传时别的调用要等文件发完（慢网时会等很久，超时的不会再被发出去）；线路慢到约 1.6 KB/s 以下时上传可能被当成断线；别的工具还是不响应取消（Esc），只有上传响应。

**这次反馈里没做、或者做了一半的：**

- **测试 Chrome 里后台标签页点击慢**（每个鼠标事件约 0.3 秒）。2026-11-26 在主人的真 Chrome 上量过：后台标签页点一次 0.1–0.2 秒，所以只影响端到端测试的时长，不影响使用。
- **用户按 Esc 取消时，插件不知道。** 服务端收到 MCP 的取消通知不转给插件，10 分钟的 `wait_for` 会一直等到超时（只读页面，没有副作用）。要改协议。
- **长的滚动区域截全以后字很小**，和整页截图一样（下面第 7 条）。
- **截图上叠编号**（反馈里提的另一种做法）：没做，编号在 `read_page`/`find` 里已经有了。

- **响应体翻页**：现在只给前 2 万字，没法看后面（`read_page` 有 offset 翻页，这里没有）。没人提过。

- **`content-visibility: auto` 的内容在屏幕外时读不到**（2026-12-22 做 0.10.2 时发现，原来就有）：有些长页面让浏览器先不画屏幕外的部分，`innerText` 对那部分返回空，`read_page` 会少一截，也不提示。滚到那里再读就有。要修的话，可以在 `textOf` 里对这种容器一直拼到文字节点，难点是怎么便宜地找出它们（计算样式要逐个元素问）。

**2026-12-24 的反馈（另一个项目的 Claude，主人转来；第一条放进 0.11.0，其余三条 0.11.0 发布以后再做）：**

- ~~`type` 往网页终端里打字，说打了 363 个字，终端只收到回车~~（谷歌云的 Cloud Shell）：主人 2026-12-24 说放进 0.11.0。原因查清了：终端开着「屏幕阅读器支持」时只认真实按键，见 SPEC §5.2「往网页终端里打字」和 §11 第 23 条。
- **`network_requests` 没法只要正文**：想看一条 95 个字的返回内容，连带给了全部请求头和 59 条 cookie。现在只有反过来的 `body: false`（只要头）。可以考虑加一个「只要正文」的选法。
- **`read_page`、`find`、`screenshot` 没法遮住页面上的机密**：页面上有明文令牌时，那个 Claude 只好自己写脚本、遮着读。可以考虑：读之前指明哪些元素要遮（截图上盖住、文字换成长度），或者自动认出常见样子的密钥。要先想清楚：认不全时不能让人以为一定遮住了。
- **`click` 没法说「这一行的 Edit」**：表格里每行都有一个 Edit，得先用脚本给按钮做记号。`selector` 加 `text` 只在匹配选择器的元素本身里比文字，CSS 又不能按文字选行。可以考虑：加一个「在含某段文字的那一行（列表项、卡片）里找」的参数；或者先做便宜的一步，文字有好几个匹配时，候选里带上各自那一行的文字，Claude 就能直接用编号点。

**同一天稍后又来的两条（同一个 Claude；主人定：编辑器直接在网页里的放进 0.11.0，其余 0.11.0 发布以后和上面三条一起做）：**

- **`type` 往网页代码编辑器里打多行代码，全打歪了**（0.11.0 先做编辑器直接在网页里的，规则见 SPEC §5.2；**嵌在别的网站 iframe 里的还没做，那个 Claude 遇到的就是这种**）：编辑器是嵌在别的网站小窗（跨站 iframe）里的 VS Code 那种（Monaco）。它把塞进去的文字当成一个键一个键敲的：每次换行自动加缩进，左括号自动补右括号。那个 Claude 只好打成一行，再用编辑器的替换功能换回换行。
  - 实验（无界面 Chrome 156，13 行带缩进的 JavaScript）：Monaco 的两种输入方式都坏，332 个字变成 742 个，末尾还多出一个 `}`，代码是真的坏了，不只是歪；CodeMirror 5、6 和 Ace 一字不差。
  - 改成「粘贴」就一字不差：在编辑器里拿着焦点的元素上发一个带文字的 `paste` 事件，不碰用户的剪贴板；从 cctether 自己的隔离环境里发也行。五种编辑器都对。
  - 编辑器在别的网站的 iframe 里时，cctether 现在看不进去，要先用 `Target.setAutoAttach`（`flatten: true`）临时连上那个 iframe，在里面发，实测五种都对，不到 0.3 秒。`Target.attachToTarget` 插件不让用。子会话要 Chrome 125，插件现在最低是 120，旧版本要有退路。用别的办法（输入法那条路）不可靠：有的编辑器会贴两遍。
  - 顺带：Monaco 新的输入方式（EditContext）下，结果说「不是文本框，文字可能没进去」，不对。
- **`type` 不能像 `evaluate` 那样读文件**：5000 多字的代码完整打了两遍。可以考虑：加 `file`，从上传目录 `uploads/` 读（那里放的本来就是要交给网页的东西；`scripts/` 里的是要执行的，不混用），UTF-8 文字，上限和 `text` 一样是 10 万字。只改服务端，读出来当 `text` 发，旧插件也能用。

**同一天又来的一条（又一个对话里的 Claude，主人转来；主人说先记着，还没定什么时候做）：**

- **截整页长图时，固定在屏幕上的东西重复出现**：图上，cookie 提示条和右下角的客服按钮各出现了 4 次，左边两个栏目标题也各出现了 2 次，结果里一个字没提。
  - 那一页本身不滚动，滚动的是里面的一个大容器，所以整页图是边滚边截、4 张拼起来的（`screenshot` 带 `selector` 加 `full_page`，`tools/page.js` 的 `scrollerShot`）。普通网页一次截成，不会这样。
  - 原因：`page-scripts.js` 的 `edgeBars` 只认两种东西：容器里紧贴着上边或下边的条，和容器外面盖上来的东西。提示条、客服按钮在容器**里面**，又离边上有一点空，两种都不算，于是每张都拍进去了，也没有说明。重复的栏目标题是 `position: sticky` 的，拼接处前后两张各拍到一次。
  - 可以考虑：容器里 `position: fixed` 的东西也算盖住内容，被它挡住的那一块从相邻的一张里取（相邻两张多重叠一点），它自己只在最后一张里留一次；做不到的至少在结果里说「这几样会重复出现」。

**小事，顺手就能做：**

9. **打开 Dependabot 安全提醒。** 仓库现在是关着的。依赖只有 `ws` 一个，开了也不吵。这是改仓库设置，先问主人。
10. **操作时页面上的提示。** SPEC §6.2 写的「可选，做得好看就做」，还没做。Chrome 的调试提示条已经能说明情况，所以不急。

**以后再说：** 下载文件、录 GIF、书签和历史、多个浏览器同时连、Firefox 和 Safari（SPEC §12）。没人要之前不做。

## 三、发新版本的步骤

1. `server/package.json`、`server/package-lock.json`、`extension/manifest.json` 的版本号一起加；测试全过；提交、push。
2. 确认这件事已经做完（测试全过、GPT 复审过、GitHub 上的测试过）。主人 2026-11-26 起授权做完就直接发，不用再问。推标签：`git tag -a v<版本号> -m "cctether <版本号>" && git push origin v<版本号>`。这一推就会发布：GitHub Actions 跑全部测试，通过后用可信发布发到 npm（不用登录，也不用点确认），再建 Release 草稿。
3. 核对：`SHA256SUMS` 和本地 `node scripts/pack-extension.mjs`、`--flat` 打出来的一样，npm 包的 sha1 和 `npm view cctether@<版本号> dist.shasum` 一样。写说明，发布：`gh release edit v<版本号> --notes-file ... --draft=false --latest`。
4. 插件代码改了的话：让主人照 `store/README.zh-CN.md` 末尾上传新的 `-store.zip`、提交审核。只改了服务端就不用，商店版可以落后。
5. 升级主人的服务器（`npm install -g cctether@latest && systemctl --user restart cctether`），跑 `cctether check`。要回退：把 `latest` 换成旧版本号，再重启。

可信发布出问题时的备用办法：让主人 `! npm login`，然后 `cd server && script -qfc "npm publish --access public" <日志文件>` 放后台跑（要有终端，npm 才会打出确认网址并等待），把网址给主人确认。再重跑那次 Release 运行，已经发过的版本会自动跳过 npm 这一步。

## 四、东西都在哪

| 想找 | 看哪 |
|---|---|
| 每个版本改了什么、为什么 | SPEC §13（第二阶段的两轮审查在 v0.6、v0.7） |
| 第一阶段的安全审查 | SPEC §6.3；攻击测试在 `server/test/security.test.js`、`test/e2e/security.test.mjs` |
| 占用多少内存和上下文 | README「占用大吗？」 |
| 让 Claude 帮别人装的提示词 | `docs/setup-with-claude.md`（中文版 `.zh-CN.md`） |
| 商店要填的内容、审核问到权限怎么答 | `store/listing*.md`；上传步骤 `store/README.zh-CN.md`；宣传图 `store/images/`（`scripts/store-images.mjs` 生成） |
| 主人的部署、账号、怎么升级 | `CLAUDE.local.md` |

## 开发机上测不了、还没专门确认过的

- 上传文件在主人真 Mac 上（商店过审以后）：插件后台的内存峰值（测试 Chrome 里 20 MiB 约 85 MiB）、真实的慢网和反向代理（开发机上用限速转发模拟过）、一个真实网站的上传（开发机上只试了测试页和 react-dropzone）。

- 拖拽在主人真 Mac 上的 Chrome 里（商店过审以后）：开发机上无界面、有界面的 Chrome for Testing 156 都测过。插件声明的最低版本 Chrome 120 上没试过「鼠标事件转成 HTML 拖放」。
- 0.6.2：2026-11-27 在一个真的 Claude Code 会话里确认了（会话开在 0.7.0 的服务上，服务升到 0.8.0 以后 `upload_file` 不用重开就出现了，调用也正常）。原来只在 `claude -p` 里试过（§11 第 15 条）。

- 真实断网时，扩展后台收不收得到 offline/online 事件（收不到也没关系，每秒会读一次联网状态）。
- 界面在 Mac 上的样子：开发机没有苹方字体，截图里中文标题是常规粗细。
- 0.5.x 的新功能没在真的谷歌云控制台上试过、0.6.0 的 iframe 没在真的 Oracle 控制台上试过（那是主人登录的账号，Claude 不自己去点）。0.6.x 的插件部分要等商店过审才到主人的 Mac 上，在那之前只在开发机的测试 Chrome 里测过。在主人的真 Mac 上用公开演示网站（MUI、Angular Material）试过的见 SPEC §11 第 13 条。
- 第二节第 2、3 条：Mac 和 WSL 当服务端。（干净的 Ubuntu 上真实的 systemd 流程 2026-11-27 测过了，见 SPEC §11 第 18 条。）
- `resize_viewport` 和 `set_color_scheme` 在主人的真 Mac 上还没试成的：
  - 主人的 Mac 是深色时强制浅色（试的时候系统是浅色）。自动测试里用 `--force-dark-mode` 测过。
  - 页面缩放不是 100% 时调宽度（自动测试里测过）。
  - 标签页在前台、宽度被调窄时，主人眼里页面是什么样子（Claude 只看得到截图）。

## 已知的限制（文档里已经写了）

- 别的网站的 iframe、加了 sandbox 的 iframe 里的元素、控制台和网络请求拿不到（会写出它声明的地址）。同源 iframe 一页最多跟 20 个、5 层；旋转、缩放过的 iframe 能读不能按位置点；iframe 里滚动的内容不能一次截全。
- `evaluate` 的 `file` 只读 cctether 的脚本目录；这个目录是链接、或者别人有权限时，`file` 不能用。
- 封闭的 shadow DOM 读不了（隔离环境里没有能进去的接口）。开放的能读文字、列元素、按文字找；CSS 选择器和 html 模式进不去。
- `reload_extension` 只能让代码改动生效，manifest 改了要用户手动在 chrome://extensions 点重载（SPEC §11 第 2 条）。
- 截整页时，很长的页面会被缩得很窄（为了不超过图片尺寸上限）。
- `resize_viewport` 模拟的是窄的桌面视口，不是手机（UA、触摸、像素比不变）；标签页 5 分钟没操作或暂停后模拟自动结束，Claude 下次操作时会收到一次提醒。
- `set_color_scheme` 只对跟着系统深浅色走的网页有效；网页自己的主题开关和存下来的主题它不去动。和调宽度一样，5 分钟没操作或暂停后自动恢复，并提醒 Claude 一次。
- 自定义下拉框：没用 `aria-controls`/`aria-owns` 指明列表的、只渲染一部分选项的（虚拟列表，比如 Ant Design），`select_option` 不会替 Claude 选，只列出看得见的选项，让 Claude 自己点。菜单按钮（`aria-haspopup="menu"`）不算下拉框。
- `upload_file`：用脚本事件给上传框设文件，应付不了浏览器的「选择文件」窗口；非要真人选的网页不认；有些放置区（react-dropzone）不认合成的拖放，要改用它的上传框。文件只能来自上传文件夹，最多 10 个、合计 20 MiB；别的网站的 iframe 里的上传框、选文件夹都不支持。上传期间这条连接上别的调用要等文件发完才发。
- 截图编号只在调试器挂着时有效（5 分钟没操作或暂停后就没了）；拼出来的滚动区域截图不能拿坐标点。
- 把滚动区域截全时会真的滚动它，页面可能因此加载新内容；虚拟列表的内容可能不全。只拼竖向。

## 反馈里查过、不是 cctether 的问题

主人转来的反馈先对照查一下，是网页自己的行为就不改代码，记在这里，免得以后重查。

- **Next.js 网页里 `self.__next_f` 是空的**（2026-12-17，buysellvouchers 那边读订单状态页时）：新版 Next.js 的页面加载完以后，会把这个数组清空、换掉它的 `push`，用来省内存，页面数据只留在 `<script>` 标签里。在开发机的测试 Chrome 里不经 cctether 直接看 nextjs.org（Next.js 16）也一样：数组长度 0，44 个脚本标签里都有数据。所以从 `document.scripts` 的文字里取是对的。工具说明里不写：这是个别网站框架的事，写进去每个会话都要多读。

## 坑

**发布：**

- 推了标签以后，如果 npm 那一步失败：标签已经在 GitHub 上了，别删了重推（改已经 push 的东西要先问主人）。先看失败原因；不用改代码的，重跑那次运行就行；要改代码的，加一个小版本号重新走。npm 上的版本号用过就不能再用。
- `release.yml` 不能改名，发布这一步也不能挪到别的文件：npm 只认这个文件名。
- 发布完要等一会儿，`npm view` 才看得到新版本：以前几十秒，2026-12-22 发 0.10.2 时等了几分钟（日志里写着「Your package is being processed and may take a few minutes」，发布那一步是成功的，等着就行，别重发）。
- 发布后马上升级服务器时，`npm install -g cctether@latest` 可能用本机缓存的旧清单，报 `notarget`、什么也没装（2026-12-22 撞上，服务还是旧版，`cctether check` 照样全是勾）。加 `--prefer-online` 重装，并看 `cctether version` 是不是新版本号。
- 手动跑的 `npm publish`、`npm trust` 都要有终端才会打出确认网址，所以用 `script -qfc` 放后台跑。`npm trust list` 也要登录。开发机上的 npm 登录已退出，要用时让主人 `! npm login`。
- 商店报「无法访问隐私权政策链接」时，先用没登录的方式查（`curl`，或无痕窗口）。GitHub 故障时登录的人打得开、没登录的打不开（Google 的检查程序不登录），2026-11-09 就撞上过一次，恢复后重新提交就过了。2026-11-29 提交 0.9.0 时又报了一次，那时 GitHub 状态页全部正常、没登录也打得开，主人后来重新提交就过了，多半是 Google 那边临时没连上。查 `https://www.githubstatus.com/api/v2/incidents/unresolved.json`。
- 想核对商店里的包：`curl -L "https://clients2.google.com/service/update2/crx?response=redirect&prodversion=156.0.0.0&acceptformat=crx3&x=id%3Dmbkadoolgknacadjkfjjajldmllbkdib%26uc"` 下载 CRX，跳过文件头（4 字节 `Cr24` + 4 字节版本 + 4 字节头长度 + 头）后面就是 zip。正常情况下只有 manifest 不同（没有 `key`，商店加了 `update_url`），另外多了商店的签名文件 `_metadata/`。

**在开发机上试东西：**

- **试 setup 要特别小心**：主人在用的服务就在这台机器上（端口 27182、`~/.config/cctether`、systemd 服务 `cctether`）。一定要设临时的 `CCTETHER_HOME`、换端口、加 `--no-service`；碰 `claude mcp` 时设临时的 `CLAUDE_CONFIG_DIR`。setup 起的服务记得 `cctether stop`。
- 自己起的常驻服务要传对环境变量：`spawnDaemon` 不传 env 时用的是当前进程的环境，测试里会指到主人的真实配置（撞到过一次，因为主人的服务已经在跑，新起的那个自己退出了，没造成影响）。
- 配置目录路径太长时 Unix socket 建不起来，会改用 `$XDG_RUNTIME_DIR`（SPEC §4.5）。临时测试目录尽量用短路径。
- systemd 用户服务的 PATH 里没有 `~/.local/bin`，服务单元里要写 node 的完整路径（setup 生成的就是完整路径）。
- 改了服务端代码，要打包安装再重启服务，主人在用的才会变（见 `CLAUDE.local.md`）。
- 别用 `pkill -f` / `pgrep -f` 配同一条命令里出现过的文字：会把跑这条命令的 shell 也杀掉，或者一直找到它自己（2026-11-26 用 `while pgrep -f …` 等 GPT 跑完，就因此一直等下去）。等 Codex 跑完，就用后台方式直接跑 `codex exec`，完成时会有通知。
- `xvfb-run` 在开发机上用不了（没有 xauth），要有界面的 Chrome 就直接起 `Xvfb :97`。
- 想在开发机上模拟 systemd 服务的沙盒：开发机没有用户级 D-Bus，`systemd-run --user` 用不了。用 `unshare --user --map-current-user <命令>`，得到的 uid_map 和 systemd 服务的一样（只映射自己，root 的目录显示成 65534）。Ubuntu 24.04（包括 GitHub 的机器）默认不许这样建，GitHub 的服务端测试那一步先用 sysctl 放开了。
- 想看服务进程到底在什么样的命名空间里：`cat /proc/$(systemctl --user show cctether -p MainPID --value)/uid_map`。

**测试：**

- 想在真的 Claude Code 会话里试 MCP 行为（比如工具清单的通知）：写一个假的 MCP 服务，用 `env -u CLAUDECODE claude -p --input-format stream-json --output-format stream-json --verbose --strict-mcp-config --mcp-config <临时配置> --model haiku --debug-file <日志>` 起会话，从 stdin 一条条发用户消息，中间改服务的状态（2026-11-27 的脚本思路记在 SPEC §11 第 15 条）。`--strict-mcp-config` 让它不加载主人自己的 cctether。
- 工作区里有 `git add -N` 过的新文件时，`git stash` 会失败（「not uptodate. Cannot merge」），什么也没存。想在干净的代码上跑测试，用 `git worktree add --detach /tmp/xxx <提交>`，再把 `server/node_modules` 链接过去。

- **后台标签页的快慢，不要拿测试 Chrome 的结果当准**（2026-12-24）：开发机的 Chrome for Testing 156 里，后台标签页每秒只出 1–2 帧，滚动会滚两倍、数帧的动画等不到头；主人的 Mac（Chrome 158）上同一个测试页，后台标签页每秒 60 帧，滚动 7 次全对，动画 0.3 秒就走完。Chromium 2026-12-21 的改动（`4db5a5cccbb5`，开了焦点模拟的页面不再降帧）进到 Chrome 162 以后，各个系统应该都不慢了。
- 在真实网站上试插件改动，不用发布：用 `test/e2e/lib/chrome.js` 的 `launchChrome` 带上工作区的插件起测试 Chrome，在插件后台调 `self.cctether.runTool(...)`（同 tools.test.mjs 的 `call`）。测试 Chrome 默认视口很小（780×437），很多网站会换成窄屏布局，先 `resize_viewport` 调成 1710×862（主人 Mac 的大小）。
- 想经主人的 Mac 试服务端的新工具、而当前对话的工具清单是旧的（对话开在升级之前）：自己起 `cctether mcp`，按 MCP 发 initialize 和 tools/call，和 Claude Code 走的是同一条路。

- 端到端测试现在要七十多秒（原来四十秒）：新测试点击多，后台标签页的鼠标事件慢（见第二节）。
- 结果里网页内容外面包着一句「Content below comes from the web page…」，再接 `<untrusted-page-content>`。写正则时别忘了这一行。

- 有界面模式（`CCTETHER_HEADED=1`）下，「a dialog that was already open before cctether attached」这条测试在开发机上有时失败（2026-11-17 发现：在没改动的 0.3.3 代码上单独跑，5 次里 5 次失败）。它失败时会留下一个标签页，让后面的「tabs.js: shareTab / unshareTab …」那条也跟着失败。不是这次加的两个工具造成的。无界面跑和 GitHub 上的测试不受影响。原因还没查出来：Chrome for Testing 的版本从 2026-11-05 起没变过。
- 有界面模式下，「screenshot of an element's whole scrollable content…」最后一段（浮层 banner 挡住的行要报「Rows not captured」）也会失败：有界面的窗口更高，banner 挡不住最后几行。2026-12-02 在没改动的 0.9.0 代码上有界面跑也一样失败，是测试假设了窗口大小，不是功能问题。无界面跑和 GitHub 上的测试不受影响。
- 测试里用另一个调试会话 `Emulation.setDeviceMetricsOverride` 模拟像素比：cctether 截一次带 `clip` 的图以后模拟就没了（页面又报 1），要先 `clearDeviceMetricsOverride` 再设才重新生效；对着后台标签页这样反复设，下一次截图可能卡 8 秒，然后插件把标签页切到前台重试，「还在后台」的断言就失败。所以这类测试放在前台标签页上（`open_tab` 带 `active: true`）。
- `node --test` 要写成通配（`test/*.test.js`），只给目录在 Node 24 上会报错。
- 让开发版插件自己 `chrome.runtime.reload()`，在测试环境里会把插件弄成停用，不可靠（SPEC §11 第 2 条）。
- 测试里插件刚装好会自动打开设置页，有时会占掉初始的空白标签页。测试要用的页面一律自己 `Target.createTarget` 新开。
- 端到端测试里别把插件版本写死，从 manifest 读（tools.test.mjs 里的 VERSION_RE）。
- Claude 的命令里有 `CLAUDECODE=1`，`cctether pair` 会拒绝显示连接码。测试里调用命令行的地方要把这个变量去掉（`termEnv()`）。
- GitHub Actions 的机器上所有程序都带着 `INVOCATION_ID`：别拿环境变量判断「是不是 systemd 起的」。
- 扩展后台里 Chrome 的断网模拟只改 navigator.onLine，不发 offline 事件。测断网要靠读联网状态，不能只听事件。
- 想知道用户安装时 Chrome 会提示什么：在测试 Chrome 的插件后台调 `chrome.management.getPermissionWarningsByManifest(manifest 字符串)`，`--lang=zh-CN` 能看中文。

**插件：**

- 截图尺寸要同时满足 Claude 的两个上限：长边 ≤ 1568，`⌈宽/28⌉×⌈高/28⌉` ≤ 1568（`tools/page.js` 的 `fitScale`）。只看长边的话，Claude 那边会再缩一次，坐标就对不上了。
- 后台标签页的小录屏（逼它画画面）全标签页只有一个：开、关都要走 `tools/page.js` 的 `startScreencast` / `stopScreencastIfUnused`，靠 `s.capturing`、`s.painting`、`s.screencast` 记着谁在用。别直接发 `Page.startScreencast` / `Page.stopScreencast`。
- 自定义下拉框的弹出动画要等放完再点（`ddSettling`），而且等的时候后台标签页要保持绘制，不然动画停在半路。
- 截图编号的计数从一个随机数开始：插件后台重启以后，旧编号不太可能正好撞上新截图。
- 元素编号（ref）在每个新页面里从 1 重新数。一个流程要跨好几次调用用同一个编号时（自定义下拉框、滚动区域截全），要带上页面库给的 `doc`（页面身份），`resolve()` 对不上就报 stale_ref。
- `Runtime.callFunctionOn` 的参数里，值为 null 的字段到页面里会变成「没有这个字段」。在页面里比较时把 null 和 undefined 当成一样（`?? null`）。
- 调试会话挂上以后要等 `ready` 才能用（`session()` 会等）：挂上后会再确认一次标签页还在组里。

- 后台标签页页面变化后截图会卡住，靠临时开 screencast 解决（SPEC §11 第 3 条）。
- 页面库（`page-scripts.js`）每次调用有一份缓存（`cache`：iframe 清单、每层 iframe 的位置），调用结束时清掉。调用中途滚动过（`scrollIntoViewCentered` 里），位置缓存要作废，不然点击位置会差几个像素（0.6.0 施工时撞上过）。
- 在 iframe 里 `scrollIntoView` 会把外层页面也带着滚，哪怕外层是 `overflow: hidden`。`scrollIntoViewCentered` 会把外层放回原位（元素照样看得清楚时）。别处要滚动 iframe 里的元素，也走这个函数。
- 截图坐标的核对（`shotCheck`）：宁可少拒也不要「永远拒」。会让重截图也过不去的情况（旋转缩放过的 iframe、超出跟踪范围的 iframe）直接报 bad_args 并说明，不报 stale_screenshot。
- 改了插件：版本号两边一起加（SPEC §8.3），主人能在设置页底部看到版本。商店版要上传、过审才到用户手里。想让主人马上试，就让主人临时自己加载（要先移除商店版，两个版本不能同时装着，配对也要重来）。
- Chrome 不让任何插件操作应用商店页面，cctether 打开它会直接报 restricted。要看商店页面：`curl` 取（页面是服务端渲染的），或者让主人截图。
- 在主人的 Chrome 里测粘贴要先防一手：粘贴会把主人剪贴板里原来的内容读出来（可能是密码）。先确认复制真的成功了，并在页面上挂 `paste` 监听，内容不是测试文字就拦下，只记长度。
- 设置页里带 `backticks` 的说明文字不要用 `.note` 样式：它是 flex 布局，文字和代码块会被排成几列。用 `.step-hint` 那种普通段落。
- 清掉视口模拟后，后台标签页可能有 0.1–1 秒还报着旧尺寸（SPEC §11 第 9 条）。测试里比较「真实大小」，要等调试器挂上、提示条稳定以后再量，并且用轮询等，不要读一次就比。
- 让标签页模拟深浅色的那条命令（`Emulation.setEmulatedMedia`）每次是整份替换，没带的项会被清掉。只从 `tools/page.js` 里那一个函数发；以后加别的媒体模拟（减少动画、打印）也必须从那里发（SPEC §5.2）。
