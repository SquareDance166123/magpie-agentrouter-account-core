# P2 Magpie Provider 契约

状态：已核验Magpie官方固定版本，供P2实现与离线QA使用。基准commit：6a745479152bf9ad61817f0010a3e65ed15cba7e。P2实现手动账号认证、逐账号模型列表、真实usage与模型请求透传；P4新增显式opt-in的fresh-login签到凭据与auth.checkin hook，实际Magpie调度和真实账号验收仍待完成。

## 插件及认证接口

插件导出default对象 { id, server }；server(input, options)返回config/auth/provider/chat.headers hooks。auth顶层允许provider、methods、loader、usage、refresh、refreshLead、checkin、action、icon、maxConcurrency。

API Key登录可声明methods数组。需要同时收集站点、userId、模型Key与站点token或cookie时，使用authorize(inputs)，成功返回 { type: "success", key, metadata }；key只存模型API Key；手动认证使用闭合版本1记录，显式签到认证使用闭合版本2记录，额外凭据仅供auth.checkin新鲜登录。没有authorize的API方法只保存 { type: "api", key, metadata? }，不满足本项目多字段账号配置。

loader(getAuth, provider)针对当前账号调用，返回 { baseURL?, apiKey?, headers?, fetch? }。getAuth()当前返回的是该账号；严禁跨账号module-global缓存auth、模型和usage。自定义fetch收到完整目标URL、标准JSON请求和AbortSignal，返回Response让host传递状态码、headers和stream。只转发请求；插件自身不重试、不改模型、不换账号。

provider.models(provider, { auth })按当前auth账号读取 /api/user/models，输出该账号模型候选，绝不返回跨账号并集。成功空数组应保持空能力；API失败必须抛出/保留错误，不得伪装成全模型。不要标记 Symbol.for("magpie.fellBack")，该标记代表模型能力未知并让宿主按全provider目录处理。宿主route_accounts.go#L93-L95在没有任何候选账号时存在回退到全部账号的路径；须用host/CLI测试成功空列表、模型列表读取失败、所有账号均无模型以及手工请求未知模型。若宿主对空catalog会扩大账号候选，插件不得伪造权限；记录host限制并调整插件能阻断的调用入口。

usage(getAuth, provider)读取当前账号 /api/user/self 的 quota（剩余额度）与 used_quota（累计用量）。只将通过严格验证的非负安全整数 quota 映射为窗口 { name: "Quota", balance: quota }；0 是有效的余额值，保留 balance: 0。used_quota 不得映射成 windows[].used、amount、limit 或已用百分比；无可靠 quota 时省略路由额度窗口，错误与账号登录状态分开。不推断或编造单位。

## 模型候选与错误语义

插件模型目录参与每个Magpie账号的候选过滤：模型不在该账号Models时，应在上游请求前排除该账号。保持每个账号的accountId、site、userId与模型清单独立；不要把/org站点错误自动回退到air，反之亦然。

文档确认rate-limit/server-error/throw会触发宿主下一账号/模型尝试；401通常标记账号并停止对该账号发请求，但现有核验不支持“所有401必然切换”的承诺。模型权限错误按上游语义传递，不能把所有4xx改成可重试5xx。若SSE/ReadableStream已开始交付，不做透明重放。

## 来源与证据

- [官方Provider插件文档（固定commit）](https://github.com/yetone/magpie/blob/6a745479152bf9ad61817f0010a3e65ed15cba7e/site/public/docs/plugins.html)：auth#L453-L454；methods#L455-L509；模型列表#L407-L451；账号scope#L510-L521；loader与响应透传#L550-L579；usage#L633-L669；签到契约#L671-L695。
- [账号模型过滤实现](https://github.com/yetone/magpie/blob/6a745479152bf9ad61817f0010a3e65ed15cba7e/internal/provider/plugins.go#L600-L734)：pluginAccountCatalog、pluginServedCatalog、Account.pluginLists按插件账号key处理列表。
- [无权限账号被候选过滤的测试](https://github.com/yetone/magpie/blob/6a745479152bf9ad61817f0010a3e65ed15cba7e/internal/gateway/plugin_plan_lacks_test.go#L19-L85)：请求fake-resp时只向包含该模型的账号发Bearer请求。
- [账号列表独立测试](https://github.com/yetone/magpie/blob/6a745479152bf9ad61817f0010a3e65ed15cba7e/internal/provider/plugin_served_models_test.go#L15-L77)：provider总目录可合并可用模型，账号列表仍独立。
- [模型候选筛选路径](https://github.com/yetone/magpie/blob/6a745479152bf9ad61817f0010a3e65ed15cba7e/internal/provider/route_accounts.go#L67-L112)。无账号模型列表时的全列表fallback路径为同文件#L93-L95，离线/宿主测试应单独覆盖。
- AgentRouter API来源：/api/user/self身份与group；quota为剩余额度、used_quota为累计用量；/api/user/models逐账号模型能力；/api/pricing只作元数据补充，不扩张账号模型集合。字段语义参考当前前端 https://agentrouter.org/assets/index-CSgceqDE.js 与New API commit 7572c75985e9b30d17d2a162e7acf17b256bbb16。
- Fresh-login依据：[ZhaoJun233固定提交的登录请求与响应](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/blob/0c255825788284ef207fba04cbbcf178cc9e591c/index.mjs#L768-L826)、[checked_in映射](https://github.com/ZhaoJun233/agentrouter-magpie-plugin/blob/0c255825788284ef207fba04cbbcf178cc9e591c/index.mjs#L1145-L1149)；另由[Aster固定提交](https://github.com/asterwyx/magpie-agentrouter/blob/0bca1a54aae1d1a1371e8d11acf19933f8f5c192/src/account.mjs#L140-L153)交叉验证登录字段、身份ID和2FA。

## 已完成与待验收

1. P2 provider/auth及上游响应透传、账号模型隔离和loader本地模型门禁已有合成测试；固定Magpie源码亦确认按账号调用模型hook。真实宿主A失败→B切换仍须由host trace验收。
2. P4 auth.checkin与版本2 opt-in凭据已实现：只发一次fresh POST /api/user/login；仅接受success===true及data.id与当前账号匹配，然后checked_in true→claimed、false→done；require_2fa→captcha（无ID challenge仅映射captcha），未知结果→failed。显式身份冲突优先映射failed。签到401仅提示更新独立签到凭据，不把站点API auth标记过期；余额或/api/user/self永不作为签到证据。错误不泄漏上游响应，并按凭据状态、限流、WAF、取消和超时分类。
3. 当前五套合成测试141/141通过。真实Magpie调度、同日去重、A→B模型调用、用户本地测试账号只读核对和首次签到仍待实际环境验证。
