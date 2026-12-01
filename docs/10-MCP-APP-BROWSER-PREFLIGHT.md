# MCP Apps 原生浏览器准入预检

这是开发预检，不是 MCP Apps 已支持交互的证明。桌面仍只提供静态预览，不宣告交互扩展，不修改主 WebView 的 CSP、Tauri IPC 或权限。

## 复现

已构建前端 `dist`、安装对应平台的 Tauri 系统依赖和 Python 3 后运行：

```sh
cargo run --locked --manifest-path src-tauri/Cargo.toml --example mcp_app_browser_preflight
```

Linux 无显示环境使用 `xvfb-run -a dbus-run-session --` 包住该命令。GitHub Actions 的 `MCP App Browser Preflight` 工作流独立执行三个原生 WebView，不用 Playwright 的浏览器替代。

另加 `-- --network-admission` 执行 WebRTC 准入复现。该探针仅向本机非回环网卡上的随机端口发送测试数据，不使用公网 STUN。TCP／UDP 监听器分别先验证能收到真实流量；观测到 WebRTC UDP 时返回 `2` 并在 CI 摘要记录为拒绝准入，不与普通浏览器固定夹具通过混淆。

Windows 另加 `-- --appcontainer-admission` 检查操作系统进程边界。夹具为每次运行创建临时 AppContainer，不授予任何能力，不增加回环例外或修改防火墙；只向临时可执行文件授予所需的读取与执行访问。经匿名管道传递合成输入，使用 Job Object 管理整个进程树。先用非隔离对照验证 IPv4 回环、IPv4 非回环和 IPv6 回环的 TCP／UDP 监听可达，再分别观察 AppContainer 进程和其派生子进程。

`-- --appcontainer-browser` 用匿名管道传入本机合成端点，在两套独立临时配置中执行相同的 WebView2 HTML。非隔离与隔离两组的监听器同时持有不同端口，对照组的延迟报文不会被计入隔离组。观察器分别报告 IPv4 回环、IPv4 非回环和 IPv6 回环的 TCP／UDP 送达数，并识别 STUN Binding Request；对照须实际向指定端点送达 TCP 和 STUN。隔离组必须完成页面加载和脚本执行，所有监听端点都不得收到流量，无法分类的 UDP 同样判为失败。父进程在 WebView 存活时核查 WebView2 枚举出的进程归属及令牌，不只依赖页面报告。

Windows 的 `-- --lpac-browser` 另外验证 Less Privileged AppContainer（LPAC）。创建子进程时退出 `ALL APPLICATION PACKAGES` 的继承权限，并检查启动进程及 WebView2 枚举的所有进程确实使用 LPAC、零能力令牌且留在同一个 Job Object；不为共享运行时添加宽泛 ACL，也不修改防火墙。不能启动浏览器与阻止网络是不同结果，两者都会单独记录。

`-- --lpac-fixed-runtime <解压后的微软 Fixed Version 目录>` 使用同一份官方运行时的临时副本做非隔离与 LPAC 对照。授权只限当次夹具目录中的运行时文件，不改动系统安装、用户配置或防火墙。CI 固定下载校验值并验证 Microsoft Authenticode 签名，不安装或重新分发运行时。

`-- --lpac-com-browser` 和 `-- --lpac-com-fixed-runtime <目录>` 在相同两类运行时上单独测试名为 `lpacCom` 的系统能力。父进程核验浏览器枚举的全部进程仍在同一 Job Object、使用 LPAC，且令牌没有 `lpacCom` 之外的能力；启动进程必须恰有这一项。未授予网络能力，也不更改 COM 服务、注册表或防火墙配置。这是用于区分 COM 初始化与 WebView2 启动的合成对照，不是批准产品扩大权限。

`-- --lpac-com-composition-fixed-runtime <目录>` 使用同一份签名运行时、相同权限和探针，把两组都切换到 WebView2 的合成控制器 API。只验证合成控制器是否启动、页面脚本是否运行及流量是否送达，不创建宿主可见的合成画面，也不把回调成功当作断网证明。

Linux／macOS 的 `-- --unix-browser-isolation` 是独立的网络实证：Linux 通过 Bubblewrap 新建网络命名空间；macOS 用 `sandbox-exec` 检测系统拒绝网络策略能否覆盖 WKWebView 委派的请求。对照必须完成原生 TCP／UDP 和浏览器 HTTP，隔离组必须仍能执行脚本且外部观察器无流量。WebRTC 会尝试发送，但若对照未观察到 WebRTC UDP，就不能把零计数当作该路径已覆盖。这两种夹具都不用于加载第三方内容或证明文件系统隔离；`sandbox-exec` 仅用于实验，不是发布方案。CI 单独报告此实验，不能把普通预检成功解释为准入成功。

Linux 的 `-- --linux-dedicated-browser` 进一步启动沙箱内的 Xvfb 和 D-Bus 会话，不挂载宿主的显示或总线套接字、`HOME`、工作区和临时目录。只读挂载运行时及夹具可执行文件，清空继承环境，检查网络／挂载／PID 命名空间，以及宿主合成文件的读写和环境变量。非隔离对照必须成功读写同类合成文件；隔离组仍需执行浏览器脚本。该夹具不使用真实用户数据，也不把独立 Xvfb 当作已交付的桌面显示方案。

同一夹具验证隔离侧能够画出页面，并经标准输出返回固定 `160×120` 的 RGB 帧。隔离进程在私有 Xvfb 内用 XTEST 点击合成页面的按钮，要求浏览器报告受信任事件并重绘，再读取第二帧；非隔离对照只截图，不发送输入。隔离组把报告和像素暂存在私有 `/run`，诊断单独写入 stderr，父进程不接入沙箱的显示或 D-Bus 套接字。父进程限制 JSON 报告和像素长度，校验点击前后四个象限；截断、超限、颜色不匹配和附加数据均拒绝。这里还没有宿主输入转发、持续帧或生产界面。

在 Linux 可追加 `--require-webrtc`：仅在这个合成夹具中对两组 WebView 请求开启 WebRTC，两组都必须创建 offer，且非隔离端点必须实际收到浏览器 UDP，缺任一条件即拒绝。普通探针保留引擎默认值，CI 分开报告两种结果。Debian 13 的 WebKitGTK 2.54.3 实测未提供 `RTCPeerConnection`，即使在专用 VM 安装 `gstreamer1.0-nice` 并临时请求开启 WebRTC 也未能建立正对照。上游 [2.54.3 GTK 构建配置](https://github.com/WebKit/WebKit/blob/webkitgtk-2.54.3/Source/cmake/OptionsGTK.cmake) 默认不编译 WebRTC；运行时设置不能补回编译时关闭的功能，因此严格验收需要明确编译了 WebRTC 的构建。

手动工作流 `MCP App WebKitGTK WebRTC Preflight` 在一次性 Ubuntu runner 内校验上游源码归档哈希，编译 WebRTC、GStreamer WebRTC 和 WebKit 内层 Bubblewrap，安装到独立的 `/opt/pragent-webrtc-webkit`，不替换系统包。`--linux-custom-webrtc` 仅向隔离进程只读挂载这个引擎目录，并核验对照和隔离两组确实加载该目录下的 WebKitGTK。两组必须运行页面并创建 offer，对照端点必须收到 UDP，隔离端点必须保持为零；任一失败都会使专用工作流失败。此构建只供合成夹具，不进入安装包，也不代替 Linux 产品端验收。

`--linux-dedicated-app` 在宿主通过真实 `McpManager` 的页面绑定接口从合成 stdio 服务读取 `ui://` 资源，经限长的匿名管道传入同一独立进程，不挂载资源文件或创建可访问的宿主 HTTP 服务。隔离 WebView 本地协议只接受精确的两个 GET 路径，以响应头 CSP 和不透明子框架加载页面；检查父文档、存储、文件、HTTP、弹窗和 Tauri 桥接，并独立统计监听器和校验命名空间。沙箱内更换子框架后必须重新握手，拒绝错误服务器、错误工具和逻辑关闭后仍在队列中的消息；收到探针后物理移除子框架。宿主单独验证真实页面绑定关闭和重建后旧 ID 无效。这里未建立 App 工具侧通道，也不代表生产会话或工具审批已接入。

macOS CI 另用 `codesign` 给两个独立的夹具 `.app` 签名：隔离组只授予 `com.apple.security.app-sandbox`，签名联网对照额外授予 `com.apple.security.network.client`。由未沙箱化的父进程通过 `--macos-app-sandbox <隔离可执行文件> <联网对照可执行文件>` 和匿名管道启动，签名夹具不继承宿主环境。非隔离组与签名联网组须实际送达浏览器 HTTP 和 WebRTC UDP，隔离组须完成脚本并阻止全部观测流量；两个签名组都不能读取宿主合成文件。联网签名仅用于合成对照，不加载第三方内容，也不是产品的签名、安装或启动方案。

`macos-local-render.sh` 在同样的两类沙箱和无沙箱对照中运行直接调用 WKWebView 的 Swift 夹具，比较内联 HTML、签名 bundle 内单文件和只返回固定页面的内存协议。页面不发外部请求；夹具按模式记录导航开始、提交、完成、脚本标记，以及 WebContent 进程退出或导航错误域／错误码。额外通过 LaunchServices 打开同一签名 bundle，与直接执行对照，以区分启动上下文与 sandbox entitlement。各启动方式下同种来源的两类正对照都成功才采信离线渲染；即便离线组能渲染，也必须另过网络探针才能准入。

内联 HTML 额外比较 `.nonPersistent()` 与新随机 UUID 的 `WKWebsiteDataStore(forIdentifier:)`，两种启动方式均有匹配的正对照。独立持久存储只在一次性 macOS runner 上创建；不用默认或产品数据存储，不扩大网络权限，只验证存储模式是否影响进程启动。

[上游 WebKit 的 XPC 启动检查](https://github.com/WebKit/WebKit/blob/124237ddf5ad7c9fa8be44ec7a55877ccc94f915/Source/WebKit/Shared/EntryPointUtilities/Cocoa/XPCService/XPCServiceEntryPoint.mm#L54) 显示，沙箱客户端必须具有 `network.client` 或通过对系统网络服务的权限检查，否则会记录启动拒绝。不是对当前 macOS 二进制的直接证明。失败时夹具仅从该次实验时间窗统计这条固定日志，不输出系统日志原文、不开通服务权限；零条或日志不可用都不推翻已观察到的渲染失败。

夹具只使用编译时内置的合成 HTML、临时配置和本机随机回环端口。App HTML 经本地模拟 stdio MCP 服务器和真实 `McpManager` 的静态预览路由读取；错误服务器或工具不能读取资源。父页面种入假数据，子页面使用无同源权限的 `sandbox` 和拒绝网络的 CSP。预检读取浏览器报告，同时独立统计回环请求、子框架导航和 Windows 原生消息。未得结果、字段缺失、检查失败或计数非零均返回非零。它不读取用户配置、真实凭据或模型会话，也不会安装第三方 MCP。

双窗口夹具先启动使用仓库 Tauri 配置与 `main` 能力表的宿主进程。宿主页在隔离配置中写入 Cookie 和 `localStorage`，并成功调用窗口插件与夹具确认命令后，才加载同源的独立 Wry App 窗口。App 包装页与子页面分别检查宿主标记、WebView 桥接和存储隔离；宿主仍用合成页面，不加载生产入口或用户配置。

App 子文档通过独立 HTTP 响应加载，沙箱和拒绝网络的 CSP 由响应头强制执行，不依赖 App 自带的 `<meta>`。夹具覆盖 `fetch`、图片、WebSocket、文件 URL、弹窗和框架导航；回环服务独立检查测试请求是否真的抵达，不只相信脚本报告。

消息夹具按 `2026-01-26` 版本演练 `ui/initialize` 和 `ui/notifications/initialized`，用另一张同样为不透明源的页面尝试抢占初始化。错误版本、重复初始化、错误服务器或工具的夹具报告以及移除后的排队消息均不生效。Host 不宣告工具能力，握手前后都拒绝 `tools/call`；这不证明真实工具调用已接入现有审批。

## 结果与缺口

- **WebView2 158.0.4370.45（Windows）**：仅依赖 Wry 普通导航与弹窗钩子时，固定子框架导航实际抵达回环服务。禁用原生宿主对象和消息、并配置子框架与全部请求来源的原生拦截后，夹具检查通过，三个计数均为零。不能用普通顶层钩子替代。
- **WebKitGTK 2.54.3（Debian 13）**：保留 Bubblewrap 默认隔离，在 Xvfb 与独立 D-Bus 会话下，夹具检查通过，回环请求与子框架导航均未抵达。
- **WKWebView 21624.5.1.11.3（macOS 26 arm64）**：原生夹具检查通过，计数均为零。三平台 GitHub Actions 结果见[预检运行](https://github.com/ashu1800/PRAgent/actions/runs/46485587380)。
- **独立响应头与双窗口**：[后续三平台运行](https://github.com/ashu1800/PRAgent/actions/runs/46501654133)确认独立 App 响应、模拟宿主 Wry IPC、隔离存储和新增回环探针全部通过；此运行早于协议握手与 MCP 传输接入。
- **协议与真实 MCP 资源路由**：[三平台握手运行](https://github.com/ashu1800/PRAgent/actions/runs/46502613800)和[真实 stdio 路由运行](https://github.com/ashu1800/PRAgent/actions/runs/46503652912)均通过；这两次运行的宿主仍是 Wry IPC。
- **WebRTC 网络准入失败（Windows 本机与 CI）**：本机 WebView2 158.0.4370.45 已配置 CSP、原生 HTTP 拦截和权限拒绝，HTTP 探针未抵达，但独立观察器收到了 3 个 WebRTC UDP 数据包。[Windows CI](https://github.com/ashu1800/PRAgent/actions/runs/46506111637/job/142156671564) 复现同样结果；[Linux CI](https://github.com/ashu1800/PRAgent/actions/runs/46506111637/job/142156670799) 在同一观察窗内未记录 UDP，不等于证明其余网络路径已隔离。CSP 及 HTTP 请求钩子不能作为完整断网边界。
- **Windows AppContainer 进程预检**：本机验证父进程和直接派生子进程均为零能力 AppContainer，不能读取宿主测试文件，也未继承标记环境变量。三组 TCP 连接未建立，UDP 发送接口返回成功但独立观察器未收到数据报；以实际送达而非接口返回值作为 UDP 依据。这只验证原生探测进程和普通子进程，不代表 WebView2 渲染器或其浏览器子进程已经在该边界内。
- **Windows 零能力 WebView2 预检**：本机 WebView2 158.0.4370.45 非隔离组送达 1 个 TCP 连接和 3 个 UDP 数据包；隔离组同样完成页面和脚本执行，TCP、UDP 均未送达。隔离组报告的浏览器、渲染器、GPU 和两个实用进程均处于同一 Job Object，令牌都是零能力 AppContainer。该对照未接入产品、不替代其他平台或产品端到端验收。
- **Windows 隔离反证（CI）**：[WebView2 157.0.4341.60](https://github.com/ashu1800/PRAgent/actions/runs/46511767664/job/142176692011) 使用同时绑定的独立对照／隔离端口，仍收到 1 个发往隔离组端点的 UDP 数据包（TCP 为 0）；非隔离组收到 TCP 1、UDP 3。不能用本机的零计数或进程令牌证明 WebView2 断网。
- **Windows 子框架导航反证（CI）**：[另一轮 WebView2 157.0.4341.60](https://github.com/ashu1800/PRAgent/actions/runs/46514784265/job/142187332152) 在脚本自检均通过时，独立观察器仍收到了 1 个子框架导航请求。原生浏览器、系统隔离和协议的结论应分开判定；CI 在构建成功时继续运行独立探针，但不会忽略原生夹具失败。
- **Windows STUN 归因（CI）**：[逐端点报告](https://github.com/ashu1800/PRAgent/actions/runs/46516332083/job/142192821612) 确认隔离组的 IPv4 非回环观察器收到 1 个 STUN Binding Request，对照组收到 3 个。[最新复测](https://github.com/ashu1800/PRAgent/actions/runs/46532256310/job/142248960518) 在隔离组和对照组各收到 2 个。回环均为零；零能力令牌和 Job Object 检查通过也不改变拒绝结论。
- **Windows LPAC（本机与 CI）**：最初的测试未收到有效报告，[Windows CI](https://github.com/ashu1800/PRAgent/actions/runs/46518701624/job/142201251142) 复现；分开读取标准输出与诊断后，本机定位到 LPAC 不能注册窗口拖放。关闭夹具拖放后，LPAC 令牌验真且窗口创建成功，但 WebView2 控制器创建返回 `0x80070002`。非隔离组送达 TCP 1、STUN 3，LPAC 组虽然未观测到流量，浏览器没有运行，不能算准入。
- **Windows 私有运行时复制试验（本机）**：没有改动系统 ACL。把系统 Evergreen 158.0.4370.45 复制到临时目录并指定该副本后，非隔离对照的控制器可创建，但页面加载失败、没有渲染进程（`web_error_status: 9`、`process_failed: 0`）。这不是微软的 Fixed Version 分发包，试验无法判断 LPAC，不纳入 CI 门禁。
- **Windows 官方 Fixed Version 验证（本机）**：同版本的微软签名包在非隔离组正常执行脚本并送达 TCP 1、STUN 3；LPAC 组已通过令牌检查并创建窗口，但 WebView2 启动返回 `0x800401F0`，没有完成渲染。单独检查初始化后，确认 LPAC 组在调用 WebView2 之前，`CoInitializeEx(COINIT_APARTMENTTHREADED)` 就返回 `0x80070005`；普通组和零能力 AppContainer 组的相同初始化成功。没有观测到流量不等同于准入，不为让夹具启动而放宽系统权限。
- **Windows 单独授予 `lpacCom`（本机与 CI）**：本机 Evergreen 与官方签名 Fixed Version 158.0.4370.45 的非隔离组各收到 TCP 1、STUN 3。隔离组均通过 LPAC 令牌检查、初始化 COM STA 并创建窗口，但 WebView2 启动分别返回 `0x80070002` 和 `0x80070005`，没有执行页面；两组隔离观察端点均为零。[Windows CI 两组对照](https://github.com/ashu1800/PRAgent/actions/runs/46537621639/job/142267642917) 复现了相同错误码，零能力 AppContainer 在同轮另有 1 个 STUN 请求送达非回环端点。结果只验证 `lpacCom` 足以通过 COM 初始化，不说明能够断网渲染。
- **Windows 按 WebView2 原生阶段复测（本机）**：拆开环境请求、异步完成和 Wry 视图构建。Evergreen 在 `CreateCoreWebView2EnvironmentWithOptions` 同步返回 `0x80070002`；同版本微软签名 Fixed Version 的环境异步完成成功，但随后 Wry 视图构建返回 `0x80070005`。未把后者进一步归因于控制器、浏览器子进程或特定权限。两类非隔离对照均正常加载并各送达 TCP 1、STUN 3；隔离组没有执行页面，仍不准入。
- **Windows 原生控制器对照（本机与 CI）**：在 `lpacCom` 对照和其非隔离对照中均移除 Wry 视图构建，直接使用 `CreateCoreWebView2ControllerWithOptions` 和同一份合成页面。Evergreen 仍在环境请求同步失败（`0x80070002`）；官方 Fixed Version 的环境和控制器请求都成功发起，但控制器完成回调返回 `0x80070005`。两类非隔离正对照都正常渲染并各送达 TCP 1、STUN 3。[Windows CI](https://github.com/ashu1800/PRAgent/actions/runs/46541820714/job/142282179753) 复现两种失败，同轮零能力 AppContainer 另送达 2 个 STUN 请求。此对照排除了 Wry 视图初始化是 LPAC 启动失败的必要条件，未确定具体被拒访问的资源，也未改变能力或准入结论。
- **Windows 合成控制器对照（本机与 CI）**：同一签名 Fixed Version 158.0.4370.45 下，非隔离组完成页面导航、运行脚本并送达 TCP 1、STUN 3；LPAC 组创建环境成功，但 `CreateCoreWebView2CompositionControllerWithOptions` 的完成回调返回 `0x8000FFFF`，没有执行页面。[Windows CI](https://github.com/ashu1800/PRAgent/actions/runs/46554198338/job/142324995776) 复现该错误，同轮零能力 AppContainer 另送达 1 个 STUN 请求。隔离端点零流量不算准入，切换公开控制器 API 没有解决离线启动。
- **Linux Bubblewrap 网络预检**：[Ubuntu CI](https://github.com/ashu1800/PRAgent/actions/runs/46511244503/job/142174820551) 的 WebKitGTK 2.52.6 两组都执行了脚本。对照组原生 TCP／UDP 和浏览器 HTTP 各送达一次，隔离组进入另一个网络命名空间且三个端点都未送达。对照组未发出 WebRTC UDP，本结果不声称覆盖该路径。
- **Linux 独立显示夹具初测**：[Ubuntu CI](https://github.com/ashu1800/PRAgent/actions/runs/46519691102/job/142204766978) 的非隔离组正常运行，但独立显示组启动时找不到通过 `/etc/alternatives` 指向的 `awk`，未产生浏览器报告。夹具只补目标可执行文件，不挂载整个宿主 `/etc`。
- **Linux 独立显示夹具复测**：[补齐 `awk` 后的 CI](https://github.com/ashu1800/PRAgent/actions/runs/46520705578/job/142208375270) 已启动 Xvfb，但 D-Bus 无法解析当前 UID，仍未运行 WebKitGTK。夹具为此生成最小的 `passwd`、`group` 与 `nsswitch.conf`，不读取宿主账户数据库，并在私有 `/tmp` 中建好 X11 套接字目录。
- **Linux 独立显示夹具通过（CI）**：[Ubuntu WebKitGTK 2.52.6](https://github.com/ashu1800/PRAgent/actions/runs/46522925011/job/142216227357) 在独立网络、挂载及 PID 命名空间中完成页面加载和脚本，无法读取或以写权限打开宿主合成文件，标记环境变量不可见，观察器计数为 `[0, 0, 0, 0]`。非隔离组仍没有送出 WebRTC UDP；该结果未覆盖此路径，也未把 Xvfb 画面接入桌面。
- **Linux 私有像素通道通过（Debian 13 VM）**：WebKitGTK 2.54.3 的两组均完成页面加载、执行脚本，并通过 RGB 帧的四象限验收。未隔离组计数为 `[1, 1, 1, 0]`，隔离组为 `[0, 0, 0, 0]`；宿主合成标记仍全部不可访问。浏览器 WebRTC UDP 的正对照仍未观察到。
- **Linux 严格 WebRTC 对照未覆盖（CI）**：[Ubuntu 运行](https://github.com/ashu1800/PRAgent/actions/runs/46538468193/job/142270598592) 的 WebKitGTK 2.52.6 能在两组执行夹具，但在专门请求启用 WebRTC 后仍报告 `unavailable`，严格步骤因此拒绝，普通隔离夹具和真实 MCP 资源夹具继续通过。恢复这项验证需要在 WebRTC 编译开启的 WebKitGTK 上实际取得正对照，不以工作流总体结果替代。
- **Linux 固定 WebRTC 引擎严格对照通过（CI）**：[WebKitGTK 2.54.3 源码构建](https://github.com/ashu1800/PRAgent/actions/runs/46540947178/job/142279145455) 确认两组实际加载同一固定引擎、均执行页面并创建 WebRTC offer。观察器记录对照组原生 TCP／UDP 和浏览器 HTTP／UDP 为 `[1, 1, 1, 2]`，私有命名空间组为 `[0, 0, 0, 0]`；隔离组不能读写宿主合成文件、未继承标记环境变量，像素和原生点击检查通过。只覆盖夹具中的网络路径，不等于 Linux 产品端或三平台准入通过。
- **macOS 隔离反证（CI）**：[WKWebView 21624.5.1.11.3](https://github.com/ashu1800/PRAgent/actions/runs/46511767664/job/142176692319) 的 `sandbox-exec` 对照中，未隔离时原生 TCP／UDP、浏览器 HTTP／UDP 的送达数为 `[1, 1, 1, 3]`，隔离后为 `[0, 0, 1, 3]`。启动进程无法建立网络连接，但 WebKit 委派的请求仍送达；实验步骤允许失败，绿色的任务结论不代表通过准入。
- **macOS 正式 App Sandbox 夹具（CI）**：[分开记录脚本启动与网络完成的复测](https://github.com/ashu1800/PRAgent/actions/runs/46517292808/job/142196243472) 中，隔离组两者都没有发生。[增加签名联网对照后](https://github.com/ashu1800/PRAgent/actions/runs/46526793077/job/142229843372)，普通组送达 `[1, 1, 1, 3]`；额外授予 `network.client` 的签名对照能执行 WKWebView 页面、发送 HTTP 和 WebRTC UDP，计数为 `[1, 0, 1, 3]`，但原生 UDP 未送达；无网络 entitlement 的组未启动页面或脚本，计数为 `[0, 0, 0, 0]`。该实验没有证明可用的断网渲染，不能准入。
- **macOS 独立存储对照（CI）**：[同一轮 WKWebView 预检](https://github.com/ashu1800/PRAgent/actions/runs/46542394791/job/142284191616) 在直接启动和 LaunchServices 中，两种存储模式的普通组与签名联网组均能执行内联页面；无网络签名组均在导航前报告 `content-process-terminated`。临时存储的单文件与内存协议也有完整正对照，但离线组同样失败。签名联网组在独立流量夹具中仍送达浏览器 HTTP 1、WebRTC UDP 3，离线组没有运行脚本。工作流保留了诊断步骤的独立结果；macOS job 绿色不代表准入通过。
- **macOS XPC 日志对照（CI）**：[定向日志复测](https://github.com/ashu1800/PRAgent/actions/runs/46546056264/job/142296956390) 再次确认无网络组未渲染；在测试时间窗内未匹配到上游 XPC 网络权限检查的固定日志。具体退出原因未证实。
- **macOS 直接调用 WKWebView（CI）**：[原生 Swift 对照](https://github.com/ashu1800/PRAgent/actions/runs/46531279642/job/142245537952) 不使用 Wry，也不加载需要联网的页面。无沙箱和签名联网正对照的三种本地来源均成功提交导航并执行脚本；无网络签名组的三种来源均在开始导航前触发 `webViewWebContentProcessDidTerminate`，自定义协议处理器也未被调用。证据将问题缩小到 WebContent 启动或早期退出，不能据此判断具体系统权限；失败时仅从该合成 CI 作业提取有界的相关系统日志，不改 entitlement 或系统策略。
- **macOS 离线进程诊断（CI）**：[系统日志复测](https://github.com/ashu1800/PRAgent/actions/runs/46532256310/job/142248960132) 再次确认无网络签名组三种来源均未开始导航。文件和内存协议模式的日志记录 `NetworkProcessProxy::didFinishLaunching`，紧接着 `WebProcessProxy::processDidTerminateOrFailedToLaunch` 报告 `PID=0`、`reason=Crash`；日志没有给出具体被拒权限。它既不证明网络进程有外部访问能力，也不证明 WebContent 已可用或完成网络隔离。
- **macOS LaunchServices（CI）**：[同签名包启动对照](https://github.com/ashu1800/PRAgent/actions/runs/46534288269/job/142256007969) 中，LaunchServices 启动的两组正对照均完成三种本地来源，离线签名组仍全部在导航前报告 WebContent 退出；两种失败模式的日志这次有非零 PID。直接启动的联网签名文件对照超时，其余两种正对照成功，离线签名组三种均失败。启动方式改变了可观察细节，但未解决离线渲染，也没有确定退出原因。
- **同轮跨平台复测**：[Ubuntu](https://github.com/ashu1800/PRAgent/actions/runs/46534288269/job/142256007667) 再次通过私有显示、真实 MCP 资源及独立监听器检查，仍没有 WebRTC 正对照。[Windows](https://github.com/ashu1800/PRAgent/actions/runs/46534288269/job/142256008179) 的普通夹具在宿主自检超时，独立 WebRTC 探针观测到 2 个非回环 UDP 数据包；零能力 AppContainer 的当次隔离组未收到数据，但不能抵消此前的直接反证，LPAC 在共享运行时和官方 Fixed Version 两组仍在 COM 初始化失败。
- **已有工具结果边界**：已声明 App 的工具只把受支持的公开 `content` 部件转换为普通工具结果，不回退到 `structuredContent`、`_meta` 或原始资源对象。完整运行回归同时检查下游模型请求和落盘 JSONL：保留公开文本，排除 App 私有字段、资源和 MIME 标记；未启用 App 侧通道。
- **已有页面路由边界**：后端资源读取可签发仅存在于内存的页面绑定，固定页面 ID、原始服务器连接、工具名和资源 URI。关闭、连接替换、App 权限关闭或工具广告失效时拒绝绑定。通过后端保存设置撤销权限时会取消旧绑定及正在准备的页面，即使立刻重新授权也不会复活；直接编辑配置文件仍在校验时读取。静态预览仍只返回 HTML 文本，不对前端暴露此接口，也不允许执行 App 发起的工具调用。真实 stdio 回归检查连接发送的 `initialize`，即使开启静态预览也不宣告互动扩展。
- **后端握手边界**：每个页面绑定拥有独立的 `2026-01-26` 握手状态。入口按来源页面 ID 校验当前连接及工具，拒绝无效或超限 JSON-RPC、重复握手及已失效页面；只在初始化通知后接受 `ping`。返回的宿主能力和上下文为空，不保留 App 声明，不转发 `tools/call`。真实 stdio 回归覆盖这些条件；当前没有桌面消息传输，来源 ID 仍需未来的可信渲染端独立提供，不能取自页面消息正文。
- **未覆盖的产品验收**：真实 MCP Apps 的沙箱响应头及完整请求面（含非回环和浏览器特有请求类型）；主窗口、凭据与宿主存储隔离在应用拓扑中的验证；跨服务器／工具的消息绑定、重新加载失效、审批与协议握手，以及未来 App 侧通道的数据隔离。固定夹具不启用产品路径，不代替这些测试。

恢复准入的前提是找到可随产品分发的系统隔离方案：Windows 和 macOS 都须先稳定完成本地渲染，且独立观察器确认浏览器及其子进程不能送出 TCP／UDP；Linux 须补齐未覆盖的请求路径和产品端验收。渲染端不共享用户数据目录，以限长匿名管道传递 HTML 与消息，不依赖修改主窗口 CSP、全局防火墙或浏览器实验开关。通过系统隔离预检后，再接入产品页面生命周期、既有审批和私有数据边界复测。准入条件未满足时保持静态预览，不降级为无隔离渲染。

[Windows Sandbox](https://learn.microsoft.com/windows/security/application-security/application-isolation/windows-sandbox/) 可[显式关闭网络](https://learn.microsoft.com/windows/security/application-security/application-isolation/windows-sandbox/windows-sandbox-configure-using-wsb-file)，但不支持 Windows Home，另需系统虚拟化功能，不能作为现有安装包的通用方案。[macOS Network Extension 的内容过滤器](https://developer.apple.com/documentation/technotes/tn3134-network-extension-provider-deployment#Deploying-a-content-filter-provider) 需要分发和激活带相应 entitlement 的系统扩展；现有发布没有配置这种组件，也没有证据表明它能只归因并阻止目标 WKWebView 委派的所有流量。两条路径均未纳入已交付方案；如果另行评估，先确定支持范围、签名分发与用户授权，再验证实际流量。
