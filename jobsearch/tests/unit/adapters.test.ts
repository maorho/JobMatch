import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { google } from "@/app/lib/scout/adapters/google";
import { apple } from "@/app/lib/scout/adapters/apple";
import { html } from "@/app/lib/scout/adapters/html";
import { comeet } from "@/app/lib/scout/adapters/comeet";
import { greenhouse } from "@/app/lib/scout/adapters/greenhouse";
import { toPartialPostings, type AdapterResult, type NormalizedPosting } from "@/app/lib/scout/types";
import { resetRendererBudget, rendererBudgetLeftMs, RENDERER_RUN_BUDGET_MS } from "@/app/lib/apply/server";

/** A paginating adapter that reached the whole board returns the plain array (see AdapterResult). */
async function complete(p: Promise<AdapterResult>): Promise<NormalizedPosting[]> {
  const r = await p;
  expect(Array.isArray(r), `expected a complete list, got ${JSON.stringify(!Array.isArray(r) && r.reason)}`).toBe(true);
  return r as NormalizedPosting[];
}

/**
 * Adapter parsers against inline fixtures, with global fetch stubbed per URL.
 * No network: a fixture is the exact shape each site returned when it was
 * reverse-engineered, so a regression here means the parser broke, not the site.
 */
type Reply = { status?: number; body: string | object; contentType?: string };
function stubFetch(routes: Record<string, Reply | ((url: string, init?: RequestInit) => Reply)>) {
  const calls: string[] = [];
  const fn = vi.fn(async (input: any, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.url;
    calls.push(url);
    const key = Object.keys(routes).find((k) => url.includes(k));
    const r = key ? (typeof routes[key] === "function" ? (routes[key] as any)(url, init) : routes[key]) : { status: 404, body: "" };
    const status = r.status ?? 200;
    const text = typeof r.body === "string" ? r.body : JSON.stringify(r.body);
    return {
      ok: status >= 200 && status < 300,
      status,
      url,
      headers: new Headers({ "content-type": r.contentType ?? (typeof r.body === "string" ? "text/html" : "application/json") }),
      text: async () => text,
      json: async () => (typeof r.body === "string" ? JSON.parse(r.body) : r.body),
    } as unknown as Response;
  });
  vi.stubGlobal("fetch", fn);
  return { fn, calls };
}

beforeEach(() => vi.useFakeTimers({ shouldAdvanceTime: true }));
afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

// ---------------------------------------------------------------- Google
function googleRow(id: string, title: string, loc = ["Tel Aviv, Israel", ["addr"], "Tel Aviv-Yafo", null, "Tel Aviv District", "IL"]) {
  return [id, title, "https://www.google.com/about/careers/applications/signin?jobId=x",
    [null, "<ul><li>Build verification environments</li></ul>"],
    [null, "<ul><li>BSc in EE</li></ul>"], "projects/x", null, "Google", "en-US",
    [loc], [null, "<p>About the team</p>"], [2, 3], [1789076304, 0], [1790696223, 0], [1790696223, 0],
    null, null, null, null, [null, "<ul><li>MSc preferred</li></ul>"], 2];
}
function googlePage(rows: any[]) {
  return `<html><script>AF_initDataCallback({key: 'ds:1', hash: '2', data:${JSON.stringify([[rows]])}, sideChannel: {}});</script></html>`;
}

describe("google adapter", () => {
  it("maps embedded rows and stops when a page is short", async () => {
    const { calls } = stubFetch({ "jobs/results": { body: googlePage([googleRow("127122114053317318", "Senior Edge-AI Engineer")]) } });
    const out = await complete(google("Israel"));
    expect(calls).toHaveLength(1); // 1 row < page size → no page 2
    expect(out).toHaveLength(1);
    const j = out[0];
    expect(j.sourceJobId).toBe("127122114053317318");
    expect(j.title).toBe("Senior Edge-AI Engineer");
    expect(j.company).toBe("Google");
    expect(j.city).toBe("Tel Aviv-Yafo");
    expect(j.country).toBe("IL");
    expect(j.applyUrl).toMatch(/jobs\/results\/127122114053317318$/);
    expect(j.postedAt).toBeInstanceOf(Date);
    expect(j.description).toContain("About the team");
    expect(j.description).toContain("Minimum qualifications");
    expect(j.description).toContain("Build verification environments");
  });

  it("prefers the Israeli office on multi-location postings", async () => {
    const row = googleRow("222222222222222222", "SRE");
    row[9] = [["Dublin, Ireland", ["a"], "Dublin", null, "", "IE"], ["Haifa, Israel", ["b"], "Haifa", null, "", "IL"]];
    stubFetch({ "jobs/results": { body: googlePage([row]) } });
    const [j] = await complete(google("Israel"));
    expect(j.city).toBe("Haifa");
    expect(j.country).toBe("IL");
  });

  it("throws on an HTTP error for the first page", async () => {
    stubFetch({ "jobs/results": { status: 503, body: "" } });
    await expect(google("Israel")).rejects.toThrow(/HTTP 503/);
  });

  it("returns nothing when the page has no data blob", async () => {
    stubFetch({ "jobs/results": { body: "<html>no data</html>" } });
    expect(await complete(google("Israel"))).toEqual([]);
  });
});

// ---------------------------------------------------------------- Apple
function applePage(results: object[], total = results.length) {
  const payload = { loaderData: { search: { searchResults: results, totalRecords: total } } };
  // The page embeds JSON.parse("<escaped JS string>").
  return `<html><script>window.__staticRouterHydrationData = JSON.parse(${JSON.stringify(JSON.stringify(payload))});</script></html>`;
}

describe("apple adapter", () => {
  it("parses hydration data and builds public job URLs", async () => {
    stubFetch({ "jobs.apple.com": { body: applePage([{ id: "200687696-0881", positionId: "200687696", postingTitle: "Wireless SoC Engineer", jobSummary: "Design SoCs", locations: [{ name: "Herzliya" }], postDateInGMT: "2026-10-07T00:00:00.000Z", transformedPostingTitle: "wireless-soc-engineer", homeOffice: false }]) } });
    const out = await complete(apple("israel-ISR"));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ sourceJobId: "200687696-0881", title: "Wireless SoC Engineer", company: "Apple", city: "Herzliya", country: "Israel", description: "Design SoCs" });
    expect(out[0].applyUrl).toBe("https://jobs.apple.com/en-il/details/200687696/wireless-soc-engineer");
    expect(out[0].postedAt?.toISOString()).toBe("2026-10-07T00:00:00.000Z");
  });

  it("blanks the city for country-level postings and flags home office", async () => {
    stubFetch({ "jobs.apple.com": { body: applePage([{ id: "1", positionId: "1", postingTitle: "X", locations: [{ name: "Israel" }], homeOffice: true }]) } });
    const [j] = await complete(apple("israel-ISR"));
    expect(j.city).toBe("Remote");
    expect(j.country).toBe("Israel");
  });

  it("paginates until totalRecords is reached", async () => {
    const page = (n: number) => applePage(Array.from({ length: 20 }, (_, i) => ({ id: `p${n}-${i}`, positionId: `${n}${i}`, postingTitle: `Job ${n}-${i}`, locations: [{ name: "Haifa" }] })), 40);
    const { calls } = stubFetch({ "page=1": { body: page(1) }, "page=2": { body: page(2) } });
    const out = await complete(apple("israel-ISR"));
    expect(out).toHaveLength(40);
    expect(calls).toHaveLength(2);
  });
});

// ---------------------------------------------------------------- HTML board
const LISTING = `<html><body>
  <div class="inner font_s"><h3 class="title_job"><a href="/jobs/jobpage?positionId=1">Full Stack Developer</a></h3><div class="desc">Node + React</div></div>
  <div class="inner font_s"><h3 class="title_job"><a href="/jobs/jobpage?positionId=2">מהנדס/ת תוכנה</a></h3><div class="desc">C++</div></div>
  <div class="inner font_s"><h3 class="title_job"><a href="/jobs/jobpage?positionId=1">Full Stack Developer (dup)</a></h3></div>
</body></html>`;

describe("html adapter", () => {
  it("extracts items, resolves relative links and dedups by URL", async () => {
    stubFetch({ "/list": { body: LISTING } });
    const out = await html("https://agency.example/list", JSON.stringify({ item: "div.inner.font_s", title: "h3.title_job a", link: "h3.title_job a", desc: ".desc", company: "Agency", country: "Israel" }));
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ title: "Full Stack Developer", company: "Agency", country: "Israel", description: "Node + React" });
    expect(out[0].applyUrl).toBe("https://agency.example/jobs/jobpage?positionId=1");
    expect(out[0].sourceJobId).toBe(out[0].applyUrl);
    expect(out[1].title).toBe("מהנדס/ת תוכנה");
  });

  it("enriches from detail pages and reads JSON-wrapped HTML (admin-ajax)", async () => {
    const wrapped = { success: true, data: { html: `<button class="jobs-post"><div class="job-name">חשמלאי/ת</div><a href="/?job=x">פרטים</a><div class="hidden-content">תיאור</div></button>` } };
    stubFetch({ "admin-ajax.php": { body: wrapped }, "/?job=x": { body: `<html><div class="full">Full description here</div></html>` } });
    const out = await html("https://careers.example/wp-admin/admin-ajax.php?action=get_job_posts", JSON.stringify({ jsonHtmlKey: "data", item: "button.jobs-post", title: ".job-name", link: "a[href*='?job=']", desc: ".hidden-content", detail: { desc: ".full" }, company: "Mekorot" }));
    expect(out).toHaveLength(1);
    expect(out[0].title).toBe("חשמלאי/ת");
    expect(out[0].description).toBe("Full description here"); // detail overrides listing
  });

  it("falls back to the renderer when the board answers 403 to our egress", async () => {
    process.env.PUPPETEER_SERVER_URL = "https://renderer.example";
    const { calls } = stubFetch({ "/list": { status: 403, body: "blocked" }, "renderer.example/api/fetch-html": { body: { status: 200, finalUrl: "https://agency.example/list", html: LISTING } } });
    const out = await html("https://agency.example/list", JSON.stringify({ item: "div.inner.font_s", title: "h3.title_job a", link: "h3.title_job a", desc: ".desc", company: "Agency", country: "Israel" }));
    expect(out).toHaveLength(2);
    expect(calls.some((u) => u.includes("/api/fetch-html?url=https%3A%2F%2Fagency.example%2Flist"))).toBe(true);
    // The run's renderer budget was charged for that fetch.
    expect(rendererBudgetLeftMs()).toBeLessThanOrEqual(RENDERER_RUN_BUDGET_MS);
    // Budget spent (a chunk full of blocked boards): the fallback is skipped and the 403 stands, without a call to the renderer.
    resetRendererBudget(0);
    const second = stubFetch({ "/list": { status: 403, body: "blocked" }, "renderer.example/api/fetch-html": { body: { status: 200, html: LISTING } } });
    await expect(html("https://agency.example/list", JSON.stringify({ item: "div.inner.font_s", title: "h3.title_job a", link: "h3.title_job a", company: "Agency" }))).rejects.toThrow(/HTTP 403/);
    expect(second.calls.some((u) => u.includes("/api/fetch-html"))).toBe(false);
    resetRendererBudget();
    delete process.env.PUPPETEER_SERVER_URL;
    // Without a renderer the 403 is still an error.
    stubFetch({ "/list": { status: 403, body: "blocked" } });
    await expect(html("https://agency.example/list", JSON.stringify({ item: "div.inner.font_s", title: "h3.title_job a", link: "h3.title_job a", company: "Agency" }))).rejects.toThrow(/HTTP 403/);
  });

  it("fails loudly on a bad or missing config", async () => {
    stubFetch({});
    await expect(html("https://x.example", undefined)).rejects.toThrow(/config/);
    await expect(html("https://x.example", "{not json")).rejects.toThrow(/JSON/);
    await expect(html("https://x.example", JSON.stringify({}))).rejects.toThrow(/item/);
  });

  it("throws when the listing returns an error status", async () => {
    stubFetch({ "/list": { status: 500, body: "" } });
    await expect(html("https://agency.example/list", JSON.stringify({ item: "div" }))).rejects.toThrow(/HTTP 500/);
  });
});

// ---------------------------------------------------------------- Comeet & Greenhouse
describe("comeet adapter", () => {
  it("requires a token and maps experience_level into seniority", async () => {
    await expect(comeet("06.004", undefined)).rejects.toThrow(/token/);
    stubFetch({ "careers-api": { body: [{ uid: "p1", name: "Junior QA", location: { city: "Tel Aviv", country: "IL" }, experience_level: "Entry-level", details: [{ name: "Description", value: "<p>Test things</p>" }], url_comeet_hosted_page: "https://www.comeet.com/jobs/x/p1" }, { uid: "p2", name: "Remote Dev", location: { is_remote: true }, experience_level: "Senior" }] } });
    const out = await comeet("06.004", "TOKEN");
    expect(out).toHaveLength(2);
    // Section names are kept as headings so the text stays structured.
    expect(out[0]).toMatchObject({ sourceJobId: "p1", title: "Junior QA", city: "Tel Aviv", country: "IL", seniority: ["Entry-level"], description: "Description\nTest things" });
    expect(out[1]).toMatchObject({ city: "Remote", country: "Remote", seniority: ["Senior"] });
  });
});

describe("greenhouse adapter", () => {
  it("maps the boards API and splits location into city/country", async () => {
    stubFetch({ "boards-api.greenhouse.io": { body: { jobs: [{ id: 42, title: "Backend Engineer", location: { name: "Tel Aviv, Israel" }, content: "&lt;p&gt;Go &amp; Postgres&lt;/p&gt;", absolute_url: "https://boards.greenhouse.io/acme/jobs/42", first_published: "2026-10-01T00:00:00Z" }] } } });
    const [j] = await greenhouse("acme");
    expect(j).toMatchObject({ sourceJobId: "42", title: "Backend Engineer", city: "Tel Aviv", country: "Israel", description: "Go & Postgres", company: "acme" });
    expect(j.postedAt).toBeInstanceOf(Date);
  });

  it("propagates HTTP failures", async () => {
    stubFetch({ "boards-api.greenhouse.io": { status: 404, body: "" } });
    await expect(greenhouse("gone")).rejects.toThrow(/HTTP 404/);
  });
});

describe("workable adapter", () => {
  it("lists the account's jobs and fills descriptions from the detail endpoint", async () => {
    const { workable } = await import("@/app/lib/scout/adapters/workable");
    const fn = vi.fn(async (url: string) => {
      if (url === "https://apply.workable.com/api/v1/widget/accounts/tomax") return new Response(JSON.stringify({ name: "Tomax Think Academy", jobs: [{ title: "Frontend Developer", shortcode: "ABC123", url: "https://apply.workable.com/j/ABC123", application_url: "https://apply.workable.com/j/ABC123/apply", published_on: "2026-03-29", country: "Israel", city: "Kfar Monash", experience: "Entry level" }, { title: "Sales Lead", shortcode: "DEF456", url: "https://apply.workable.com/j/DEF456", country: "Israel", city: "Tel Aviv" }] }), { status: 200 });
      if (url === "https://apply.workable.com/api/v1/widget/accounts/tomax/jobs/ABC123") return new Response(JSON.stringify({ description: "<p>Build the <b>React</b> front.</p>", requirements: "<ul><li>2 years React</li></ul>" }), { status: 200 });
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fn);
    const jobs = await workable("tomax");
    expect(jobs).toHaveLength(2);
    expect(jobs[0]).toMatchObject({ sourceJobId: "ABC123", title: "Frontend Developer", company: "Tomax Think Academy", city: "Kfar Monash", country: "Israel", applyUrl: "https://apply.workable.com/j/ABC123/apply", seniority: ["Entry level"] });
    expect(jobs[0].description).toMatch(/Build the React front/);
    expect(jobs[0].description).toMatch(/Requirements[\s\S]*2 years React/);
    expect(jobs[0].postedAt?.toISOString().slice(0, 10)).toBe("2026-03-29");
    expect(jobs[1].description).toBe(""); // detail 404 → listing data kept
    await expect(workable("nope")).rejects.toThrow(/HTTP 404/);
    vi.unstubAllGlobals();
  });
});

describe("eightfold adapter", () => {
  it("pages the Israel search until the count is reached and fills descriptions from the detail endpoint", async () => {
    const { eightfold, eightfoldCity } = await import("@/app/lib/scout/adapters/eightfold");
    expect(eightfoldCity(["Israel, Multiple Locations, Multiple Locations", "Israel, Tel Aviv, Herzliya"])).toBe("Herzliya");
    expect(eightfoldCity("Israel, Tel Aviv, Tel Aviv")).toBe("Tel Aviv");
    expect(eightfoldCity([])).toBe("");
    const pos = (id: number, name: string) => ({ id, displayJobId: String(id), name, locations: ["Israel, Tel Aviv, Herzliya"], postedTs: 1789732215, department: "Software Engineering", positionUrl: `/careers/job/${id}` });
    const { calls } = stubFetch({
      "api/pcsx/search": (url) => {
        const start = Number(new URL(url).searchParams.get("start"));
        if (start === 0) return { body: { data: { count: 12, positions: Array.from({ length: 10 }, (_, i) => pos(100 + i, `Engineer ${i}`)) } } };
        if (start === 10) return { body: { data: { count: 12, positions: [pos(200, "AI Engineer"), pos(201, "Data Scientist")] } } };
        return { body: "<!DOCTYPE html>", status: 200 }; // past the end the site answers with HTML
      },
      "api/apply/v2/jobs/200": { body: { id: 200, job_description: "<b>Overview</b><p>Build <i>AI</i> systems.</p>" } },
    });
    const out = await complete(eightfold("apply.careers.microsoft.com", "microsoft.com"));
    expect(out).toHaveLength(12);
    expect(calls.filter((c) => c.includes("api/pcsx/search"))).toHaveLength(2); // stopped at the count, no third page
    expect(calls[0]).toContain("https://apply.careers.microsoft.com/api/pcsx/search?domain=microsoft.com&query=&location=Israel&start=0&num=10");
    const ai = out.find((p) => p.sourceJobId === "200")!;
    expect(ai).toMatchObject({ title: "AI Engineer", company: "Microsoft", city: "Herzliya", country: "Israel", applyUrl: "https://apply.careers.microsoft.com/careers/job/200" });
    expect(ai.description).toMatch(/Overview[\s\S]*Build AI systems/);
    expect(ai.postedAt?.toISOString().slice(0, 10)).toBe("2026-09-18");
    expect(out.find((p) => p.sourceJobId === "201")!.description).toBe(""); // detail 404 → listing data kept
  });

  it("backs off and retries when the site rate-limits a burst", async () => {
    vi.useFakeTimers();
    const { eightfold } = await import("@/app/lib/scout/adapters/eightfold");
    let listCalls = 0;
    const { calls } = stubFetch({
      "api/pcsx/search": () => (++listCalls === 1 ? { status: 429, body: { message: "slow down" } } : { body: { data: { count: 1, positions: [{ id: 7, name: "Engineer", locations: ["Israel, Tel Aviv, Tel Aviv"] }] } } }),
      "api/apply/v2/jobs/7": { body: { job_description: "<p>Hi</p>" } },
    });
    const pending = eightfold("apply.careers.microsoft.com", "microsoft.com");
    await vi.runAllTimersAsync();
    const out = await complete(pending);
    expect(out).toHaveLength(1);
    expect(calls.filter((c) => c.includes("api/pcsx/search"))).toHaveLength(2); // 429, then the retry
    vi.useRealTimers();
  });
});

// ---------------------------------------------------------------- partial lists (AdapterResult contract)
describe("paginating adapters: partial lists are returned, not thrown", () => {
  it("google: a later page failing returns what was read, marked incomplete; the cap is incomplete too", async () => {
    const full = (p: number) => googlePage(Array.from({ length: 20 }, (_, i) => googleRow(`1${String(p).padStart(3, "0")}${String(i).padStart(14, "0")}`, `Job ${p}-${i}`)));
    stubFetch({ "page=1": { body: full(1) }, "page=2": { status: 503, body: "" } });
    const r = toPartialPostings(await google("Israel"));
    expect(r.complete).toBe(false);
    expect(r.postings).toHaveLength(20);
    expect(r.reason).toMatch(/page 2 failed/);

    stubFetch({ "jobs/results": (url) => ({ body: full(Number(new URL(url).searchParams.get("page"))) }) });
    const capped = toPartialPostings(await google("Israel"));
    expect(capped.complete).toBe(false);
    expect(capped.postings.length).toBe(15 * 20);
    expect(capped.reason).toMatch(/cap/);
  });

  it("apple: an empty page short of totalRecords is partial; a couple short (dedupe) is still complete", async () => {
    const rows = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ id: `a${from + i}`, positionId: `${from + i}`, postingTitle: `Job ${from + i}`, locations: [{ name: "Haifa" }] }));
    stubFetch({ "page=1": { body: applePage(rows(20), 100) }, "page=2": { body: applePage([], 100) } });
    const r = toPartialPostings(await apple("israel-ISR"));
    expect(r.complete).toBe(false);
    expect(r.postings).toHaveLength(20);
    expect(r.reason).toMatch(/20 of 100/);

    // 21 reported, page 2 repeats one id → 20 unique: within the dedupe tolerance.
    stubFetch({ "page=1": { body: applePage(rows(20), 21) }, "page=2": { body: applePage(rows(1, 19), 21) } });
    expect(await complete(apple("israel-ISR"))).toHaveLength(20);

    // A later page failing is partial, the first page failing still throws.
    stubFetch({ "page=1": { body: applePage(rows(20), 40) }, "page=2": { status: 500, body: "" } });
    expect(toPartialPostings(await apple("israel-ISR")).complete).toBe(false);
    stubFetch({ "page=1": { status: 500, body: "" } });
    await expect(apple("israel-ISR")).rejects.toThrow(/HTTP 500/);
  });

  it("eightfold: an empty page before the reported count is partial", async () => {
    const { eightfold } = await import("@/app/lib/scout/adapters/eightfold");
    stubFetch({
      "api/pcsx/search": (url) => {
        const start = Number(new URL(url).searchParams.get("start"));
        if (start === 0) return { body: { data: { count: 30, positions: Array.from({ length: 10 }, (_, i) => ({ id: 300 + i, name: `E${i}` })) } } };
        return { body: { data: { count: 30, positions: [] } } };
      },
    });
    const r = toPartialPostings(await eightfold("apply.careers.microsoft.com", "microsoft.com"));
    expect(r.complete).toBe(false);
    expect(r.postings).toHaveLength(10);
    expect(r.reason).toMatch(/10 of 30/);
  });

  it("amazon: missing `hits` never yields Infinity; a short list vs hits is partial; a later failed page is partial", async () => {
    const { amazon } = await import("@/app/lib/scout/adapters/amazon");
    const job = (i: number) => ({ title: `A${i}`, job_path: `/en/jobs/${1000 + i}/x`, city: "Tel Aviv" });
    stubFetch({ "search.json": { body: { jobs: [job(1), job(2)] } } }); // no hits, short page
    expect(await complete(amazon(""))).toHaveLength(2);

    stubFetch({ "search.json": { body: { hits: 5, jobs: [job(1), job(2)] } } });
    const short = toPartialPostings(await amazon(""));
    expect(short.complete).toBe(false);
    expect(short.reason).toMatch(/2 of 5/);
    expect(short.reason).not.toMatch(/Infinity/);

    stubFetch({ "search.json": (url) => (url.includes("offset=0") ? { body: { jobs: Array.from({ length: 100 }, (_, i) => job(i)) } } : { status: 502, body: "" }) });
    const later = toPartialPostings(await amazon(""));
    expect(later.complete).toBe(false);
    expect(later.postings).toHaveLength(100);
    expect(later.reason).not.toMatch(/Infinity/);
  });

  it("smartrecruiters: lists the whole board but fetches details only for Israel/remote postings", async () => {
    const { smartrecruiters } = await import("@/app/lib/scout/adapters/smartrecruiters");
    const content = [
      { id: "il1", name: "Engineer TLV", location: { city: "Tel Aviv", country: "il" } },
      { id: "us1", name: "Engineer NYC", location: { city: "New York", country: "us" } },
      { id: "rm1", name: "Remote Dev", location: { city: "Remote", country: "", remote: true } },
    ];
    const { calls } = stubFetch({
      "postings?limit": { body: { totalFound: 3, content } },
      "postings/il1": { body: { jobAd: { sections: { jobDescription: { text: "<p>Build</p>" } } } } },
      "postings/rm1": { body: { jobAd: { sections: { jobDescription: { text: "<p>Remote</p>" } } } } },
    });
    const out = await complete(smartrecruiters("acme"));
    expect(out.map((p) => p.sourceJobId)).toEqual(["il1", "us1", "rm1"]); // full list → honest reconciliation
    expect(calls.some((c) => c.includes("postings/us1"))).toBe(false); // no detail call for a posting we drop
    expect(out.find((p) => p.sourceJobId === "il1")!.description).toBe("Build");
    expect(out.find((p) => p.sourceJobId === "rm1")!.description).toBe("Remote");
  });

  it("workday: a multi-location hit is kept when its detail lists Israel, dropped when it does not", async () => {
    const { workday } = await import("@/app/lib/scout/adapters/workday");
    stubFetch({
      "/jobs": {
        body: {
          total: 3,
          jobPostings: [
            { title: "Sure", externalPath: "/job/Israel-Tel-Aviv/Sure_JR1", locationsText: "Israel, Tel Aviv" },
            { title: "Maybe", externalPath: "/job/Santa-Clara/Maybe_JR2", locationsText: "3 Locations" },
            { title: "Nope", externalPath: "/job/Austin/Nope_JR3", locationsText: "2 Locations" },
          ],
        },
      },
      "/job/Israel-Tel-Aviv/Sure_JR1": { body: { jobPostingInfo: { title: "Sure", location: "Israel, Tel Aviv", jobDescription: "<p>a</p>" } } },
      "/job/Santa-Clara/Maybe_JR2": { body: { jobPostingInfo: { title: "Maybe", location: "US, CA, Santa Clara", additionalLocations: ["Israel, Yokneam", "Taiwan, Taipei"], jobDescription: "<p>b</p>" } } },
      "/job/Austin/Nope_JR3": { body: { jobPostingInfo: { title: "Nope", location: "US, TX, Austin", additionalLocations: ["Germany, Munich"], jobDescription: "<p>c</p>" } } },
    });
    const r = toPartialPostings(await workday("acme.wd5.myworkdayjobs.com", "acme/Careers"));
    expect(r.complete).toBe(true);
    expect(r.postings.map((p) => [p.sourceJobId, p.city])).toEqual([["JR1", "Tel Aviv"], ["JR2", "Yokneam"]]);
  });

  it("workday: pages past the first carry no total, and the walk still continues to the end", async () => {
    const { workday } = await import("@/app/lib/scout/adapters/workday");
    const page = (offset: number) => Array.from({ length: offset < 40 ? 20 : 5 }, (_, i) => ({ title: `W${offset + i}`, externalPath: `/job/Israel-Tel-Aviv/W_JR${offset + i}`, locationsText: "Israel, Tel Aviv" }));
    stubFetch({
      "/jobs": (url, init) => {
        const offset = JSON.parse(String(init?.body || "{}")).offset || 0;
        return { body: offset === 0 ? { total: 45, jobPostings: page(0) } : { jobPostings: page(offset) } }; // no `total` after page 1, like Workday
      },
      "/job/": { body: { jobPostingInfo: { title: "W", location: "Israel, Tel Aviv", jobDescription: "<p>x</p>" } } },
    });
    const r = toPartialPostings(await workday("acme.wd5.myworkdayjobs.com", "acme/Careers"));
    expect(r.complete).toBe(true);
    expect(r.postings).toHaveLength(45);
  });

  it("lever: an \"eu:\" handle reads the EU-hosted API (Mobileye) and the company keeps the bare handle", async () => {
    const { lever } = await import("@/app/lib/scout/adapters/lever");
    const { calls } = stubFetch({
      "api.eu.lever.co/v0/postings/mobileye": { body: [{ id: "e30", text: "Backend Dev", categories: { location: "Jerusalem, Israel" }, descriptionPlain: "x", hostedUrl: "https://jobs.eu.lever.co/mobileye/e30", createdAt: 1700000000000 }] },
    });
    const out = await lever("eu:mobileye");
    expect(calls[0]).toBe("https://api.eu.lever.co/v0/postings/mobileye?mode=json");
    expect(out.map((p) => [p.sourceJobId, p.company, p.city, p.country])).toEqual([["e30", "mobileye", "Jerusalem", "Israel"]]);
  });

  it("elbit: the whole board comes from one JSON file; areas map to Hebrew regions, HTML is unescaped", async () => {
    const { elbit } = await import("@/app/lib/scout/adapters/elbit");
    stubFetch({
      "/cron/jobs.json": { body: [
        { jobId: 21187, jobTitle: "Board Design Engineer", status: 1, area: "North", locationAddress: null, description: "&lt;p&gt;Join our &lt;b&gt;Yokneam&lt;/b&gt; site&lt;/p&gt;", requirements: "&lt;p&gt;BSc&lt;/p&gt;", skills: "", openDate: "2026-11-03T09:16:00", employerName: "כלי טיס" },
        { jobId: 21188, jobTitle: "Closed", status: 0, area: "South", description: "x" },
      ] },
    });
    const out = await elbit("https://elbitsystemscareer.com");
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ sourceJobId: "21187", title: "Board Design Engineer", city: "צפון", country: "Israel", applyUrl: "https://elbitsystemscareer.com/job?id=21187" });
    expect(out[0].description).toContain("Join our Yokneam site");
    expect(out[0].description).toContain("Requirements");
    expect(out[0].postedAt?.toISOString().slice(0, 10)).toBe("2026-11-03");
  });

  it("checkpoint: page 1 from the server-rendered page, the rest from the Next.js data route with the page's build id", async () => {
    const { checkpoint } = await import("@/app/lib/scout/adapters/checkpoint");
    const job = (id: string, title: string) => ({ id, title, department: "R&D", city: "Tel Aviv-Yafo", country: "Israel", seniority: "Entry Level", responsibility: "<p>Build</p>", description: "<p>Need</p>", information: "" });
    const { calls } = stubFetch({
      "/jobs?country=Israel": { body: `<html><script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ buildId: "B1", props: { pageProps: { result: { numberOfMatches: 12, numberOfPages: 2, jobPostingsList: [job("1", "AI Engineer")] } } } })}</script></html>` },
      "/_next/data/B1/jobs.json?country=Israel&page=2": { body: { pageProps: { result: { jobPostingsList: [job("2", "Backend Developer")] } } } },
    });
    const r = toPartialPostings(await checkpoint("Israel"));
    expect(r.complete).toBe(true);
    expect(r.postings.map((p) => [p.sourceJobId, p.title, p.city, p.country, p.applyUrl])).toEqual([
      ["1", "AI Engineer", "Tel Aviv-Yafo", "Israel", "https://careers.checkpoint.com/jobs/1/ai-engineer"],
      ["2", "Backend Developer", "Tel Aviv-Yafo", "Israel", "https://careers.checkpoint.com/jobs/2/backend-developer"],
    ]);
    expect(r.postings[0].seniority).toEqual(["Entry Level"]);
    expect(calls.filter((c) => c.includes("_next/data"))).toHaveLength(1);
  });

  it("jsonlist: a headless-CMS feed (Moveo/Payload) maps by dotted paths, flattens rich text, fills the link template", async () => {
    const { jsonlist } = await import("@/app/lib/scout/adapters/jsonlist");
    stubFetch({
      "/api/jobs": { body: { docs: [
        { id: 1, title: "Full-Stack Web Developer ", slug: "full-stack-web-developer", location: "Tel Aviv", summary: "<p>Ship apps</p>", requirements: [{ id: "x", lead: "Technical Proficiency", text: "Strong JS" }], createdAt: "2026-10-01T00:00:00.000Z", _status: "published" },
        { id: 2, title: "Draft", slug: "draft", location: "Tel Aviv", _status: "draft" },
      ] } },
    });
    const out = await jsonlist("https://www.moveo.group/api/jobs?limit=100", JSON.stringify({ items: "docs", location: "location", description: ["summary", "requirements"], link: "https://www.moveo.group/careers#{slug}", postedAt: "createdAt", company: "Moveo", status: { field: "_status", value: "published" } }));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ sourceJobId: "1", title: "Full-Stack Web Developer", city: "Tel Aviv", country: "Israel", company: "Moveo", applyUrl: "https://www.moveo.group/careers#full-stack-web-developer" });
    expect(out[0].description).toContain("Ship apps");
    expect(out[0].description).toContain("Technical Proficiency: Strong JS");
    expect(out[0].postedAt?.toISOString()).toBe("2026-10-01T00:00:00.000Z");
  });

  it("jsonlist: a board embedded as JSON inside an HTML page (hms.co.il), with a property list flattened and region codes mapped", async () => {
    const { jsonlist } = await import("@/app/lib/scout/adapters/jsonlist");
    const board = { SearchEngineResult: { Results: [
      { JobTitle: "מפתח/ת אוטומציה לארגון ממשלתי", JobId: 5849, Description: "<p>פיתוח אוטומציה ב־Playwright</p>", Requirements: "<ul><li>ניסיון ב־Playwright</li></ul>", ExtendedProperties: [{ PropertyName: "JobRegion", Value: "2" }, { PropertyName: "Hybrid", Value: "true" }] },
      { JobTitle: "", JobId: 1, Description: "", Requirements: "", ExtendedProperties: [] },
    ] } };
    stubFetch({ "hms.co.il/jobs": { body: `<html><body><div id="jobs"><div><div><pre>${JSON.stringify(board).replace(/</g, "&lt;")}</pre></div></div></div></body></html>` } });
    const out = await jsonlist("https://hms.co.il/jobs/", JSON.stringify({ htmlSelector: "#jobs pre", items: "SearchEngineResult.Results", id: "JobId", title: "JobTitle", pairs: { field: "ExtendedProperties", name: "PropertyName", value: "Value", into: "props" }, location: "props.JobRegion", locationMap: { "1": "גוש דן", "2": "ירושלים והסביבה" }, country: "Israel", description: ["Description", "Requirements"], link: "https://hms.co.il/jobs/?search=JB-{JobId}", company: "hms" }));
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ sourceJobId: "5849", title: "מפתח/ת אוטומציה לארגון ממשלתי", company: "hms", country: "Israel", applyUrl: "https://hms.co.il/jobs/?search=JB-5849" });
    expect(out[0].city).toBe("ירושלים והסביבה");
    expect(out[0].description).toContain("Playwright");
    // A page without the element, or with something that is not JSON, is an error (not an empty board that would retire every posting).
    stubFetch({ "hms.co.il/jobs": { body: "<html><body>maintenance</body></html>" } });
    await expect(jsonlist("https://hms.co.il/jobs/", JSON.stringify({ htmlSelector: "#jobs pre", link: "x" }))).rejects.toThrow(/nothing under/);
  });

  it("html: link \"self\" takes the card's own href, link \"page\" keys a job to the listing URL plus its title", async () => {
    const { html } = await import("@/app/lib/scout/adapters/html");
    stubFetch({
      "robo.example/careers": { body: `<div class="grid"><a class="role-card" href="/careers/dev-1"><h3>Robotics Dev</h3><span>Full-time</span></a><a class="role-card" href="/careers/ops-2"><h3>Ops</h3></a></div>` },
      "giv.example/careers": { body: `<div class="text-wraper"><div><h3>Full Stack Developer</h3><p>C#, .NET</p></div></div>` },
    });
    const robo = await html("https://robo.example/careers", JSON.stringify({ item: "a.role-card", link: "self", title: "h3", maxDetail: 0 }));
    expect(robo.map((p) => [p.title, p.applyUrl])).toEqual([["Robotics Dev", "https://robo.example/careers/dev-1"], ["Ops", "https://robo.example/careers/ops-2"]]);
    const giv = await html("https://giv.example/careers", JSON.stringify({ item: ".text-wraper > div", link: "page", title: "h3", desc: "p", maxDetail: 0 }));
    expect(giv.map((p) => [p.title, p.applyUrl, p.description])).toEqual([["Full Stack Developer", "https://giv.example/careers#full-stack-developer", "C#, .NET"]]);
  });

  it("workday: city-only locations (Marvell style) count as Israel through the location rules", async () => {
    const { workday } = await import("@/app/lib/scout/adapters/workday");
    stubFetch({
      "/jobs": { body: { total: 3, jobPostings: [
        { title: "A", externalPath: "/job/Yokneam/A_2603477", locationsText: "Yokneam" },
        { title: "B", externalPath: "/job/IL---Petah-Tikva/B_2604490", locationsText: "IL - Petah Tikva" },
        { title: "C", externalPath: "/job/Munich/C_2604491", locationsText: "Munich" },
      ] } },
      "/job/Yokneam/A_2603477": { body: { jobPostingInfo: { title: "A", location: "Yokneam", jobDescription: "a" } } },
      "/job/IL---Petah-Tikva/B_2604490": { body: { jobPostingInfo: { title: "B", location: "IL - Petah Tikva", jobDescription: "b" } } },
      "/job/Munich/C_2604491": { body: { jobPostingInfo: { title: "C", location: "Munich", jobDescription: "c" } } },
    });
    const r = toPartialPostings(await workday("marvell.wd1.myworkdayjobs.com", "marvell/MarvellCareers"));
    expect(r.postings.map((p) => [p.sourceJobId, p.city, p.country])).toEqual([["2603477", "Yokneam", "Israel"], ["2604490", "Petah Tikva", "Israel"]]);
  });

  it("workday: postings the catalogue already holds are listed without a detail call", async () => {
    const { workday } = await import("@/app/lib/scout/adapters/workday");
    const { calls } = stubFetch({
      "/jobs": { body: { total: 2, jobPostings: [{ title: "Old", externalPath: "/job/Israel-Tel-Aviv/Old_JR1", locationsText: "Israel, Tel Aviv" }, { title: "New", externalPath: "/job/Israel-Yokneam/New_JR2", locationsText: "Israel, Yokneam" }] } },
      "/job/": { body: { jobPostingInfo: { title: "New", location: "Israel, Yokneam", jobDescription: "<p>fresh</p>" } } },
    });
    const r = toPartialPostings(await workday("acme.wd5.myworkdayjobs.com", "acme/Careers", { knownIds: new Set(["JR1"]) }));
    expect(r.complete).toBe(true);
    expect(r.postings.map((p) => [p.sourceJobId, p.city, p.description])).toEqual([["JR1", "Tel Aviv", ""], ["JR2", "Yokneam", "fresh"]]);
    expect(calls.filter((c) => c.includes("/job/"))).toHaveLength(1); // only the new one was fetched
  });

  it("workday: a cap or a later failed page never throws", async () => {
    const { workday } = await import("@/app/lib/scout/adapters/workday");
    const post = (i: number) => ({ title: `W${i}`, externalPath: `/job/Israel-Tel-Aviv/W_${i}_JR${1000 + i}`, locationsText: "Israel, Tel Aviv" });
    stubFetch({
      "/jobs": (url) => ({ body: { total: 1000, jobPostings: Array.from({ length: 20 }, (_, i) => post(i)) } }),
      "/job/": { body: { jobPostingInfo: { title: "W", location: "Tel Aviv, Israel", jobDescription: "<p>x</p>" } } },
    });
    const r = toPartialPostings(await workday("acme.wd5.myworkdayjobs.com", "acme/Careers"));
    expect(r.complete).toBe(false);
    expect(r.postings.length).toBeGreaterThan(0);
  });
});

// ---------------------------------------------------------------- fetch helpers
describe("fetchJson / fetchText", () => {
  it("keep the timeout armed until the body is read (a stalled body times out)", async () => {
    vi.useRealTimers();
    const { fetchJson, fetchText } = await import("@/app/lib/scout/types");
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: true, status: 200, json: () => new Promise(() => {}), text: () => new Promise(() => {}) }) as any));
    await expect(fetchJson("https://slow.example/a", {}, 50)).rejects.toThrow(/timed out/);
    await expect(fetchText("https://slow.example/b", {}, 50)).rejects.toThrow(/timed out/);
  });

  it("return the status without reading the body on a non-2xx", async () => {
    const { fetchJson } = await import("@/app/lib/scout/types");
    stubFetch({ "x.example": { status: 404, body: "nope" } });
    expect(await fetchJson("https://x.example/")).toEqual({ ok: false, status: 404, data: null });
  });
});
