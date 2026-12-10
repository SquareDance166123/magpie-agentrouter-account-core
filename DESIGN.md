# AgentRouter Account Bridge：整体设计草案

状态：P0规划、P1离线核心、P2 Magpie Provider/Auth适配及P4 opt-in签到hook已实现；当前五套合成测试141/141通过。隔离Magpie CLI曾载入直接入口并识别 `agentrouter-bridge`，但多账号fixture启动在IPC pipe边界报 `magpie: pipe: Access is denied.`，未登录或发模型请求，宿主模型过滤/A→B仍未验收。签到使用单独用户名/密码发起一次fresh login，只在success、账号ID和checked_in证据匹配时报告结果；Magpie实际调度与真实账号签到待验证。quota映射到windows[].balance且保留0。

## 1. 产品目标与边界

- 每个 AgentRouter 业务账号在 Magpie 中是独立账号，支持每日签到、余额/分组展示、逐账号模型同步。
- 同一请求只在支持该模型的账号之间切换；固定优先级与新请求轮转复用 Magpie 原生 order / rotate。
- 国内站 air：https://ps.air-outer.com；国际站 org：https://agentrouter.org。
- 账号选择站点，不凭地域自动推断；第一版不在两域之间偷偷搬运会话或重放请求。
- 不在插件另造定时器、完整账号池、跨账号重试循环；这些由 Magpie 宿主承担。
- 插件界面使用 Magpie 可用扩展点，不新建独立登录服务或常驻后台。

## 2. 已核验证据与待实测点

| 项目 | 当前证据 | 设计处理 |
|---|---|---|
| 个人设置模型列表 | 当前在线前端请求 /api/user/models | 账号模型主来源，不依赖 /v1/models |
| 用户资料 | 在线前端请求 /api/user/self；New API 家族返回 data.group | 接入时校验身份和字段，不猜 default/core |
| 模型/分组目录 | /api/pricing 实测含 enable_groups、supported_endpoint_types | 仅补充资料与交叉核对，不扩张账号模型集合 |
| Magpie 逐账号模型 | provider.models(provider, {auth}) | 每账号分别返回模型，不回填全站并集 |
| quota/used_quota | /api/user/self中quota为剩余、used_quota为累计用量；Magpie windows.balance代表可用余额 | 只把安全非负quota映射到balance，0保留；不把used_quota映射到路由used或百分比 |
| 每日签到 | 显式选择独立用户名/密码签到auth method后 fresh POST /api/user/login | success及ID匹配后checked_in true→claimed、false→done；显式ID冲突优先failed；无ID 2FA仅captcha；未确认→failed；仅离线验证 |
| 国内与国际站账号关系 | 用户说明为两个访问入口 | 会话按域隔离；同一业务账号跨入口的身份对应关系待实测 |
| 绑定 API Key 额外限制 | New API 家族支持；AgentRouter 当前实现未以登录数据核对 | 区分账号模型与 Key 权限，未知不标成已验证 |

公开依据：
- https://usemagpie.ai/docs/plugins
- https://agentrouter.org/assets/index-CSgceqDE.js
- https://agentrouter.org/api/pricing
- https://github.com/ZhaoJun233/agentrouter-magpie-plugin/blob/0c255825788284ef207fba04cbbcf178cc9e591c/index.mjs
- https://github.com/asterwyx/magpie-agentrouter/blob/0bca1a54aae1d1a1371e8d11acf19933f8f5c192/src/index.mjs

## 3. 模块划分

1. 站点客户端：固定站点映射；资料/模型请求使用站点凭据，签到单次POST使用独立凭据；均有超时、取消、大小限制和结构化错误。
2. 账号资料：校验返回 userId 与配置一致，只提取身份、分组和额度字段；不把响应中的令牌带入快照。
3. 模型发现：/api/user/models 成功集合为主；/api/pricing 只 enrich 已有 ID；成功空集合保留为空。
4. 凭据与登录适配：auth-record.mjs以v1存储普通站点账号，以v2显式选择独立签到用户名/密码；modelApiKey、站点token/cookie与签到登录凭据分离。
5. 签到适配：P4 auth.checkin已实现，由Magpie负责每日调度；缺少凭据返回inactive，HTTP登录错误不使独立模型Key/站点凭据失效，验证码/限流/取消/超时映射为固定脱敏结果。
6. Magpie adapter：config、auth.methods/loader/usage/checkin与provider.models已实现；action未实现，真实宿主按日调用checkin及界面结果仍待验收。
7. 可观测与界面：账号/站点/组名/模型数量/权限来源/同步时间/签到结果；日志脱敏。
8. 测试：离线 fixtures → 宿主沙箱 → 用户提供的测试账号 → 小额模型调用验收。

## 4. 身份、站点与凭据

- accountId：插件侧稳定逻辑身份，不含组名、Key 或 Cookie。
- site：air 或 org，决定当前请求来源；不自动回退到另一域。
- userId：该站点账号 ID，用于 New-Api-User 与资料一致性校验。
- siteAuth.accessToken / siteAuth.cookie：站内资料和模型发现凭据，按站点隔离。
- modelApiKey：模型请求凭据，站内客户端不使用它。
- accountFamilyId只在用户显式关联或厂商稳定UID/OAuth主体证据确认后建立；相同数字userId、用户名或邮箱单独均不足以证明两站账号相同。未关联前按独立账号隔离，不跨站借用凭据。确认同family为两域备用入口后，签到按family+供应商业务日去重，并由一个主入口执行；未确认关联时不保证去重，也不自动合并余额/配额。
- 原始凭据仅存在于宿主受控认证存储和请求内存；项目文件、fixtures、快照和诊断不保存真实令牌。

## 5. 模型权限算法

1. 用当前账号站点凭据读取 /api/user/self，校验 userId，记录 group。
2. 用同一凭据读取 /api/user/models；严格校验成功信号和字符串数组。
3. 可选读取 /api/pricing，按模型 ID 补充端点与启用分组；公开目录缺项或报错不抹掉成功的账号清单。
4. 账号清单与公开分组提示冲突时标记差异，不单凭公开目录覆盖账号清单。
5. Key 的归属、组和限制在后续凭据接入阶段验证；第一阶段快照明确 capabilityScope=account、keyPermissions=unknown。
6. 缓存按逻辑账号、站点、userId、凭据版本/摘要隔离；组变更、凭据变更触发失效。快照时间与权限状态分开记录。
7. 正式 adapter 的首次发现失败不发布内置全量模型；成功空集合、短暂失败与历史结果分别处理。

## 6. 路由与错误边界

例：A={X,Y}、B={Z}、C={X}。请求 X 候选为 A/C，A 发生宿主认定可切换的失败后尝试 C。
- 不把 X 请求偷偷改为 Y；跨模型降级独立配置。
- 保留上游状态码、Retry-After、错误体和取消信号；不把所有 4xx 都包装成可重试 5xx。
- 模型权限失效、账号凭据失效、限流、上游故障是不同状态；不因一个模型不可用永久停掉整账号。
- 流开始向用户交付后不透明重播或拼接另一个账号的回复。
- 固定首选与轮转仅决定候选顺序，不代替核心失败判断。

## 7. 签到设计

- 复用 Magpie 每账号日调度，不新建 cron。
- fresh-login 奖励与查询余额分开；余额增加不是唯一签到证据。
- 当前仅实现用户显式opt-in的AgentRouter用户名/密码 fresh-login 方式；GitHub/LinuxDO OAuth续签未实现，不能把当前接口泛化为所有登录方式。
- 凭据过期、验证码、WAF 与当日已签到分别呈现；未知响应不报告领取成功。
- 首次真实签到仍须在只读身份/模型核对后单独执行；当前只有合成测试，不存在真实结果记录。

## 8. MVP 与后续

MVP目标：双站点手动选择、多账号独立存储、按组/账号模型发现、余额、Magpie原生同模型故障切换及一种实测通过的签到方式；现阶段代码与离线契约完成，宿主路由/签到和真实账号验收尚未达标。
后续：更多登录方式、绑定 Key 权限完整校验、账户面板增强、跨站迁移、按额度排序、打包发布。
P1/P2离线测试与P4签到逻辑持续由合成fixtures覆盖。Magpie直接入口曾被隔离CLI识别；fixture多账号启动报pipe错误，没有账号/模型请求，宿主A→B和空/失败目录仍待实际trace。/api/user/self.quota映射为windows[].balance并保留0。包根和./server通过Node ESM导入；发布包与云端宿主部署尚需当前版本复核。P4现有141项离线测试验证单独用户名/密码、一次fresh login、strict success/id/checked_in映射及固定失败分类；无真实签到或定时调度证明。
