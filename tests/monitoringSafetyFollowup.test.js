"use strict";

jest.mock("../server/repositories/enterprise/auditEnterprise.repository", () => ({
  recordEvent: jest.fn().mockResolvedValue({ id: 1 }),
  isReady: jest.fn().mockResolvedValue(false),
  listEvents: jest.fn()
}));

jest.mock("../server/services/updates/robotsAccessPolicy", () => {
  const actual = jest.requireActual("../server/services/updates/robotsAccessPolicy");
  return {
    ...actual,
    evaluateRobotsAccessPolicy: jest.fn(async () => ({
      allowed: true,
      reason: "robots_allow",
      status: 200,
      robotsUrl: "https://upsc.gov.in/robots.txt",
      crawlDelayMs: 0,
      failClosed: false
    }))
  };
});

const axios = require("axios");
const dns = require("dns");
const { detectAccessChallenge } = require("../server/services/updates/monitoringChallengeDetection");
const {
  fetchWithSafeRedirects,
  MonitoringHttpSafetyError
} = require("../server/services/updates/monitoringHttpSafety");
const { axiosGetReadOnly, checkSite } = require("../server/services/updates/siteChecker");
const { verifyMonitoringSource } = require("../server/services/updates/monitoringSourceVerify");
const { getHardPolicyRestrictions } = require("../server/services/automationControlCenter.service");
const { clearRobotsPolicyCache } = require("../server/services/updates/robotsAccessPolicy");

const NOTICE_HTML = `<html><head><title>Latest Notifications</title></head><body>
  <a href="/login">Login</a>
  <a class="notice" href="/notice.pdf">Recruitment notice for assistant 2026</a>
</body></html>`;

const LOGIN_WALL_HTML = `<html><head><title>Login</title></head><body>
  <form><input type="password" name="password"></form>
</body></html>`;

const CHALLENGE_HTML = `<html><head><title>Just a moment...</title></head><body>
  <script src="/cdn-cgi/challenge-platform/scripts/jsd.js"></script>
  Checking your browser before accessing
</body></html>`;

function mockGet(data, headers = { "content-type": "text/html" }, status = 200) {
  jest.spyOn(axios, "get").mockResolvedValue({ status, headers, data });
}

describe("monitoring proxy and challenge safety", () => {
  const previousHttpsProxy = process.env.HTTPS_PROXY;
  const previousHttpsProxyLower = process.env.https_proxy;

  beforeEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
    jest.spyOn(dns.promises, "lookup").mockResolvedValue([{ address: "8.8.8.8", family: 4 }]);
    clearRobotsPolicyCache();
    delete process.env.HTTPS_PROXY;
    delete process.env.https_proxy;
    delete process.env.HTTP_PROXY;
    delete process.env.http_proxy;
    delete process.env.ALL_PROXY;
    delete process.env.all_proxy;
  });

  afterAll(() => {
    if (previousHttpsProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = previousHttpsProxy;
    if (previousHttpsProxyLower === undefined) delete process.env.https_proxy;
    else process.env.https_proxy = previousHttpsProxyLower;
  });

  test("monitoring GET sets proxy false so environment proxies are not used", async () => {
    process.env.HTTPS_PROXY = "http://127.0.0.1:9";
    process.env.ALL_PROXY = "http://127.0.0.1:9";
    mockGet("<html>ok</html>");
    await fetchWithSafeRedirects("https://ssc.gov.in/notices", { allowWhenAutomationDormant: true });
    expect(axios.get).toHaveBeenCalledWith(
      "https://ssc.gov.in/notices",
      expect.objectContaining({ method: "GET", maxRedirects: 0, proxy: false })
    );
  });

  test("a notice page that merely links to login is not a challenge", () => {
    expect(detectAccessChallenge({ status: 200, headers: { "content-type": "text/html" }, body: NOTICE_HTML })).toEqual({
      challenged: false,
      indicator: null
    });
  });

  test("a short password login page is a challenge", () => {
    expect(detectAccessChallenge({ status: 200, headers: { "content-type": "text/html" }, body: LOGIN_WALL_HTML }).challenged).toBe(true);
  });

  test("cf-mitigated and challenge HTML fail closed before content is accepted", async () => {
    mockGet(CHALLENGE_HTML, { "content-type": "text/html", "cf-mitigated": "challenge" });
    await expect(
      fetchWithSafeRedirects("https://ssc.gov.in/notices", { allowWhenAutomationDormant: true })
    ).rejects.toMatchObject({ name: "MonitoringHttpSafetyError", code: "ACCESS_CHALLENGE" });
  });

  test("verification does not treat a challenge page as activatable content", async () => {
    mockGet(LOGIN_WALL_HTML);
    const report = await verifyMonitoringSource({
      url: "https://example.com/jobs",
      selector: "a.notice",
      checkDuplicates: false
    });
    expect(report.safeToActivate).toBe(false);
    expect(report.qualityGrade).toBe("BLOCKED");
    expect(report.reasons.join(" ")).toMatch(/challenge/i);
    expect(report.preview).toBe("");
    expect(report.checks.relevantContent.status).not.toBe("PASS");
  });

  test("scheduled check does not record a challenge page as a content change", async () => {
    jest.spyOn(axios, "get").mockImplementation(async (url) => {
      if (String(url).includes("robots.txt")) {
        return { status: 200, headers: { "content-type": "text/plain" }, data: "User-agent: *\nAllow: /\n" };
      }
      return { status: 200, headers: { "content-type": "text/html" }, data: CHALLENGE_HTML };
    });
    const result = await checkSite(
      {
        id: 9,
        name: "UPSC",
        url: "https://upsc.gov.in/notices",
        selector: "a.notice",
        lastContent: "sig:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:old notice",
        active: 1
      },
      { allowWhenAutomationDormant: true }
    );
    expect(result.changed).not.toBe(true);
    expect(result.establishBaseline).not.toBe(true);
    expect(result.invalid).toBe(true);
    expect(result.reason).toBe("ACCESS_CHALLENGE");
    expect(result.shouldNotify).not.toBe(true);
  });

  test("checker requests the approved URL and refuses a different URL before the network", async () => {
    mockGet(NOTICE_HTML);
    const site = { id: 4, url: "https://upsc.gov.in/notices", active: 1, selector: "a.notice" };
    await axiosGetReadOnly("https://upsc.gov.in/notices", {}, { allowWhenAutomationDormant: true, boundSite: site });
    expect(axios.get).toHaveBeenCalledWith(
      "https://upsc.gov.in/notices",
      expect.objectContaining({ proxy: false })
    );
    axios.get.mockClear();
    await expect(
      axiosGetReadOnly("https://upsc.gov.in/notices/other-page", {}, { allowWhenAutomationDormant: true, boundSite: site })
    ).rejects.toBeInstanceOf(MonitoringHttpSafetyError);
    expect(axios.get).not.toHaveBeenCalled();
  });

  test("BOT CANNOT text matches the proxy and challenge enforcement", () => {
    const cannot = getHardPolicyRestrictions().botCannot;
    expect(cannot).toContain("Send monitoring requests through HTTP_PROXY, HTTPS_PROXY, or ALL_PROXY");
    expect(cannot).toContain("Accept a detected login wall or CAPTCHA challenge as a content update");
    expect(cannot).toContain("Crawl recursively");
    expect(cannot).not.toContain("Proxy rotation");
  });
});
