# Tools

个人实用小工具集合，按子目录独立维护。

## 工具列表

| 工具 | 说明 | 目录 |
| :--- | :--- | :--- |
| **Beam** | Apple Liquid Glass 风格局域网传输助手（手机 ↔ 电脑互传文字、原图、大文件，支持一键打包为 macOS 图标应用） | [`beam/`](./beam) |
| **Douyin Node CDP** | 纯 Node.js（零依赖）抖音最高画质 / 原片探测 & 图文原图解析下载器，复用本机 Chrome 登录态，内置 8 线程 IDM 分片加速引擎 | [`douyin-node-cdp/`](./douyin-node-cdp) |

## 使用方式

进入对应工具子目录查看各自的 `README.md`，例如：

```bash
cd beam
npm install
npm start
# 或打包为 macOS 桌面图标（关闭网页自动释放进程）：
npm run install:mac
```
