/**
 * TED 搜索/浏览（宿主代理）
 *
 * ⚠️ 2026-12-09 实测：老的 Algolia 代理通道已下线
 *   POST https://www.ted.com/api/search → HTTP 410 Gone
 *   {"error":"gone","message":"The /api/search endpoint has been retired and is no longer available."}
 *   TED 站点改版后，站内搜索迁到了 GraphQL 网关 https://gql.ted.com/graphql。
 *
 * 现在走站点自己的 TalkIndexSearch 查询（2026-12-09 实测，无需登录）：
 *
 *   query TalkIndexSearch($q: String!, $filters: SearchTalkFilters!,
 *                         $sort: SearchTalkSort!, $page: Int, $perPage: Int) {
 *     search(q: $q, category: VIDEOS, talkFilters: $filters,
 *            talkSort: $sort, page: $page, perPage: $perPage) { ... }
 *   }
 *
 *   - q 允空串：空串 = 浏览全部（totalCount 7750），四种排序都生效
 *   - sort 枚举：RELEVANCE / POPULAR / NEWEST / OLDEST（与旧的 4 个索引一一对应）
 *   - perPage 上限 30；page 从 1 开始
 *
 * ⚠️ 两个坑（都实测踩过，别改）：
 *   1. search 的 category 参数必须显式传 VIDEOS。少了它，带 talkSort 的请求会被
 *      路由到一个报错的 subgraph，返回 {"errors":[{"message":"Subgraph errors redacted"}]}
 *      （2026-12-09 排查时因为漏了这个参数，误判成「TED 不再支持排序」）。
 *   2. talkFilters 是 NonNull 输入类型，必须传（空对象即可），不能传 null。
 *
 * ⚠️ 为什么由宿主代理而不是 webview 直接 fetch：
 *   webview 的 CSP 不可能放行 https: 的 connect-src（等于对任意域开放），
 *   且 TED 有 UA 反爬（非浏览器 UA 反而更稳 —— 需 curl UA，见 sources/ted.ts）。
 *   宿主侧请求 + postMessage 回传是唯一可控的路径。
 */

const GQL_URL = 'https://gql.ted.com/graphql';

/** 每页条数（列表卡片较高，10 条一屏正好） */
export const PAGE_SIZE = 10;

/** 界面排序 → GraphQL 枚举 */
export type TedSort = 'relevance' | 'popular' | 'newest' | 'oldest';

const SORT_ENUM: Record<TedSort, string> = {
  relevance: 'RELEVANCE',
  popular: 'POPULAR',
  newest: 'NEWEST',
  oldest: 'OLDEST',
};

export interface TedHit {
  /** TED 的 talk 数字 id（如 113508） */
  id: string;
  title: string;
  slug: string;
  speakers: string;
  /** 秒（TED 返回的可能是字符串） */
  durationSec: number;
  /** 封面缩略图 URL（已挑好尺寸） */
  thumb: string;
}

export interface TedSearchPage {
  hits: TedHit[];
  nbHits: number;
  page: number;
  nbPages: number;
  sort: TedSort;
}

/** 站点列表页用的就是这条查询（字段按需裁剪，保留卡片要用的部分） */
const SEARCH_QUERY = `query TalkIndexSearch($q: String!, $filters: SearchTalkFilters!, $sort: SearchTalkSort!, $page: Int, $perPage: Int) {
  search(q: $q, category: VIDEOS, talkFilters: $filters, talkSort: $sort, page: $page, perPage: $perPage) {
    pageInfo { page perPage totalCount pageCount }
    results {
      __typename
      ... on SearchTalk { id slug title speakers durationSeconds thumbnailUrl }
    }
  }
}`;

/**
 * 发一次 GraphQL 请求。
 *
 * TED 的 GraphQL 网关和其它接口一样：错误可能藏在 200 的 errors 数组里，
 * 不能只看状态码，否则会把「业务失败」当成「空结果」。
 */
function request(body: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const data = Buffer.from(body);
    const req = require('https').request(
      {
        hostname: 'gql.ted.com',
        path: '/graphql',
        method: 'POST',
        headers: {
          'User-Agent': 'curl/8.4.0', // TED 反爬：浏览器 UA 反而被拒，见 sources/ted.ts
          'Content-Type': 'application/json',
          'Content-Length': data.length,
          Accept: 'application/json',
          'Accept-Encoding': 'gzip',
        },
        timeout: 30000,
      },
      (res: any) => {
        const cs: Buffer[] = [];
        res.on('data', (c: Buffer) => cs.push(c));
        res.on('end', () => {
          let b = Buffer.concat(cs);
          const enc = String(res.headers['content-encoding'] || '').toLowerCase();
          try {
            if (enc.includes('gzip')) b = require('zlib').gunzipSync(b);
            else if (enc.includes('br')) b = require('zlib').brotliDecompressSync(b);
          } catch {
            /* 保留原始字节 */
          }
          resolve({ status: res.statusCode, body: b.toString('utf8') });
        });
      }
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.write(data);
    req.end();
  });
}

/** 发 GraphQL 查询并返回 data 段；HTTP / errors 都转成可读异常 */
async function gql<T>(query: string, variables: Record<string, unknown>): Promise<T> {
  const r = await request(JSON.stringify({ operationName: 'TalkIndexSearch', query, variables }));
  if (r.status !== 200) {
    throw new Error('TED 搜索接口返回 ' + r.status);
  }

  let parsed: any;
  try {
    parsed = JSON.parse(r.body);
  } catch {
    throw new Error('TED 搜索接口返回非 JSON（可能是反爬页）');
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const msg = parsed.errors.map((e: any) => String(e?.message ?? e)).join('；');
    throw new Error('TED 搜索接口报错：' + msg);
  }
  if (!parsed.data) throw new Error('TED 搜索接口返回结构异常');
  return parsed.data as T;
}

/** slug → 可被 TED 源适配器处理的 talk 页面 URL */
export function tedHitUrl(slug: string): string {
  return 'https://www.ted.com/talks/' + slug;
}

/**
 * 搜索/浏览 TED talks。
 * @param query 关键词（空串 = 浏览）
 * @param sort 排序方式（对应 TED 站点的 4 种排序）
 * @param page 从 0 开始
 */
export async function tedApiSearch(
  query: string,
  sort: TedSort,
  page: number
): Promise<TedSearchPage> {
  const q = query.trim();
  const p = Math.max(0, page | 0);
  const sortEnum = SORT_ENUM[sort] ?? SORT_ENUM.popular;

  const data = await gql<any>(SEARCH_QUERY, {
    q,
    // ⚠️ 空对象即可；不要省略（NonNull），也不要传 null
    filters: { topicGroups: [] },
    sort: sortEnum,
    page: p + 1, // GraphQL 页码 1 基
    perPage: PAGE_SIZE,
  });

  const s = data.search ?? {};
  const results: any[] = Array.isArray(s.results) ? s.results : [];
  const hits: TedHit[] = [];
  for (const r of results) {
    // category: VIDEOS 下应该全是 SearchTalk；防御性过滤，避免 people/pages 混进来
    if (r?.__typename && r.__typename !== 'SearchTalk') continue;
    const slug = String(r?.slug ?? '');
    if (!slug) continue;
    hits.push({
      id: String(r?.id ?? ''),
      title: String(r?.title ?? '(无标题)'),
      slug,
      speakers: Array.isArray(r?.speakers) ? r.speakers.join(', ') : String(r?.speakers ?? ''),
      durationSec: Math.round(Number(r?.durationSeconds) || 0),
      thumb: String(r?.thumbnailUrl ?? ''),
    });
  }

  const pi = s.pageInfo ?? {};
  return {
    hits,
    nbHits: Number(pi.totalCount) || 0,
    // 回传 0 基页码，和 webview 的分页按钮同一口径
    page: Math.max(0, (Number(pi.page) || p + 1) - 1),
    nbPages: Number(pi.pageCount) || 0,
    sort,
  };
}
