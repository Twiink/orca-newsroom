import { describe, expect, it } from "vitest";
import { ChinaOfficialSourceAdapter, MinifluxSourceAdapter } from "../src/index.js";

const now = Date.parse("2026-12-14T20:00:00+08:00");

describe("official sources", () => {
  it("retries timeouts once without retrying rejected pages or hiding persistent failures", async () => {
    const calls = new Map<string, number>();
    const adapter = new ChinaOfficialSourceAdapter(async (url) => {
      const { pathname } = new URL(String(url));
      const count = (calls.get(pathname) ?? 0) + 1;
      calls.set(pathname, count);
      if (pathname.includes("col104")) {
        if (count === 1) throw new TypeError("fetch failed", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } });
        return new Response('<a href="/art/2026/12/14/art_104_123.html">医保</a><span>2026-12-14</span>');
      }
      if (pathname.includes("col109")) throw new DOMException("slow page", "TimeoutError");
      return new Response("", { status: 403 });
    }, () => now);
    expect((await adapter.fetchArticles()).items).toHaveLength(1);
    expect(calls.get("/col/col104/index.html")).toBe(2);
    expect(calls.get("/col/col109/index.html")).toBe(2);
    expect(calls.get("/zhengce/zuixin/ZUIXINZHENGCE.json")).toBe(1);
    const states = await adapter.describe();
    expect(states.find((s) => s.id === "official-cn:nhsa")?.lastError).toBeNull();
    expect(states.find((s) => s.id === "official-cn:nhsa-notices")?.lastError).toBe("timeout");
  });

  it("sorts millisecond dates, resolves PBC links, and isolates failed or untrustworthy pages", async () => {
    const adapter = new ChinaOfficialSourceAdapter(async (url) => {
      const { hostname, pathname } = new URL(String(url));
      if (hostname === "www.miit.gov.cn" && pathname.includes("rss")) {
        return new Response([now - 8000, now - 50, now + 1000].map((d) => `<item><title>征求意见 ${d}</title>
          <link>http://www.miit.gov.cn/gzcy/yjzj/art/${d}.html</link><pubDate>${d}</pubDate></item>`).join(""));
      }
      if (hostname === "www.pbc.gov.cn") return new Response(`<item><title><![CDATA[金融统计]]></title>
        <link><![CDATA[www.pbc.gov.cn/notice.html]]></link><pubDate>13 Dec 2026 16:00:00 GMT</pubDate></item>`);
      if (hostname === "www.gov.cn" && pathname === "/zhengce/zuixin/ZUIXINZHENGCE.json") return Response.json([
        { TITLE: "原文", URL: "/zhengce/a.htm", DOCRELPUBTIME: "2026-12-14" },
        { TITLE: "异常", URL: "https://unrelated.invalid/a", DOCRELPUBTIME: "2026-12-14" },
        { TITLE: "无效日期", URL: "/bad", DOCRELPUBTIME: "2026-11-31" }
      ]);
      if (hostname === "www.cac.gov.cn") return new Response("<html>Challenge</html>");
      return new Response("Unavailable", { status: 503 });
    }, () => now);
    const { items } = await adapter.fetchArticles();
    expect(items).toHaveLength(4);
    const notices = items.filter((a) => a.sourceId === "official-cn:miit-consult");
    expect(notices.map((a) => a.publishedAt)).toEqual([now - 50, now - 8000].map((d) => new Date(d).toISOString()));
    expect(notices[0]?.canonicalUrl).toMatch(/^https:\/\/www\.miit\.gov\.cn/);
    expect(items.find((a) => a.sourceId === "official-cn:pbc")?.canonicalUrl).toBe("https://www.pbc.gov.cn/notice.html");
    expect(items.find((a) => a.sourceId === "official-cn:gov")).toMatchObject({ publishedAt: "2026-12-13T16:00:00.000Z", topics: ["政务", "date_only"] });
    const descriptors = await adapter.describe();
    expect(descriptors.find((s) => s.id === "official-cn:cac")?.lastError).toBe("no_valid_notices");
    expect(descriptors.find((s) => s.id === "official-cn:samr")?.lastError).toBe("HTTP 503");
  });

  it("parses official list formats, skips embedded explanations and keeps stable ids on refresh", async () => {
    const adapter = new ChinaOfficialSourceAdapter(async (url) => {
      const { hostname, pathname } = new URL(String(url));
      switch (hostname) {
        case "www.miit.gov.cn": return new Response(pathname === "/" ? '<li><span>2026-12-11</span><p><a href="/zwgk/zcwj/wjfb/tz/art/2026/doc.html" title="文件">文件</a></p></li>' : '');
        case "www.cac.gov.cn": return new Response('<li><h5><a href=//www.cac.gov.cn/2026-12/04/c_1234.htm target=_blank title="网信">网信</a></h5><div class="times">2026-12-04</div></li>');
        case "www.ndrc.gov.cn":
          return pathname.includes("/jd/")
            ? new Response("", { status: 503 })
            : new Response('<li><a href="./202612/t20261201_123.html">发改文件</a><ul><li><a href="../../jd/jd.html">次级解读</a></li></ul><span>2026/12/01</span></li>');
        case "www.nda.gov.cn": return new Response('<li><a href="/sjj/zwgk/zcfb/1202/123_pc.html" title="数据">数据</a><span>2026.12.02</span></li>');
        case "fgk.chinatax.gov.cn": return new Response('<a href="/zcfgk/c123/c456/content.html"><p class="bt">税务文件</p><p class="cwrq">2026-12-14</p></a>');
        case "www.nhsa.gov.cn": return new Response('<li><span><a href="/art/2026/12/14/art_109_123.html" title="医保完整标题">医保...</a></span><span>2026-12-14</span></li>');
        case "www.samr.gov.cn": return Response.json({ data: { html: '<a href="/zw/fgs/art/123.html">规章</a><li class="nav04Left02_contenttime">2026-12-04</li>' } });
        case "developers.weixin.qq.com": return new Response('<h2 id="v3-1-0-2026-12-14">v3.1.0 (2026-12-14)</h2><p>修复</p>');
        default: return new Response("", { status: 503 });
      }
    }, () => now);
    const { items } = await adapter.fetchArticles();
    expect(items).toHaveLength(10);
    expect(items.every((a) => a.title !== "次级解读")).toBe(true);
    expect(items.find((a) => a.sourceId === "official-cn:tax")?.topics).toContain("document_date");
    expect(items.find((a) => a.sourceId === "official-cn:nhsa")?.title).toBe("医保完整标题");
    expect(items.find((a) => a.sourceId === "official-cn:wechat")?.canonicalUrl).toContain("/#v3-1-0-2026-12-14");
    expect((await adapter.fetchArticles()).items).toEqual(items);
  });

  it("parses extended direct channels (MOF, MOFCOM, DeepSeek, Anthropic, Cursor, Meituan)", async () => {
    const adapter = new ChinaOfficialSourceAdapter(async (url) => {
      const { hostname, pathname } = new URL(String(url));
      switch (hostname) {
        case "www.mof.gov.cn":
          return pathname.includes("zhengcejiedu")
            ? new Response("", { status: 503 })
            : new Response(`<li><a href="https://szs.mof.gov.cn/zhengcefabu/202612/t20261214_4006479.htm" title='财政部公告调整消费税'>财政部公告</a><span>2026-12-14</span></li><li><a href="https://evil.invalid/t20261214_1.htm" title='外部'>外部</a><span>2026-12-14</span></li>`);
        case "www.mofcom.gov.cn":
          return Response.json({ data: { html: `<li><a href="/zwgk/zcfb/art/2026/art_6d09987a.html" title="商务部通知">商务部通知</a><span>[2026-12-14]</span></li>` } });
        case "api-docs.deepseek.com":
          return new Response(`<h2 id="t1">时间: 2026-12-14</h2><h3 id="v41-flash">DeepSeek-V4.1-Flash 更新<a href="#v41-flash">#</a></h3><p>支持更长上下文与推理优化。</p>`);
        case "www.anthropic.com":
          if (pathname === "/news") {
            return new Response(`{"_id":"a1","_type":"article","title":"Introducing Claude Test","slug":{"current":"claude-test"},"articleType":"news","publishedOn":"2026-12-10","category":"Announcements"},{"_id":"a2","_type":"article","title":"Eng Post","slug":{"current":"eng-post"},"articleType":"research","publishedOn":"2026-12-09","category":"Engineering"}`);
          }
          return new Response(`{"_id":"e1","_type":"article","title":"Agent Harness Engineering","slug":{"current":"agent-harness"},"articleType":"research","publishedOn":"2026-12-11","category":"Engineering","summary":"How we build reliable harnesses."}`);
        case "cursor.com":
          return new Response(`<a href="/changelog/multiplayer-slack"><time dateTime="2026-12-07T00:00:00.000Z">Dec 7, 2026</time></a><a href="/changelog/multiplayer-slack">多人协作智能体</a><a href="/changelog/page/2">下一页</a>`);
        case "tech.meituan.com":
          return new Response(`<rss><channel><item><title>搜索运营 Agent 本体实践</title><link>https://tech.meituan.com/2026/12/10/Agent-Ontology.html</link><description>通过本体建模理解业务数据</description></item></channel></rss>`);
        case "api.juejin.cn":
          return Response.json({ data: [{ article_id: "7450001", article_info: { article_id: "7450001", title: "阿里云 AI 网关演进", ctime: "1797206400", brief_content: "AI 网关治理实践" } }] });
        case "www.oceanbase.com":
          return new Response(`[## 构建 AI 数据平台\n\nOceanLake 架构实践](https://www.oceanbase.com/blog/ai-data) [作者](https://www.oceanbase.com/blog/author/a) 2026年12月10日`);
        case "tech.dewu.com":
          return new Response(`<li class="article-item"><h3><a href="/article?id=221">AI 全栈开发实践</a></h3><p class="description">Harness 与 SDD 实战</p><p class="other"><span>2026-12-09 11:15:06</span></p></li>`);
        default:
          return new Response("", { status: 503 });
      }
    }, () => now);
    const { items } = await adapter.fetchArticles();
    expect(items).toHaveLength(10);
    expect(items.find((a) => a.sourceId === "official-cn:mof")).toMatchObject({
      title: "财政部公告调整消费税",
      canonicalUrl: "https://szs.mof.gov.cn/zhengcefabu/202612/t20261214_4006479.htm"
    });
    expect(items.find((a) => a.sourceId === "official-cn:mofcom")?.canonicalUrl).toBe("https://www.mofcom.gov.cn/zwgk/zcfb/art/2026/art_6d09987a.html");
    expect(items.find((a) => a.sourceId === "official-cn:deepseek")).toMatchObject({
      title: "DeepSeek-V4.1-Flash 更新",
      canonicalUrl: "https://api-docs.deepseek.com/zh-cn/updates/#v41-flash"
    });
    expect(items.find((a) => a.sourceId === "official-cn:anthropic-news")?.canonicalUrl).toBe("https://www.anthropic.com/news/claude-test");
    expect(items.find((a) => a.sourceId === "official-cn:anthropic-eng")?.canonicalUrl).toBe("https://www.anthropic.com/engineering/agent-harness");
    expect(items.find((a) => a.sourceId === "official-cn:cursor")).toMatchObject({
      title: "Cursor: 多人协作智能体",
      canonicalUrl: "https://cursor.com/changelog/multiplayer-slack"
    });
    expect(items.find((a) => a.sourceId === "official-cn:meituan")).toMatchObject({
      title: "搜索运营 Agent 本体实践",
      publishedAt: "2026-12-09T16:00:00.000Z"
    });
    expect(items.find((a) => a.sourceId === "official-cn:aliyun-cloudnative")?.canonicalUrl).toBe("https://juejin.cn/post/7450001");
    expect(items.find((a) => a.sourceId === "official-cn:oceanbase")?.canonicalUrl).toBe("https://www.oceanbase.com/blog/ai-data");
    expect(items.find((a) => a.sourceId === "official-cn:dewu")?.canonicalUrl).toBe("https://tech.dewu.com/article?id=221");
  });

  it("parses political affairs and policy interpretation channels (gov yaowen/jiedu/lianbo, fmprc, mof-jd, ndrc-jd)", async () => {
    const adapter = new ChinaOfficialSourceAdapter(async (url) => {
      const { hostname, pathname } = new URL(String(url));
      if (hostname === "www.gov.cn" && pathname === "/yaowen/liebiao/YAOWENLIEBIAO.json") {
        return Response.json([
          { TITLE: "中央经济工作会议在京举行", SUB_TITLE: "部署明年经济工作", URL: "https://www.gov.cn/yaowen/liebiao/202612/content_7089257.htm", DOCRELPUBTIME: "2026-12-14" }
        ]);
      }
      if (hostname === "www.gov.cn" && pathname === "/zhengce/jiedu/ZCJD_QZ.json") {
        return Response.json([
          { TITLE: "新华时评：宏观政策有为，治理效能向优", SUB_TITLE: "", URL: "https://www.gov.cn/zhengce/202612/content_7089097.htm", DOCRELPUBTIME: "2026-12-14" }
        ]);
      }
      if (hostname === "www.gov.cn" && pathname === "/lianbo/YAOWENLIEBIAO.json") {
        return Response.json([
          { TITLE: "两部门加强税贸协同推动大宗商品贸易规范发展", SUB_TITLE: "", URL: "https://www.gov.cn/lianbo/202612/content_7089253.htm", DOCRELPUBTIME: "2026-12-14" }
        ]);
      }
      if (hostname === "www.fmprc.gov.cn") {
        return new Response(`
          <li><a href="./jzhsl_673025/202612/t20261214_12079330.shtml" target="_blank">2026年12月14日外交部发言人主持例行记者会</a>(2026-12-14)</li>
          <li><a href="./dhdw_673027/202612/t20261213_12078000.shtml" target="_blank">外交部发言人就中美经贸磋商发表谈话</a>(2026-12-13)</li>
        `);
      }
      if (hostname === "www.mof.gov.cn" && pathname.includes("zhengcejiedu")) {
        return new Response(`<li><a href="https://szs.mof.gov.cn/zhengcejiedu/202612/t20261214_4006482.htm" title='三部门就消费税改革答记者问'>三部门答记者问</a><span>2026-12-14</span></li>`);
      }
      if (hostname === "www.ndrc.gov.cn" && pathname.includes("/jd/")) {
        return new Response(`
          <li><a href="./202612/t20261209_1410497.html" title="发改委就售电公司管理办法答记者问">发改委答记者问</a>
            <div class="popbox"><ul><li><a href="../../zcfb/ghxwj/202612/t20261208_1410482.html">原文</a></li><li><a href="./202612/t20261209_1410497.html">弹窗重复项</a></li></ul></div>
            <span>2026/12/09</span></li>
        `);
      }
      return new Response("", { status: 503 });
    }, () => now);

    const { items } = await adapter.fetchArticles();
    expect(items).toHaveLength(7);
    expect(items.find((a) => a.sourceId === "official-cn:gov-yaowen")).toMatchObject({
      title: "中央经济工作会议在京举行",
      summary: "官网仅标注日期。 部署明年经济工作",
      topics: ["政务", "date_only"]
    });
    expect(items.find((a) => a.sourceId === "official-cn:gov-jiedu")?.canonicalUrl).toBe("https://www.gov.cn/zhengce/202612/content_7089097.htm");
    expect(items.find((a) => a.sourceId === "official-cn:gov-lianbo")?.canonicalUrl).toBe("https://www.gov.cn/lianbo/202612/content_7089253.htm");
    expect(items.filter((a) => a.sourceId === "official-cn:fmprc").map((a) => a.canonicalUrl)).toEqual([
      "https://www.fmprc.gov.cn/fyrbt_673021/jzhsl_673025/202612/t20261214_12079330.shtml",
      "https://www.fmprc.gov.cn/fyrbt_673021/dhdw_673027/202612/t20261213_12078000.shtml"
    ]);
    expect(items.find((a) => a.sourceId === "official-cn:mof-jd")?.canonicalUrl).toBe("https://szs.mof.gov.cn/zhengcejiedu/202612/t20261214_4006482.htm");
    const ndrcJd = items.filter((a) => a.sourceId === "official-cn:ndrc-jd");
    expect(ndrcJd).toHaveLength(1);
    expect(ndrcJd[0]).toMatchObject({
      title: "发改委就售电公司管理办法答记者问",
      canonicalUrl: "https://www.ndrc.gov.cn/xxgk/jd/jd/202612/t20261209_1410497.html"
    });
  });

  it("skips disabled subscriptions on both pages without blocking the cursor", async () => {
    const adapter = new MinifluxSourceAdapter({ baseUrl: "https://example.invalid", apiKey: "", fetchImpl: async (url) => {
      const u = new URL(String(url));
      if (u.pathname === "/v1/feeds") return Response.json([{ id: 9, title: "off", disabled: true }]);
      const recent = u.searchParams.get("direction") === "desc";
      return Response.json({ total: 2, entries: [{ id: recent ? 10 : 20, feed_id: 9, title: "skip", url: "https://example.org/1",
        feed: recent ? undefined : { id: 9, disabled: true } }] });
    }});
    expect(await adapter.fetchArticles({ cursor: "12", includeRecentRevisions: true })).toEqual({ items: [], nextCursor: "20", hasMore: true });
  });
});
