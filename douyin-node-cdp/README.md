# Douyin Node CDP

纯 Node.js（**零第三方依赖**，无需 `npm install`）抖音最高画质 / 原片探测 & 图文原图解析下载工具。  
通过 Chrome DevTools Protocol (CDP) 直接连接浏览器，无需逆向签名算法，支持**复用本机 Chrome 登录态**与**一键独立窗口模式**双模式切换。

## 功能特点

- **零依赖纯 Node.js**：只使用 Node.js 内置模块（`fetch`、`WebSocket`、`http`、`net`），下载即用。
- **最高画质 + 原片探测**：自动选出 `video.bit_rate` 最高档（支持 4K / H.265），并独立探测 `/aweme/v1/play/`（`ratio=default` + `improve_bitrate=1` + `source=PackSourceEnum_PUBLISH`）原片候选。
- **MP4 元数据核验 & 智能推荐**：仅拉取头尾 Range（256 KB，自适应 1 MB）解析 MP4 `moov/tkhd/mdhd/stsd`，核对真实分辨率、编码与估算码率，自动高亮「推荐下载」版本。
- **支持抖音图文 & 批量解析**：自动识别图文作品提取无水印原图与配乐；一次最多粘贴 20 条分享链接队列解析。
- **IDM 级多线程极速下载器**：内置独立多连接 HTTP Range 分片下载引擎（4 / 8 / 16 线程并发、动态分片队列、分片级自动重试、直接按偏移写入 `.part` 无需合并临时文件、实时速度/进度/ETA 显示、下载完一键在 Finder / 资源管理器定位文件），既可对解析结果一键极速下载，也可单独粘贴任意直链 URL 使用。
- **双浏览器模式**：
  1. **复用日常 Chrome（零重登）**：兼容经典 `--remote-debugging-port` 与 Chrome 144+ `chrome://inspect/#remote-debugging`（`DevToolsActivePort`），覆盖 macOS / Windows / Linux 主流 Chromium 浏览器。
  2. **独立窗口兜底模式**：不想折腾系统权限或调试端口时，页面点一下「启动独立窗口模式」即可由工具自动拉起独立 Chrome（登录状态持久化保存在 `.chrome-profile/`）。

## 环境依赖

- **Node.js 22.0.0+**（必须，依赖内置全局 `WebSocket` 与 `fetch`）
- **Google Chrome / Microsoft Edge / Brave / Chromium**（任一即可；若安装在非默认路径，可通过环境变量 `CHROME_PATH` 指定）

## 快速开始

```sh
git clone https://github.com/ghmurin/tools.git
cd tools/douyin-node-cdp
node server.mjs
```

- **macOS**：可直接双击 `启动.command`
- **Windows**：可直接双击 `启动.bat`

服务默认监听 `http://127.0.0.1:8765`（若端口被占用会自动顺延到 `8766`…）。

### 浏览器连接方式（二选一）

#### 方式 A：复用正在使用的 Chrome（无需重新登录）
1. **Chrome 144+（推荐，不用重启浏览器）**：  
   在当前 Chrome 地址栏打开 `chrome://inspect/#remote-debugging`，勾选开启远程调试。  
   - **macOS 注意**：如果通过终端启动遇到 `EPERM` 权限报错，说明 macOS 拦截了终端读取 `~/Library/Application Support/Google/Chrome/DevToolsActivePort`。可以在 **系统设置 → 隐私与安全性 → 完整磁盘访问权限 / 访问其他 App 数据** 里允许终端，或者直接把 `ws://127.0.0.1:9222/devtools/browser/...` 粘贴到网页右上角输入框。
2. **命令行启动（任意版本）**：  
   先退出浏览器，再带 `--remote-debugging-port=9222` 启动。

#### 方式 B：一键独立窗口模式（最省心）
无需配置任何调试端口或 macOS 系统权限，打开网页后直接点右上角 **「启动独立窗口模式」**，在弹出的窗口里登录一次抖音即可（登录态自动保存在本地 `.chrome-profile/`）。

### 遇到抖音滑块验证怎么办？
勾选页面上的 **「前台打开标签页（遇到滑块验证时勾选）」**，重新点解析后在弹出的标签页里手动完成验证即可。

## 运行测试

```sh
node --test
```

## 免责声明

本项目仅供个人学习、技术研究以及备份自有或已获授权的媒体内容使用。请严格遵守相关法律法规与平台服务协议，尊重原创作者版权，切勿用于任何商业侵权或非法用途。

## License

[MIT](./LICENSE)
