# hongguo-web

基于 [openhongguo](https://github.com/beilunyang/openhongguo)（红果短剧匿名 SDK）的自部署在线短剧服务：

- 网页端在线观看（电脑 / 手机自适应），支持搜索、推荐、热门、上新、排行榜
- 账号系统：注册 / 登录，每人独立的**观看历史、续播进度、收藏**
- OPDS 目录协议：Infuse 等支持 OPDS 的播放器 App 可订阅、搜索、直接播放
- 加密剧集通过 ffmpeg 在线解密（透明播放），非加密剧集走 HLS 代理
- 一条命令 Docker 部署

> 免责声明：本项目仅供学习与个人研究，禁止用于商业用途。数据来自红果短剧官方接口，请尊重内容版权。

## 快速开始（Docker）

```sh
docker compose up -d --build
```

打开 `http://<主机IP>:3000`，注册一个账号即可使用。

非 compose 方式：

```sh
docker build -t hongguo-web .
docker run -d --name hongguo-web -p 3000:3000 -v $(pwd)/data:/data hongguo-web
```

## 配置（环境变量）

| 变量 | 默认 | 说明 |
|---|---|---|
| `PORT` | `3000` | 监听端口 |
| `DATA_DIR` | `/data` | 数据目录（设备档案、账号、历史，挂卷持久化） |
| `ALLOW_REGISTER` | `true` | 是否允许自注册，`false` 关闭注册入口 |
| `OPDS_TOKEN` | 空 | OPDS 全局访问令牌；设置后可在 OPDS URL 后加 `?token=xxx` 免账号访问 |
| `DEBUG` | 空 | 设为 `1` 输出 SDK 诊断日志 |

## OPDS（手机 / 电视播放器接入）

1. 网页端注册账号
2. 在 Infuse 等支持 OPDS 的播放器中添加目录：
   - 地址：`http://<主机IP>:3000/opds`
   - 认证：网页端注册的**账号密码**（HTTP Basic）
   - 或（设置了 `OPDS_TOKEN` 时）直接用 `http://<主机IP>:3000/opds?token=你的TOKEN`
3. 目录内可浏览：推荐 / 热门 / 上新 / 排行榜 / 继续观看（该账号的历史），支持 OPDS 搜索，剧集列表内点击即播放

## 加密剧集说明

红果部分剧集为 CENC（cenc-aes-ctr）加密。Docker 镜像内置 ffmpeg，加密剧集会自动在线解密为 MP4 流播放；若自行部署时服务器没有 ffmpeg，加密剧集会提示并显示解密密钥（可用 `ffmpeg -decryption_key <key> -i <url> -c copy out.mp4` 手动处理）。

## 本地开发

```sh
npm install
npm start          # http://localhost:3000，数据存 ./data
```

## 目录结构

```
server.js            入口
src/store.js         JSON 数据存储（账号/会话/历史/收藏）
src/auth.js          scrypt 密码哈希 + 会话
src/hongguo.js       SDK 封装 + 缓存
src/api.js           JSON API
src/streams.js       HLS 代理重写 + ffmpeg 解密管道
src/opds.js          OPDS Atom 目录
public/              前端 SPA（无构建步骤）
```
