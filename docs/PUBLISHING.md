# 发布手册（维护者用）

这份文件是发版步骤，给维护者自己看的。第一次发版按顺序做一遍，以后只重复第 4 步。

## 0. 现状

- 包名：`dsh-video-eyes`（npm 上可用；`dsh-video` 已被别人占位）
- 版本：`0.1.0`
- 许可证：MIT
- 运行时依赖：零；外部只要求 ffmpeg（yt-dlp 可选）

## 1. 装 Git（一次性）

本机还没装 Git。已经下了一个便携版到 `%USERPROFILE%\.dsh\bin\mingit`，
以后在当前 shell 里这样用它：

```powershell
$git = "$env:USERPROFILE\.dsh\bin\mingit\cmd\git.exe"
& $git --version
```

想让它全局可用，把 `%USERPROFILE%\.dsh\bin\mingit\cmd` 加进 PATH。

## 2. 建 GitHub 仓库（一次性）

1. 打开 https://github.com/new
2. 仓库名填 `dsh-video-eyes`，**不要**勾选 “Add a README / .gitignore / license”（本地已有）
3. 建好后拿到地址，形如 `https://github.com/<你的用户名>/dsh-video-eyes.git`

## 3. 第一次推送

在插件目录里执行（把 `<你>` 换成 GitHub 用户名）：

```powershell
cd <插件目录>
$git = "$env:USERPROFILE\.dsh\bin\mingit\cmd\git.exe"
& $git init -b main
& $git add .
& $git commit -m "dsh-video-eyes 0.1.0: watch videos, digest them, tear down how they were made"
& $git remote add origin https://github.com/<你>/dsh-video-eyes.git
& $git push -u origin main
```

首次 push 会要求登录，浏览器里授权即可（Git Credential Manager 会记住）。

## 4. 发 npm（每次发版）

npm 账号：https://www.npmjs.com/signup

> **注意：Classic / Legacy token 已经不再签发了。** npm 从 2025-11 起禁止新建，
> 旧的也在随后作废。现在只能用 **Granular Access Token**。老教程里让你找
> “Automation token”的那一步会找不到入口。

生成 token：https://www.npmjs.com/settings/~/tokens → **Generate New Token**

| 字段 | 填什么 |
|---|---|
| Token name | 任意，例如 `dsh-video-eyes-publish` |
| Permissions | **Read and write**（publish and stage） |
| Select packages | **All packages**，或只勾 `dsh-video-eyes` |
| Expiration | 最长 90 天；到期重新生成 |
| Bypass two-factor authentication | 账号开了 2FA 就**必须勾**，否则非交互发布会卡在 OTP |

生成后只显示一次，立刻复制。

把 token 写进 `%USERPROFILE%\.npmrc`（不要提交进仓库）：

```powershell
"//registry.npmjs.org/:_authToken=npm_你的token" | Set-Content "$env:USERPROFILE\.npmrc" -Encoding ASCII
```

然后发布：

```powershell
cd <插件目录>
$node = "C:\Users\<你>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
$pnpm = "C:\Users\<你>\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\pnpm\bin\pnpm.mjs"

# 先本地确认打包内容（不含缓存、不含个人路径）
& $node $pnpm pack
tar -tzf dsh-video-eyes-0.1.0.tgz

# 发布
& $node $pnpm publish --access public --no-git-checks
```

发完检查：

```powershell
& $node $pnpm view dsh-video-eyes version
```

## 5. 让别人能装

发布后用户有三种装法，README 里都写了：

- DSH 界面：**Plugins → Add plugin**，填 `dsh-video-eyes`
- 本地目录：`Plugins → Add plugin → local directory`
- CLI：`dsh plugin --profile <profile> add dsh-video-eyes`

## 6. 上目录（可选，但很有用）

- dshbase 插件目录：https://dshbase.com （要提交收录）
- awesome-dsh-plugin：给 https://github.com/awesome-dsh-plugin/awesome-dsh-plugin 提 PR
- 在 README 顶部加一行“在其他视频插件中的定位”，已经写好了对比表

## 7. 发版纪律

- 改功能 → `package.json` 升 minor；只修 bug → 升 patch；破坏配置 → 升 major
- 每次发版在 `CHANGELOG.md` 顶部加一节
- 别把 `*.tgz`、`node_modules`、缓存提交进仓库（`.gitignore` 已挡）
- 不要提交：cookies、会话日志、`~/.dsh` 下的任何东西

## 8. 已知需要后续处理的事

- QQ 视频支持是改 `dsh-qq-onebot` 的补丁，不随本包发布；合适的时候给上游提 PR。
- 语言模型对英文/音乐类音频仍不可靠，`video_asr` 已打低置信标记，后续可接云端 ASR。
