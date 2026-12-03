# 项目协作约定

- 将 worktree 放在 `~/worktrees/discord/<名称>`，分支命名为 `feat/<名称>` 或 `fix/<名称>`。禁止修改主工作区里未提交的文件。worktree 里软链接主工作区的 `node_modules` 跑测试，不要提交这个链接。
- 任何 `settings*.json` 都可能含有密钥，禁止读取或输出其内容。测试时自行构造假配置。
- 项目使用 Node.js 24、TypeScript 和 ESM。常用命令是 `npm run typecheck` 和 `npm test`。新增测试文件时，把它加入 `package.json` 的 `test` 脚本。
- 新增运行时模块时，同步更新 `Containerfile` 的 `COPY` 和 `.containerignore` 白名单。
- 修改提示词时，只在 `prompts/*.md` 更新任务、风格和格式。固定护栏的改动必须走代码审查。
- 按实现、独立审查、修复、复审的顺序协作。未经明确授权，禁止合并到 `main` 或推送。
- 测试服启动、与正式服并行联调及沙盒验收见[测试环境联调](docs/configuration.md#测试环境联调)。正式发布、部署、预检及回滚见[容器部署指南](docs/container-deployment.md#正式发布门槛)。
- 改动播报、问答或发送逻辑时，先在测试服用接近正式服的事件批次实测，再请用户确认 Discord 里的显示效果。合并、推送、发布和部署各自需要用户同意。
- 每次验收或发布后关闭测试实例，关掉沙盒里的测试 PR 和 Issue，删除测试分支、已合并的 worktree 和分支以及测试日志。部署日志保留在 `~/worktrees/discord/`。
- `npm run deploy -- vX.Y.Z` 是唯一的常规部署方式，只部署 GitHub 上已发布的稳定 Release。旧共享播报库的常规迁移由一键部署自动完成。手工部署、手工迁移和手工修改正式配置仅作为应急备用，执行前必须经过用户同意。
- SQLite schema 变更必须向后兼容，迁移必须幂等，并补充从旧数据库升级的测试。
