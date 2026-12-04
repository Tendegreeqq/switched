_最后更新：2026-12-04 05:27 UTC_

# switched-tokens-bot

自动在 https://panel.switched.cloud/tokens 上领取 **每日连续奖励（Daily streak）** 的 Cloud Token，
并完成赞助链接任务（AdFoc.us、Cuty、Linkvertise），最后把余额兑换成运行时间。

## 工作流程

1. 用真实的有头 Chromium（Xvfb 下）打开 `panel.switched.cloud/tokens`。
2. 跟随 Zaleris SSO 跳转，填入账号密码，通过 Cloudflare Turnstile 验证后登录。
3. 领取可用的每日连续奖励。
4. 读取“Ways to earn”卡片，把还有配额的任务全部做完：
   - **AdFoc.us** —— 等广告页倒计时结束，跟随 skip 链接回到面板。未到账的链接会用一条新链接重试。
   - **Cuty** —— 按页面状态推进广告阶梯（Continue → 内嵌 Turnstile → Go / 跳转链接）。Turnstile 的勾选框优先点 iframe 内部（widget 暴露了才点得到），否则点 widget 容器。
   - **Linkvertise** —— **默认关闭**（`LINKVERTISE_ENABLED=0`）。数据中心 IP 只会被给一个约 60 分钟的等待墙而不是 *Watch Ads*，所以在 GitHub Actions 上根本跑不完。仅本地运行时开启。
5. 用同一页面上的 **Add runtime** 按钮把 Cloud Token 兑换成运行时间：`POST /vps/runtime`（参数 `_token` + `tokens`），直发被拒时回退到 Filament 弹窗（派发 `open-modal` → `vps-add-time`）。每个 Token 换 1 天（switched.cloud Plus 会员换 2 天）。
6. 重新读取页面，输出最终余额与运行时间。

每一步都是幂等的：已领取的任务是空操作，没完成的链接会重试或跳过，都不会让整轮失败。

## 仓库密钥

| Secret | 值 |
| --- | --- |
| `SC_USERNAME` | switched.cloud / Zaleris 用户名 |
| `SC_PASSWORD` | switched.cloud / Zaleris 密码 |

账号密码只从环境变量读取，不会写入磁盘或日志。

## 定时任务

`.github/workflows/claim.yml` 每天 UTC `00:07` 和 `12:07` 各跑一次，另支持手动 `workflow_dispatch`。
一天两次覆盖了无论账号在哪个时区的每日重置。改时间就改 `cron`。

## 保活

GitHub 会对 **60 天没有提交** 的仓库自动停用 scheduled workflow。`.github/workflows/keepalive.yml` 在每月 **1 号和 15 号**（`17 3 1,15 * *`，UTC）重写本 README 顶部那行 `_最后更新：…_`，然后提交并推送。这一次提交就能让定时任务保持激活，避免每日领取悄悄停掉。

该工作流只需要 `contents: write` 权限；如果仓库对 `main` 开了分支保护，需要放行 `github-actions[bot]` 推送（或者改成提 PR 再合并）。

## 可靠性

- 页面导航失败重试两次；Turnstile 最多尝试 4 轮、每轮 15 秒轮询，先点 `challenges.cloudflare.com` iframe 内部，再退到 widget 容器。所有探测型 locator 都传了短超时（1.2–2 秒），避免默认 30 秒超时把有时效的挑战拖到过期。
- 领奖的 POST 在 `419`（CSRF 刷新）、`5xx` 和网络错误时最多重试 3 次，然后核对卡片状态。
- 各广告渠道互相独立：一个渠道失败不影响其它渠道。
- 奖励是广告关闭后由服务端延迟入账的，所以每次完成都会重新读卡片最多 4 次（间隔 2.5 秒）再计入。失败会用新链接重试（`ADFOCUS_RETRIES`、`CUTY_RETRIES`）。
- 运行时间这一步与赚币任务解耦：失败只记一条 `RESULT runtime: error`，不会让整轮退出非零。判定方式是对比 Runtime 卡片前后 `天 + 小时` 的总量。
- 广告标签页在不需要时会立即关闭，卡住的等待页不会阻塞后续渠道。
- Linkvertise 默认跳过，并且有总时长预算（`LINKVERTISE_TOTAL_MIN`），等待墙不可能吃掉整个 job。
- 整轮是幂等的，重复或延迟的定时触发不会出问题。
- 缺少账号密码会在启动浏览器之前就报错退出。失败时会在 runner 上保存截图并以非零码退出；仓库是公开的，所以截图不会上传。

## 可选环境变量

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `PROVIDERS` | `streak,adfocus,cuty,runtime` | 要执行的子集，逗号分隔 |
| `RUNTIME_TOKENS` | `1` | 兑换成运行时间的 Token 数量；`all` 表示花光余额，`0` 表示关闭 |
| `RUNTIME_MODE` | `auto` | `auto` 先直发表单，`ui` 强制走弹窗（排查用） |
| `LINKVERTISE_ENABLED` | `0` | 设为 `1` 才启用 Linkvertise（仅适合本地） |
| `MAX_LINKVERTISE` | `10` | 单轮 Linkvertise 链接数上限 |
| `MAX_ADFOCUS` | `4` | 单轮 AdFoc.us 链接数上限 |
| `MAX_CUTY` | `2` | 单轮 Cuty 链接数上限 |
| `ADFOCUS_RETRIES` | `2` | AdFoc.us 失败链接的额外尝试次数 |
| `CUTY_RETRIES` | `1` | Cuty 失败阶梯的额外尝试次数 |
| `LINKVERTISE_WAIT_MIN` | `0` | 愿意等多久的 Linkvertise `Wait` 计时（分钟）；`0` 表示直接跳过等待型链接 |
| `LINKVERTISE_TOTAL_MIN` | `20` | Linkvertise 渠道的总时长预算 |
| `CHROME_PATH` | 自动探测 | 显式指定 Chrome/Chromium 可执行文件 |

## 本地运行

```bash
npm ci
SC_USERNAME='...' SC_PASSWORD='...' xvfb-run -a -s "-screen 0 1440x900x24" node bot.mjs
```

脚本启动的是有头浏览器，所以需要一个显示环境；在桌面会话里可以省掉 `xvfb-run`。
本地要跑 Linkvertise 就加 `LINKVERTISE_ENABLED=1`（必要时再配 `LINKVERTISE_WAIT_MIN=65` 把计时等完）。

## 第二个站点：plugged.host

`panel.plugged.host` 与 `panel.switched.cloud` 共用同一个 Zaleris 账号和同一份 Cloud Token 余额，但**后台完全不同**，所以单独一个脚本：`bot-plugged.mjs`（配套 `.github/workflows/plugged.yml`）。

| | switched.cloud | plugged.host |
| --- | --- | --- |
| 后台 | Laravel + Filament（服务端渲染） | Calagopus v3.2.6（React SPA） |
| 页面数据 | `GET /tokens` 的 HTML | `GET /api/client/account/tokens` |
| 领连续奖励 | `POST /tokens/streak`（带 CSRF） | `POST /api/client/account/tokens/streak` |
| 领广告任务 | 点表单按钮跳转 | `POST /api/client/account/tokens/earn {provider}` 返回广告链接 |
| 登录 | accounts.zaleris.com SSO | 同上（同一个 SSO，不同 client） |

流程：登录 → 读 `tokens` 接口拿余额/连续天数/各渠道配额 → 能领就领连续奖励 → 对 `adfocus`、`cuty` 逐个「领链接 → 做广告 → 回调入账」→ 最后再读一次接口核对。

和 switched 两个关键差异，都写进代码了：

1. **Turnstile 要等"渲染完成"而不是"元素出现"**。本机网络下 Cloudflare 的 `api.js` 要 15~18 秒才把 widget 画出来，这期间 `.cf-turnstile` 是个高度 0 的空壳，点它没有任何反应。脚本会轮询到 widget 有子节点且高度 > 20px 才点。
2. **Linkvertise 只给 `Wait 59:59`**，没有 `Watch Ads` 选项，本地和 Actions 都完不成，所以同样用 `LINKVERTISE_ENABLED` 默认关闭。

### plugged.host 的可选环境变量

| 变量 | 默认值 | 作用 |
| --- | --- | --- |
| `PROVIDERS` | `streak,adfocus,cuty,linkvertise` | 要执行的子集 |
| `LINKVERTISE_ENABLED` | `0` | 设为 `1` 才尝试 Linkvertise |
| `MAX_ADFOCUS` | `4` | AdFoc.us 单轮上限（与站点 `daily_cap` 取较小值） |
| `MAX_CUTY` | `2` | Cuty 单轮上限 |
| `MAX_LINKVERTISE` | `10` | Linkvertise 单轮上限 |
| `RETRIES` | `2` | 未到账时的额外尝试次数 |
| `HEADLESS` | `0` | 设为 `1` 用无头模式（Turnstile 更容易失败，默认不用） |
| `CHROME_PATH` | 自动探测 | 显式指定 Chrome/Chromium |

本地运行：

```bash
SC_USERNAME='...' SC_PASSWORD='...' node bot-plugged.mjs
```

