// 在任何其它模块读取 process.env 之前，把项目根目录的 .env 加载进环境变量。
// 自托管部署用 .env 配置 CORS_ALLOWED_ORIGINS（公网域名白名单）、自定义 env 等。
// 必须作为 index.ts 的第一个 import，确保 config.ts / web.ts 在求值时已能读到这些值。
// 缺少 .env 文件属正常情况（所有 env 均有默认值），静默忽略。
import http from 'node:http';
import { setGlobalDispatcher, EnvHttpProxyAgent } from 'undici';

import { loadProjectEnv } from './data-dir.mjs';

loadProjectEnv();

// 让后端的 Node 全局 fetch（undici）走系统代理。
// undici 默认【不读】HTTP_PROXY/HTTPS_PROXY 环境变量，导致 server-side fetch
// （如官方 Claude OAuth 交换 https://platform.claude.com/v1/oauth/token、连通性测试）
// 用裸出口 IP 直连。在大陆裸 IP 会被 Anthropic 以 403 {"type":"forbidden",
// "message":"Request not allowed"} 拒绝。这里在最早时机设置一次全局 dispatcher，
// EnvHttpProxyAgent 会读取 HTTP_PROXY/HTTPS_PROXY 并遵守 NO_PROXY（localhost 等不走代理）。
// 仅当配置了代理时启用，未配置则保持默认行为（no-op）。失败不阻断启动。
// 仅检 HTTP(S)_PROXY：EnvHttpProxyAgent 只读 HTTP_PROXY/HTTPS_PROXY（及 NO_PROXY），
// 不读 ALL_PROXY，且 undici 不支持 SOCKS。若把 ALL_PROXY 纳入守卫，仅配 ALL_PROXY 的
// 用户会构造出不做任何代理的 no-op agent，却打印「已启用代理」造成误导排障。
const proxy =
  process.env.HTTPS_PROXY ||
  process.env.https_proxy ||
  process.env.HTTP_PROXY ||
  process.env.http_proxy;
if (proxy) {
  try {
    setGlobalDispatcher(new EnvHttpProxyAgent());
    // The pinned undici package registers its dispatcher where Node <= 25's
    // built-in fetch looks for it. Node 26 bundles undici 8, which reads a new
    // global slot that an undici 6 agent cannot serve, so its fetch would go
    // direct. Node's own proxy support covers exactly those runtimes.
    const setGlobalProxyFromEnv = (
      http as { setGlobalProxyFromEnv?: () => unknown }
    ).setGlobalProxyFromEnv;
    if (typeof setGlobalProxyFromEnv === 'function') setGlobalProxyFromEnv();
    // logger 尚未初始化（本模块是最早的 import），用 console 输出一行启动提示。
    // 对代理串脱敏：去掉 userinfo（http://user:pass@host → http://***@host），避免凭据进日志。
    const safeProxy = proxy.replace(/\/\/[^/@]*@/, '//***@');
    console.log(
      `[load-env] 全局 fetch 已启用代理: ${safeProxy}（NO_PROXY=${process.env.NO_PROXY || process.env.no_proxy || '(默认)'}）`,
    );
  } catch (err) {
    console.warn(
      '[load-env] 设置全局 fetch 代理失败，server-side fetch 将直连:',
      err instanceof Error ? err.message : err,
    );
  }
}
