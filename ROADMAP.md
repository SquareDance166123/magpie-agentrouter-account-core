# 分阶段开发与验收

| 阶段 | 交付物 | 验收门槛 | 当前状态 |
|---|---|---|---|
| P0 整体规划 | 设计、接口契约、团队决策 | 证据与假设分开，双站点/账号/Key边界明确 | 已完成 |
| P1 离线核心 | 站点客户端、资料/模型解析、发现快照、fixture测试 | 无真实账号依赖；不调用 /v1/models；错误不变成全量权限 | 已完成 |
| P2 Magpie adapter | 双站单账号 Provider/Auth、认证记录、逐账号 models/usage、上游流透传与宿主路由验证 | 独立宿主中多账号模型隔离；Magpie原生 order/rotate/failover；失败不扩权 | Provider核心与离线契约完成；当前五套合成测试141/141（含P4签到）；quota余额映射通过离线验证；直接入口曾识别 `agentrouter-bridge`。多账号fixture启动遇 `magpie: pipe: Access is denied.`，未登录/请求；目录包加载、账号过滤与A→B仍未验证 |
| P3 只读账号联调 | 两站认证、group、账号模型、Key归属/限制证据 | 每站至少一个有效样本；不同组账号共有/独有模型核对 | 待测试账号 |
| P4 签到与模型调用 | opt-in fresh-login、严格证据、错误映射、流式/切换验收 | auth.checkin与checked_in映射、错误分类及141项合成测试已完成；实际Magpie调度/返回与账号验证待host gate | hook已实现；真实联调待P2/P3门槛 |
| P5 交付发布 | 安装包、配置说明、更新/回滚指南 | 自动化测试+宿主兼容记录+脱敏审查 | 本地0.1.0 tarball已创建并在隔离prefix安装验证入口；未发布。云端host安装/A→B与真实账号验收待完成 |

## 开发顺序

整体规划和契约先收敛；随后开发 P1 并独立评审。P2 不重复实现宿主调度。P3 只读优先；P4签到实现为显式opt-in的fresh-login auth.checkin，Magpie负责每日调度。任何真实签到或可能消耗额度的模型调用仍须在本地账号验收阶段执行。不会把已写函数、通过mock、真实宿主成功三种状态混为一谈。

P1验收记录（2026-12-10）：Node v24.22.0；site-client 21/21、account-models 23/23，合计44/44；核心模块通过node --check。使用合成fixtures/mock，未访问真实AgentRouter。沙箱阻止node --test worker subprocess，package test按文件直接运行。

P2离线验收（2026-12-10）：Provider与magpie-plugin.test.mjs已完成；npm test集成site-client 21/21、account-models 23/23、auth-record 39/39、provider 37/37，共120/120；两份Provider文件node --check通过。2026-12-10复跑exit 0；Windows npm wrapper有stderr告警但不影响结果。测试均为合成fixture/mock；CLI API authorize只收到inputs，故增加modelApiKey密文prompt。额度审查确认AgentRouter quota为剩余余额、used_quota为累计用量；现将有效quota映射到windows[].balance（保留0、非法/未知省略窗口），覆盖测试通过。直接插件入口曾由隔离CLI加载并识别provider，但providers=[]、无登录账号。多账号fixture因CLI IPC启动报精确错误 `magpie: pipe: Access is denied.`，未观察到child PID/init RPC/fixture trace；没有登录或模型请求，A/B、空/失败目录与流式边界均未验收。只读缓存host bundle host-eed066f6c428.js（SHA-256 eed066f6c4288d8a3020645a0e0a8f35b2a9f1a99bc078cc9018674e5272e63b）显示provider.models逐账号调用；hook失败会保留已有/默认列表，Magpie route_accounts.go#L93-L95存在无候选时全账号fallback，生产loader另以每账号模型集做本地403门禁。该点是静态与离线证据，不是实际宿主路由结果。固定commit internal/plugin/host.go#L1317-L1378结合pipe错误仅将问题定位为Go→Bun stdio/pipe/start边界推断，具体系统调用未知。包根及 ./server 的Node ESM导入、npm pack --dry-run的12文件白名单通过；实际目录包host发现仍未验证。随后P4代码接入opt-in login credentials、单次fresh POST /api/user/login和Magpie auth.checkin；仅接受success===true、data.id与当前账号匹配、checked_in为boolean，true→claimed、false→done、require_2fa→captcha、未知→failed。auth-record v2与site client隔离检查签到凭据。当前五套测试136/136（含5项证据映射）；全部为mock，无真实登录。Magpie调度端到端与真实账号仍待联调。

最新P4离线回归记录（2026-12-10）：身份校验现在优先拒绝显式userId冲突，包括带2FA/checked_in=true的响应；无ID challenge仅映射captcha而不会claim。auth.checkin将独立用户名/密码登录的401映射为仅签到凭据需更新，不使站点查询token或模型Key过期；403、429（仅展示0–86400秒数值Retry-After）、503、WAF HTML、取消和超时均有脱敏结果测试。全套五组测试：site-client 24、account-models 23、auth-record 42、checkin-evidence 7、magpie-plugin 45，共141/141通过，均为mock。未执行Magpie host fixture、云端安装、真实签到或真实模型调用。

## 后续测试输入

- 首选两个不同分组的测试账号（例如 core 与另一组），而不是大量账号。
- 每账号提供所选站点、userId、专用于测试的模型 Key，以及用于站内查询的系统访问令牌或用户自行登录得到的站点会话。
- 登录方式与签到需要单独确认。用户可以自行在浏览器完成第三方登录，无需向聊天提供 GitHub 等主账号密码。
- 本地凭据接入方式在 P2 明确，真实材料不写入文档、测试快照、提交或公开日志。
- 模型调用的单次/总量上限在 P4 前确定。只读检查不发生成请求。

## 验收样例

- A={X,Y}，B={Z}，C={X}：X 仅可在 A/C 切换。
- 同模型轮转与固定首选分开测试。
- 账号模型成功 [] 与 HTTP/WAF/格式错误分别返回。
- 分组、Key 或站点切换后不借用旧账号权限缓存。
- 仅对已确认同一accountFamilyId的两域备用入口按供应商业务日去重签到；未确认关联时保持独立。
- 未确认 Key 限制时界面显示账号级模型，不声称 Key 权限已验证。
