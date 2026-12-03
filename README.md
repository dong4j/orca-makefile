# Orca Makefile

Orca 右侧的 Makefile 运行面板。按项目和 Git 工作树查找 Makefile，搜索目标，并在专用 Orca 终端中运行。

![Orca 右侧的 Makefile 项目树，显示主检出和链接工作树](assets/makefile-sidebar.png)

## 安装

需要 Orca 1.4.287 或更高版本，运行目标还需要在本机终端中可用的 `make`。本项目已在 macOS 上通过 Orca 1.4.287 实机验证。

```sh
orca plugin install dong4j/orca-makefile --ref main --json
```

Orca 会在安装前列出权限。审阅后执行返回的 `error.data.command` 完成授权。插件使用本机 Node worker 读取项目文件，使用 `workspace:read` 列出工作区、`terminal:send` 启动专用终端、`workspace:write` 聚焦终端。

点击右侧活动栏的锤子图标，或运行以下命令打开面板。

```sh
orca plugin open dong4j.makefile --panel makefile --json
```

## 使用

- 打开面板即显示当前检出的目标。项目导航只列出已找到 Makefile 的项目、检出、目录和文件。其他本机项目会后台补齐。
- 在同一页切换项目、检出或目录。目标按 Makefile 相对路径分组，根目录的 `Makefile` 排在最前。可以搜索目标名称、说明或 include 来源。
- 项目树和目标列表各自滚动。项目区可一键展开或折叠全部目录，窄侧栏也可临时隐藏项目树。目标列表连续显示，鼠标悬停和键盘焦点会高亮目标行。
- GitHub 项目的头像来自仓库配置中的 GitHub owner。插件只向 GitHub 请求 owner 头像，并在本机缓存。其他项目或头像不可用时显示首字母。
- 索引只读，跟随工作区内可静态解析的本地 `include` 并标注来源。变量展开、生成规则和隐式规则的实际目标可在「手工运行」输入。GNU Make 会把含 `=` 的参数解释成变量赋值，面板会拒绝这类输入。
- 点击「运行」后，Orca 创建并聚焦专用终端。链接工作树没有单独的 Orca 工作区时，终端归属原项目，`make -C` 仍指向实际 Makefile 所在目录。可在终端查看输出或中断执行。
- 工作区变化会更新项目树。文件增删或目标变更后，点击右上角刷新。

## 本地开发

插件可直接加载 TS 和 TSX。以下命令生成 Orca 类型、检查 manifest 和面板，并运行测试和类型检查。

```sh
npm ci
orca plugin types . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
npm run typecheck
```

在项目根目录执行 `orca plugin dev load . --json` 加载开发版本，按 Orca 提示授权。开发版面板使用 `orca plugin open local.makefile --panel makefile --json` 打开，使用 `orca plugin dev unload . --json` 卸载。

## 许可证

本项目以 MIT 许可证发布。[LICENSE](LICENSE)

扫描、Git 查询及静态索引参考 MakeBar 的 `5cf0c12bc4a73a8b581e88e3cdd0239f27235f39` 提交，保留其 MIT 版权声明。[MakeBar 固定提交](https://github.com/dong4j/MakeBar/tree/5cf0c12bc4a73a8b581e88e3cdd0239f27235f39) · [LICENSE-MakeBar](LICENSE-MakeBar)
