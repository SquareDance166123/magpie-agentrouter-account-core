# 真实账号与宿主联调计划（P3/P4，尚未执行真实站点）

## 测试材料与接入方式

P1/P2/P4现有功能均由合成fixtures覆盖，不需要真实账号。P3/P4真实材料尚未接入；仅在用户本地Magpie auth prompt中输入，不写进聊天或项目文件。

每个测试账号最小资料：
- 自定义标签（A/B即可），所选站点 air 或 org，站点 userId。
- 该站点系统访问令牌，或用户自行登录后得到的站点 Cookie；不是模型调用 Key。
- 单独的模型 API Key，用于模型调用；只读阶段不向模型接口发送它。
- 如需启用每日签到，使用专用测试账号的AgentRouter登录用户名/密码，在Magpie的独立签到auth prompt中输入；它们与模型Key、站点token/cookie分开。
- 预期用户组，以及该账号个人设置页显示的模型名，用于对照。
- 当前登录方式与是否允许使用站点用户名/密码进行fresh-login签到；未选择签到auth method的账号保持inactive。

优先两个不同分组的测试账号。账号由用户在本地/宿主输入，不写进聊天、共享项目文档或测试文件。任何第三方主账号密码不作为测试输入。每日签到登录凭据只有在用户明确选择签到auth method后才进入该账号的本地Magpie auth record；记录与日志只保留标签、站点、时间、结果码和脱敏字段。

## P3：只读阶段

1. 选定站点，用指定站点凭据 GET /api/user/self，核对userId与group。身份不匹配则停止该账号。
2. GET /api/user/models，与个人设置页逐项比对；特别记录返回结构、成功空列表语义。
3. GET /api/pricing，核对模型元数据与enable_groups；不据此扩张账号集合。
4. 验证另一个站点的登录态是否独立，显式配置后再测试，不自动复用Cookie。
5. 在用户提供的测试令牌范围读取令牌归属/模型限制（如站点确实提供），不重置或创建已有凭据。
6. 将脱敏结果转换为回归fixture，保留endpoint/字段证据而非原始响应。

通过标准：两站都确认认证方式；不同组至少一组共有模型及一组独有模型；账号与Key权限状态区分清晰。

## P4：签到与小额模型调用

- 先记录用户认可的调用次数/总消耗上限，然后执行最小模型请求。
- 代码路径：Magpie每日调度触发auth.checkin；未显式配置签到凭据时返回inactive。已配置时，插件仅对当前账号发一次fresh POST /api/user/login，不重试、不调用/api/user/self代替签到。
- claimed/done要求success===true且data.id匹配当前账号；checked_in=true报告claimed、false报告done；显式ID冲突优先failed；require_2fa返回captcha（即使登录挑战未提供ID，也只记录captcha而绝不claim）；缺失/未知证据返回failed。签到401只要求更新独立签到凭据，不使站点token或模型Key失效。上述请求与映射已有合成测试覆盖，真实Magpie调度与站点返回仍待验证。
- 使用fixtures制造A失败/限流/超时；真实站点仅验证基本连通与真实返回，避免靠大量真实调用制造故障。
- 验证X仅走支持X的账号；B不支持X时直接跳过；没有其他候选时给明确结果，不自动改模型。
- 验证切换发生在首个有效输出前；流交付后发生中断时保留中断结果，不拼接另一个账号回复。
- 对失败状态、取消、Retry-After、签到同日去重进行宿主集成验收。

## 记录模板（无凭据）

| 时间 | 账号标签 | 站点 | 用户组 | 账号模型数 | Key权限验证状态 | 操作 | 结果 |
|---|---|---|---|---|---|---|---|
| 待测 | A | air | 待核验 | 待核验 | unknown | 只读资料/模型 | 未执行 |
| 待测 | B | org | 待核验 | 待核验 | unknown | 只读资料/模型 | 未执行 |

## 合成host路由矩阵（待实际宿主执行）

- 账号101/A仅有 `shared-chat`、`a-only`；账号202/B仅有 `shared-chat`、`b-only`；303/EMPTY模型列表成功返回空；404/QUERY-FAIL的 `/api/user/models` 返回503。所有凭据/响应均为合成，mock只允许两个固定AgentRouter origin及已知API路径。
- 预设A为 `shared-chat` 首选时，A在首字节前返回503，预期记录A请求后同模型B成功；`a-only` 只请求A，`b-only` 只请求B；303和404均须在 `/v1` 前失败，不得请求模型上游。必须从host trace按账号、模型、status核实，单测不能替代。
- A对 `shared-chat` 返回首个SSE chunk后再断流，预期保留已交付部分并以流错误结束，不向B重放；对照首字节前的A→B切换。

## P2 Magpie宿主验证现状

- 直接安装生产入口曾由隔离Magpie CLI识别为agentrouter-bridge；当前无认证账号。多账号隔离fixture已登记，但fixture CLI在宿主启动时返回精确错误 `magpie: pipe: Access is denied.`；未观察到子进程PID、首条init RPC或fixture trace，因此这次不是路由测试结果。精确批准复试被拒后停止，不切换shell/工具重试。
- 当前隔离配置经OPS只读检查：host-fixture-home/config/magpie/plugins.json只登记fixture-plugin.mjs，plugins.yml保持preset=all，stash.json为{}；这次执行未进入login，也未输入账号凭据，已检查的Magpie配置文件中只有fixture插件路径、没有账号授权记录。
- 只读缓存host bundle E:\DSH Desktop WorkSpace\Magpie 网关\.magpie-sandbox\cache\magpie\plugin-host\host-eed066f6c428.js（SHA-256 eed066f6c4288d8a3020645a0e0a8f35b2a9f1a99bc078cc9018674e5272e63b）显示 `provider.models` 按每个账号调用；模型hook抛错会保留既有/默认模型列表，而Magpie `route_accounts.go#L93-L95` 在没有候选账号时有全账号fallback路径。生产loader再次读取该账号模型集，并在不支持时本地返回403、未向 `/v1` 发请求。这些是静态源码与离线fixture证据，不证明宿主是否实际选中A、切到B或处理空/失败模型清单。
- 精确pipe错误结合固定commit `internal/plugin/host.go#L1317-L1378` 最窄推断位于Go parent启动Bun宿主的stdio/pipe/start边界；缺少原始调用栈，具体是StdinPipe、输出捕获还是Start仍未知。完整验收须取得host-start日志、child PID与CreateProcess结果、stdin pipe及proc.NewOutput/Start结果、首条init/JSONL响应、`MAGPIE_FIXTURE`账号/模型/status trace。

## 当前事实边界

公开前端和无登录请求仅证明接口路径与登录要求；mock成功不证明真实认证有效。当前auth.checkin实现、身份匹配和结果映射均仅由离线fixtures验证；还需在选定Magpie版本确认每日调度、账号绑定、界面结果、模型A→B切换与流式边界。
