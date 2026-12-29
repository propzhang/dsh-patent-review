# 安装指南（@local/dsh-patent-review v0.1.2）

> 适用：DeepSeek Harness（DSH）`^0.4.0-rc.1`，Node.js ≥ 22。本插件**零 npm 运行时依赖**（Host 只用 Node 内置模块，客户端只用浏览器模块表的 `react`），不需要 `schemastery`/`cosmokit`/`@standard-schema/spec`。

## 0. 安装前备份（推荐）

在目标机的 DSH profile 目录（Windows 通常 `%USERPROFILE%\.dsh\profiles\desktop`，以当前运行 profile 为准）备份三件套：

```powershell
$p = "$env:USERPROFILE\.dsh\profiles\desktop"
$bak = "<备份目录>"
Copy-Item "$p\package.json","$p\cordis.patch.yml","$p\pnpm-lock.yaml" $bak
```

同时记录插件清单快照（`plugin_manager action="list_bundles"` 与 `action="list_plugins"` 的输出），便于安装后对比 active 数量与回滚。

## 1. 安装

### 方式 A：GitHub 来源（推荐，三台机器统一）

在 DSH 中调用插件管理器（或 GUI「插件管理 → 安装」填仓库）：

```text
plugin_manager action="install_bundle" target="github:propzhang/dsh-patent-review"
```

- 仓库：<https://github.com/propzhang/dsh-patent-review>（public，`main`，tag `v0.1.2`）。
- 安装后 profile `package.json` 的 `dependencies` 会增加 `@local/dsh-patent-review`（`github:propzhang/dsh-patent-review` 或 `git+https://…`），`dsh.profile.bundles` 会增加 `@local/dsh-patent-review`。
- 若机器需要代理访问 GitHub：让 DSH 进程环境带 `HTTPS_PROXY`/`HTTP_PROXY`（或按本机现有插件安装惯例/系统代理配置）；插件的「网络代理」设置只作用于插件自身的检索外呼，不影响 `plugin_manager` 安装/升级访问 GitHub。
- 若 `install_bundle` 因网络/打包失败：改用方式 B，并如实记录原因。

### 方式 B：link 本地目录

把插件目录放到本机（例如 `<本地插件目录>/dsh-patent-review`），然后：

```text
plugin_manager action="install_bundle" target="link:<本地插件目录>/dsh-patent-review"
```

- 本插件零依赖，**无需**在插件目录准备 `node_modules/@deepseek-ai/{schemastery,cosmokit}` 或 `@standard-schema/spec`；link 目录只含仓库内容即可（`node_modules` 不入库）。
- 若其它插件/旧 profile 依赖 profile 里被 hoist 的包，见 §4。

> 安装动作由 DSH 的 `plugin_manager` 写入 profile 并加载 bundle；本插件不修改 profile 之外的文件。可能需要刷新页面或等插件管理器完成加载；是否需要重启 DSH 以实际 Host 为准（本次 pc-beijing 安装未重启 DSH，结果见发布报告）。

### 1.1 升级到 v0.1.2（从 v0.1.0/v0.1.1）

1. 先按 §0 备份 profile 三件套与 `~/.dsh/patent-review/`（config/credentials/runtime-state/cache/reports 可按需备份）。
2. 用 `plugin_manager action="install_bundle" target="github:propzhang/dsh-patent-review"` 安装/更新到 tag `v0.1.2`（或 `link:<本地插件目录>` 指向 v0.1.2 目录）。若 DSH 插件管理器对已安装 bundle 报 `already-installed`/不允许就地升级，按提示先 `remove_bundle` 再 `install_bundle`（数据目录不会被删除）。
3. 校验：`list_bundles` 显示 `@local/dsh-patent-review v0.1.2`，`list_plugins` 中 `patent-review` active；`/patent status` 或 `patent_config({action:"get"})` 显示版本 `0.1.2`。
4. 已有 `config.json` 没有 `proxy` 块会自动补默认 `{mode:'auto',url:'',noProxy:''}`；原凭据、缓存、报告保留；代理可到设置页「网络代理」按需填写后点「测试代理」。

## 2. 安装后验证

```text
# 1) 插件清单：bundle 已安装且 enabled（无 error）
plugin_manager action="list_bundles"
# 期望包含：@local/dsh-patent-review  v0.1.2  enabled / installed（无 error）

# 2) 插件项：patent-review 已注册（active 表示 Host 已加载）
plugin_manager action="list_plugins"
# 期望包含：patent-review（id）active；对比安装前其它关键插件仍 active

# 3) 命令/工具（在新会话中）
/patent help
/patent status
# 或让智能体调用 patent_config({action:"get"})
```

离线功能验证（不联网、不写 `~/.dsh`，用临时目录）：

```powershell
cd <插件目录>
node scripts/smoke.mjs          # 期望输出 SMOKE_OK，报告节 A–G，外呼请求数 0
node --test test/*.test.mjs     # 期望 tests 135 / pass 135 / fail 0（Node >= 22；PDF 真实样本用例在无样本/无 pypdf 时自动 skip）
```

可选真实联网冒烟（低频 1 次；需要本机能访问 Google Patents。v0.1.2 起插件 `auto` 代理会直接读取 `HTTPS_PROXY`/`HTTP_PROXY`，不再需要 `NODE_USE_ENV_PROXY=1`；也可在设置页配置手动代理后从界面「测试代理」验证）：

```powershell
$env:HTTPS_PROXY='http://127.0.0.1:10808'; $env:HTTP_PROXY='http://127.0.0.1:10808'
node scripts/smoke.mjs --online   # 成功打印 ONLINE_OK 与标题/权要数/同族数等；失败打印 ONLINE_FAIL
```

设置页验证（真机需人工看一眼，本版本未做真实 GUI 自动化点击）：DSH 设置 → 左侧「专利审查设置」，应能看到搜索源开关、**网络代理**（模式/手动地址/不走代理/代理用户名密码/当前路由/「测试代理」按钮）、多子智能体、检索与隐私、报告与候选、凭据输入（只写不回显）、保存/恢复默认/测试全部源。若页面不显示：检查 `list_plugins` 中 `patent-review` 是否 active、Host 日志是否有 `settings bridge registered` 或 `settings bridge skipped/unavailable`。**当前设置为插件自管 `~/.dsh/patent-review/config.json` + `settings.section`，不是 DSH 原生 Config/configForms。**

数据目录（首次运行/保存设置后生成）：`~/.dsh/patent-review/`（`config.json`、`credentials.json`、`runtime-state.json`、`cache/`、`reports/`）；可用环境变量 `DSH_PATENT_REVIEW_DIR` 或 `cordis.patch.yml` 的 `config.dataDir` 覆盖。

报告是 Markdown（`report.md`），可用任意 Markdown 查看器打开；需要对外交付时由主智能体另行导出样式化 HTML+PDF，或让智能体转换。同目录还有 `candidates.csv`/`matrix.csv` 等文件。

## 2.1 网络代理配置（v0.1.2 起；可选，默认 auto）

插件默认 `proxy.mode = 'auto'`，在真正外呼时按以下顺序解析，无需重启 DSH；设置只影响本插件的外呼检索（不影响 `plugin_manager` 安装/升级访问 GitHub）：

1. 环境变量 `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY`（大小写不敏感；`NO_PROXY`/`NOPROXY` 并入不走代理列表）——**宿主启动时带的 env 代理继续生效，无需 `NODE_USE_ENV_PROXY=1`**；
2. Windows 当前用户系统代理注册表（`HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` 的 `ProxyEnable`/`ProxyServer`/`ProxyOverride`，查询缓存 45s）；
3. 直连。

也可在设置页 →「专利审查设置」→「网络代理」选择：

- `auto`（默认）：上述自动解析；检测到 PAC（`AutoConfigURL`）或 SOCKS 时 **fail-closed**（报 `PROXY_UNAVAILABLE`，不会静默直连）；
- `manual`：填写 `http://` 或 `https://` 代理地址（如 `http://127.0.0.1:10808`）；不支持 SOCKS，也不要在地址里内嵌用户名/密码——用户名/密码填到「代理认证（可选）」输入框，只写不回显，保存在 `~/.dsh/patent-review/credentials.json` 的 `proxy.{username,password}`，可用「清除代理凭据」或 `clearCredentials:["proxy"]` 清除；
- `off`：始终直连。

- 「不走代理」`noProxy`：逗号/分号/空白分隔，支持精确主机、后缀（`.corp.local`）、通配符 `*`/`?`、`:端口`、`<local>`；`localhost`/`127.0.0.0/8`/`::1` 始终绕过。
- 代理实现依赖 profile 既有 `undici`（或 Electron 内置 undici），**不是插件声明依赖**；需要代理但加载不到 undici 时 fail-closed `PROXY_UNAVAILABLE`，此时可改 `off`/手动直连或补齐 undici。
- 「测试代理」按钮 / `/patent test-proxy`：`privacyMode=strict` 时直接 `disabled` 零请求；直连/无代理时 `no_proxy` 不发请求；有代理时最多发 1 次 GET，检查地址/认证（407→`proxy_auth`）/证书/代理程序状态，`503/429/403` 等目标侧响应仍记为 `target_blocked`（代理链路可达）。`strict`/离线不发起任何外呼、也不探测环境变量/注册表/加载 ProxyAgent。
- 子智能体共用宿主 service，自动继承插件代理配置。

## 3. 凭据配置（可选）

只在使用 EPO OPS / USPTO / OpenAlex 可选 key 时（或为代理填写代理用户名/密码时）需要；Google Patents/OpenAlex 基础检索/官方 web_search 不需要本插件凭据。

- 设置页 →「专利审查设置」→ 对应源填 key → 保存（只写不回显，写入 `~/.dsh/patent-review/credentials.json`，权限 0600）；
- 或环境变量（DSH 进程环境）：`EPO_OPS_KEY` / `EPO_OPS_SECRET`（或 `EPO_OPS_CONSUMER_KEY`/`EPO_OPS_CONSUMER_SECRET`）、`USPTO_API_KEY`、`OPENALEX_KEY`（或 `OPENALEX_API_KEY`）；
- 或 `patent_config({action:"set", credentials:{...}})`；清除用 `clearCredentials`（代理凭据分组名为 `"proxy"`，字段 `username`/`password`）。

未配置凭据时：`epoOps`/`uspto` 返回 `not_configured`，**不发任何请求**；`openAlex` 免 key 可用，401/429 时降级。

## 4. hoist 依赖被 prune 的恢复（影响其它插件时）

本插件零依赖，安装它本身不需要 profile 里的 hoisted 包；但 `plugin_manager` 的 `install_bundle`/`remove_bundle` 会触发 pnpm 重算 profile `node_modules`，**可能把 `@deepseek-ai/schemastery`、`@deepseek-ai/cosmokit`、`@standard-schema/spec` 清掉**（这三个包在 pc-beijing 是由旧 `dsh-auto-memory@1.13.0` 传递带入的，供 `dsh-outbound-scrub` 使用；其它机器版本可能不同）。

现象：`dsh-outbound-scrub`（或其它 import `@deepseek-ai/schemastery` 的插件）下次加载/重启时报 `ERR_MODULE_NOT_FOUND`；profile `node_modules\@deepseek-ai` 或 `@standard-schema` 变空。

恢复步骤（只补依赖，不改 profile 依赖声明/插件源码；优先用安装前备份的精确版本）：

1. 找到安装前/上一次恢复备份的 3 个包目录（本次发布机器在运维备份 `*-deps-restore-*/deps/` 下：`@deepseek-ai/schemastery`、`@deepseek-ai/cosmokit`、`@standard-schema/spec`；也可从旧 `pnpm-lock.yaml` 确认版本）。
2. 复制为**真实目录**到 profile `node_modules`：
   - `~/.dsh/profiles/<profile>/node_modules/@deepseek-ai/schemastery`
   - `~/.dsh/profiles/<profile>/node_modules/@deepseek-ai/cosmokit`
   - `~/.dsh/profiles/<profile>/node_modules/@standard-schema/spec`
3. 如 outbound-scrub 自身目录也需要（其 bundle 目录已被改成真实目录并自带 `node_modules` 时可跳过）：同样复制到 `<outbound-scrub bundle 目录>/node_modules/`。
4. 若没有备份：用本机 pnpm 离线 store 在临时目录精确安装再复制（pc-beijing 实测版本，其它机器以原 lock 为准）：
   ```powershell
   pnpm add --offline @deepseek-ai/schemastery@3.18.4 @deepseek-ai/cosmokit@1.8.5 @standard-schema/spec@1.1.0
   ```
5. 验证：
   - 用 Node import outbound-scrub 的 `lib/index.js`（真实路径与 profile 路径）应成功；
   - `list_plugins` 中 outbound-scrub 仍 enabled/active（若已被自动禁用，`plugin_manager action="set_plugin" target="include:outbound-scrub" enabled=true` 重新启用；target 以 list_plugins 实际 id 为准）；
   - outbound-scrub 健康检查：`http://127.0.0.1:8787/health` 返回 200（端口以本机配置为准）；
   - 再次 `list_bundles`/`list_plugins` 确认 `@local/dsh-patent-review` enabled/installed，`patent-review` active，其它关键插件 active 数量与安装前基本一致（未重启 DSH 时新插件可能需重载后才 active，如实记录）。

## 5. 禁用 / 卸载 / 回滚

```text
# 禁用（保留安装与数据）
plugin_manager action="set_bundle" target="@local/dsh-patent-review" enabled=false

# 卸载
plugin_manager action="remove_bundle" target="@local/dsh-patent-review"
```

- 卸载后若 hoist 依赖被 prune，按 §4 恢复；`plugin_manager` 可能同时自动禁用依赖它的插件（如 outbound-scrub），重新 `set_plugin ... enabled=true` 并验 `/health`。
- 完全回滚到安装前：用 §0 备份覆盖 profile 的 `package.json`、`cordis.patch.yml`、`pnpm-lock.yaml`，恢复 hoist 依赖，重启/重载 DSH。
- 用户数据 `~/.dsh/patent-review/` 不会被自动删除；需要彻底清理时手动备份后删除（含凭据/缓存/报告/代理配置）。从 v0.1.2 回滚到 v0.1.1 时，可保留数据目录（旧版会忽略不认识的 `proxy` 字段），也可先备份后手动从 `config.json`/`credentials.json` 删除 `proxy` 配置与凭据。

## 6. 常见问题

| 现象 | 处理 |
|---|---|
| `list_bundles` 里 `@local/dsh-patent-review` 有 error | 检查 `package.json` 的 `dsh.bundle.patch` 与 `cordis.patch.yml` 是否在包内；网络安装失败改 `link:`；看插件管理器日志 |
| bundle 已装但 `patent-review` 不是 active | Host 可能需重载/重启才加载新 bundle（本版本安装实测见报告）；检查 DSH 日志是否有 `[patent-review] ready` 或加载错误 |
| 设置页看不到「专利审查设置」 | 确认 `patent-review` active、客户端 bundle 已构建注入；看 Host 日志 `settings bridge registered/skipped`；刷新页面；必要时重启 DSH |
| 检索全部 `not_configured`/`no_results` | 检查设置页源开关；epoOps/uspto 需凭据；webSearch 需当前 profile 有可用 `web.search` provider；strict/离线仅缓存/seed，不会自动联网 |
| Google Patents 超时/`error` | 本机到 Google 的网络问题或 503/限流；降低频率、稍后重试、`seed_hits` 传入官方 web_search 结果；到设置→网络代理配置代理（auto/manual）并点「测试代理」；看错误 `errorCode`/`hint`（`NETWORK_TIMEOUT`/`PROXY_UNREACHABLE`/`PROXY_AUTH`/`CERT_ERROR` 等） |
| 代理不可用/`PROXY_UNAVAILABLE` | 检查代理地址是否 http/https、是否 SOCKS/PAC（不支持）、代理程序是否启动、profile 是否有可用 undici；或设置页切换 `off`/手动 http 代理后重试 `测试代理` |
| 代理测试 `proxy_auth`（407） | 检查设置→网络代理中的代理用户名/密码；凭据只写不回显，重新输入后保存再测 |
| 代理测试 `target_blocked` | 目标站点（OpenAlex 等）返回 503/429/403 等，说明代理链路本身可达，不是代理失败；稍后重试或换检索方式 |
| 装完 outbound-scrub 报缺 `@deepseek-ai/schemastery` | 见 §4 恢复 hoist 依赖 |
| 报告没有候选/矩阵为空 | 看报告 F.1 源状态与 F.5 警告；strict/离线无缓存无 seed 时属预期；先确认 cutoff 与特征已解析 |
| PDF 解析失败 | 需要 Python + `pypdf`；在设置里填 `pythonPath` 或设 `DSH_PATENT_PYTHON`；或改传 `.txt/.docx/.xml` / 粘贴文本。CNIPA 标准页脚版式会做版式组装；其它版式回退 `generic-fallback` 并在 warnings 提示 |
| 报告提示「检测到 N 项独立权利要求，仅自动分析权利要求 1」 | v0.1.2 已知限制：仅自动分析权利要求 1（第一项独立权利要求）；其余独立权利要求与从属权利要求需人工按 `features_json`/文本补充分析 |

## 7. 历史发布安装记录

pc-beijing 的 v0.1.1 安装快照、备份、bundle/plugins 对比、hoist 恢复与 health 验证见发布报告 `patent-review-plugin-build-20261229.md`（位于运维目录，不在本仓库）。v0.1.2 的验证以本仓库 `node --test test/*.test.mjs`（135 pass）、`node scripts/smoke.mjs`（`SMOKE_OK`）与对应发布记录为准。
