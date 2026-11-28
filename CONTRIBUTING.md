# 贡献指南

欢迎 bug 报告、功能建议和 pull request。

## 开发

- 插件是 ES module，`node --test` 可运行全部单元测试。
- 会话测试在 DSH 自带 Node 运行时上会额外覆盖 zstd 分支。普通 Node 22 会跳过该分支。
- 不要提交真实备份、会话、凭据或个人路径。测试应使用临时目录和虚构数据。
- 新功能必须包含预检、明确的用户确认，并遵循“冲突默认保留本机”的原则。
- 不要自动复制凭据、登录态、Cookie、API Key、MCP 启动命令或远程服务的原始配置。
- 更新功能时同步修改 `README.md` 的数据范围与限制，并说明已验证和未验证的环境。

## 发布

维护者打 tag 后在 GitHub Release 上传 `npm pack` 生成的 `.tgz`。安装包应只含 `package.json` 的 `files` 中所列文件。
