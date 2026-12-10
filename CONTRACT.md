# P1 模块契约 v1

范围：纯 ESM、Node >=20.18.1、零运行依赖、fetch 可注入。仅账号发现核心，不是可安装的 Magpie Provider。

## site-client.mjs（site-engineer 独占写范围）

Exports:
- SITES：{air:'https://ps.air-outer.com', org:'https://agentrouter.org'} 冻结映射。
- SiteError extends Error：code 字符串、可选 status 和 retryAfterSeconds；message 固定，不回显请求/响应体/凭据。
- createSiteClient({fetchImpl=globalThis.fetch, timeoutMs=15000, maxBytes=1048576, now=Date.now}={})
  返回 getProfile(account,{signal}={})、getModels(account,{signal}={})、getPricing(site,{signal}={})。

account = {accountId:string, site:'air'|'org', userId:string|number, siteAuth:{accessToken?:string,cookie?:string}, modelApiKey?:string}。
userId 为正整数字符串或安全整数；accountId 非空字符串。站内认证由站点 accessToken 或 Cookie 提供；若同时存在，优先 accessToken（不混发）。modelApiKey 从不用于此客户端。

固定 GET /api/user/self、/api/user/models、/api/pricing；redirect:'error'，拒绝响应重定向，外部取消与独立超时覆盖取响应体阶段，限制完整解码响应体大小。getPricing 不发送认证头；两站不自动互相重试。

认证头：Accept: application/json、New-Api-User:规范化 userId，可附中性 User-Agent: Mozilla/5.0。accessToken 直接作为 Authorization 值，不自动加 Bearer；Cookie 方式不混发 Authorization。凭据需为有效非空字符串并排除控制字符。模型网关的codex/originator头不用于站内请求。返回成功的 JSON envelope，要求 success===true；data 字段的业务结构由模型模块校验。

错误码固定枚举：INVALID_CONFIG、MISSING_SITE_AUTH、ABORTED、TIMEOUT、NETWORK_ERROR、AUTH_REQUIRED、FORBIDDEN、RATE_LIMITED、UPSTREAM_ERROR、REDIRECT_BLOCKED、WAF_CHALLENGE、INVALID_JSON、API_ERROR、RESPONSE_TOO_LARGE。
HTTP401/403/429/5xx 优先按状态归类；其他4xx→UPSTREAM_ERROR，200 success:false→API_ERROR。HTML/非JSON内容不当成成功（200 HTML→WAF_CHALLENGE）。Retry-After仅解析非负整数秒数或严格HTTP日期，不把小数文本误作日期；不透出任意原值。所有URL只来自 SITES 固定映射。REDIRECT_BLOCKED只用于可观察的3xx、response.redirected或非预期origin；原生fetch因redirect:error抛出的未明TypeError归NETWORK_ERROR，不解析异常message猜原因。超时/取消覆盖整个body读取，大小上限按解压后收到的字节计。

## account-models.mjs（lead 独占写范围）

- AccountDataError extends Error：code 为 INVALID_ACCOUNT、INVALID_PROFILE、IDENTITY_MISMATCH、INVALID_MODEL_LIST、INVALID_PRICING、INVALID_TIMESTAMP。
- parseAccountProfile(payload, expectedUserId) → {userId,username,group,quota,usedQuota}。userId必须匹配；缺失group为null；原始quota单位保留不猜美元；忽略所有凭据字段。
- parseAccountModels(payload) → 去重的模型ID字符串数组。success===true且data为字符串数组；[]是真实成功空表；格式错误抛错。
- parsePricing(payload) → [{id,groups:string[]|null,endpoints:string[]}]。解析model_name、enable_groups、supported_endpoint_types，仅用于补充。
- buildAccountSnapshot({ account, profile, modelIds, pricing = [], observedAt } = {}) → schemaVersion=1、accountId/site/userId/username/group/quota/usedQuota、status='fresh'、observedAt、capabilityScope='account'、keyPermissions='unknown'、models、warnings。observedAt接受非负Unix毫秒或可解析时间字符串，快照统一输出ISO-8601 UTC时间。
  models项目为 {id,source:'account-api',endpointTypes:[],enabledGroups:[]|null,groupListed:boolean|null}；只从modelIds创建项目。公开目录与组不符产生 {code:'GROUP_METADATA_MISMATCH',modelId}，不扩张/改写权威账号集合。
- discoverAccount(account, { client, signal, now = Date.now } = {})：先getProfile+身份校验，再getModels，最后可选getPricing；资料或模型失败向上抛出。外部signal取消在任一阶段中止；pricing的ABORTED/TIMEOUT错误向上透传，其它可选pricing失败仅添加 {code:'PRICING_UNAVAILABLE'}。将TIMEOUT保留为失败，是因为当前客户端契约无法区分请求级pricing超时与整体发现deadline。无隐式全局缓存或定时器。

## 文件分工

- lead：account-models.mjs、index.mjs、package.json、README.md、DESIGN.md、ROADMAP.md、CONTRACT.md、TEAM.md、.gitignore、额外集成验证。
- site-engineer：site-client.mjs（实现阶段发任务后写）。
- quality-review：site-client.test.mjs、account-models.test.mjs（实现阶段发任务后写）。

## 基础测试断言

双站路由与认证隔离、拒绝自定义origin、无/v1/models请求、apiKey-only不发请求、取消/超时/重定向/HTTP/大body/HTML分类；模型空表与失败分开；A/B隔离；group缺失不猜；pricing不拓宽清单；Key权限明确unknown；快照与错误不出现输入凭据。
