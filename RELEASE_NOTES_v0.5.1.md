# v0.5.1 — 一键发版可直接走 GitHub API

这个版本只改发布工具和文档，备份与导出的行为与 v0.5.0 完全一致，不需要为了功能升级它。

## release.ps1

- `git push` 连不上 github.com（443 被拦、公司网络、代理缺失）时，脚本自动改用 GitHub 的 Git Data REST API 发布，不再卡死 20 秒后失败。
- API 通道会逐字节上传每个 blob 并校验 GitHub 返回的 SHA；只要与本地不一致就立刻报错，不会悄悄写坏远端历史。
- 逐提交重放（保留原作者、提交者、时间与时区、完整提交信息），远端提交 SHA 与本地一致；annotated tag 也按 tag 对象重建，不会退化成轻量标签。
- 发布后自动核对 `refs/heads/main` 与 `refs/tags/<tag>` 指向的 SHA，并同步本地 `origin/main` 跟踪引用。
- 新增 `-ApiOnly`：跳过 `git push`，直接走 API。新增 `-SelfTest`：用一次性分支和 tag 演练整条通道后自动删除，不触碰 `main`、正式 tag 和 Release。

## 兼容性

- 备份格式、导入流程、压缩策略均未改动，与 v0.5.0 互通；v1 旧备份仍可导入。
- 仍需 DSH 0.2.2-rc.5 基线。

## 验证

- `node --test`：41 项通过（普通 Node 下 1 项 zstd 相关跳过）。
- `-SelfTest` 实测：9 个提交全部重放为相同 SHA，tree 一致，tag 对象 SHA 与本地一致。
