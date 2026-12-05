// 红果播放链路探测：在 hongguo-web 容器内运行
// exit 0 = 健康；输出 JSON 单行，DOWN 时带错误码
import { createClient, OpenhongguoError } from 'openhongguo';

function fail(code, detail) {
  const msg = String(detail == null ? '' : detail).slice(0, 300);
  console.log(JSON.stringify({ status: 'DOWN', code, detail: msg }));
  process.exit(1);
}

try {
  const client = await createClient({
    profile: '/data/anonymous.json',
    // 跟随 hongguo-web 的签名配置：设 SIGNER_URL 时探活走签名服务，否则测的是内置签名
    ...(process.env.SIGNER_URL
      ? { signerUrl: process.env.SIGNER_URL, signerToken: process.env.SIGNER_TOKEN }
      : {}),
  });
  let items = [];
  for (const kw of ['重生之末世无敌', '都市']) {
    const page = await client.search(kw);
    items = (page && page.items) || [];
    if (items.length) break;
  }
  if (!items.length) fail('SEARCH_EMPTY', 'search returned no items');
  const eps = await client.listEpisodes(items[0].id, { pageSize: 20 });
  if (!eps || !eps.items || !eps.items.length) fail('EPISODES_EMPTY', items[0].id);
  const { playback } = await client.resolvePlayback(eps.items[0].id);
  if (!playback || !playback.streams || !playback.streams.length) {
    fail('PLAYBACK_EMPTY', eps.items[0].id);
  }
  console.log(JSON.stringify({ status: 'OK', title: items[0].title, streams: playback.streams.length }));
  process.exit(0);
} catch (e) {
  const code = (e instanceof OpenhongguoError && e.code) ? e.code : 'UNKNOWN';
  fail(code, e && e.message ? e.message : e);
}
