import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PROJECT_ROOT = path.resolve(new URL(".", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const PROFILE_DIR = path.join(PROJECT_ROOT, "chrome-profile");
const DEFAULT_PORT = 9231;
const TARGET_FUNCTION_CODES = ["0143", "2722", "2720", "2719", "A0NC"];
const SEARCH_URL =
  `https://we.51job.com/pc/search?keyword=&searchType=2&industry=&function=${TARGET_FUNCTION_CODES.join(
    "%2C",
  )}&jobArea=010000&jobArea2=&landmark=&metro=&salary=&workYear=&degree=&companyType=&companySize=&jobType=&issueDate=&sortType=0&pageNum=1`;
const TARGET_FUNCTIONS = [
  ["互联网技术", "后端开发", "架构师"],
  ["互联网技术", "测试", "测试开发"],
  ["互联网技术", "测试", "自动化测试"],
  ["互联网技术", "测试", "性能测试"],
  ["互联网技术", "人工智能", "大模型应用工程师"],
];
const TARGET_FUNCTION_LABELS = TARGET_FUNCTIONS.map((pathParts) => pathParts.at(-1));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function chromePath() {
  const candidates = [
    path.join(process.env.ProgramFiles || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env["ProgramFiles(x86)"] || "", "Google", "Chrome", "Application", "chrome.exe"),
    path.join(process.env.LOCALAPPDATA || "", "Google", "Chrome", "Application", "chrome.exe"),
  ];
  const chrome = candidates.find((candidate) => candidate && fs.existsSync(candidate));
  if (!chrome) {
    throw new Error(`Chrome not found. Tried: ${candidates.filter(Boolean).join(", ")}`);
  }
  return chrome;
}

async function cdpReady(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(3000) });
    return response.ok;
  } catch {
    return false;
  }
}

async function waitForCdp(port, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cdpReady(port)) return;
    await sleep(500);
  }
  throw new Error(`CDP not ready on port ${port}`);
}

async function pageTarget(port) {
  const tabs = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json());
  const pages = Array.isArray(tabs) ? tabs : tabs.value;
  return pages.find((tab) => tab.type === "page" && tab.url.includes("we.51job.com")) || pages.find((tab) => tab.type === "page");
}

class CdpClient {
  constructor(url) {
    this.url = url;
    this.seq = 0;
    this.pending = new Map();
    this.requests = [];
    this.ws = new WebSocket(url);
    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.method === "Network.requestWillBeSent") {
        const requestUrl = message.params?.request?.url || "";
        if (/search-pc|seo-job-list|job\.php|sync-search/i.test(requestUrl)) {
          this.requests.push({
            method: message.params.request.method,
            url: requestUrl,
            type: message.params.type,
          });
        }
      }
      if (message.id && this.pending.has(message.id)) {
        this.pending.get(message.id)(message);
        this.pending.delete(message.id);
      }
    };
  }

  async open() {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("CDP websocket open timeout")), 10000);
      this.ws.onopen = () => {
        clearTimeout(timer);
        resolve();
      };
      this.ws.onerror = reject;
    });
  }

  close() {
    this.ws.close();
  }

  call(method, params = {}, timeoutMs = 15000) {
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timeout`));
      }, timeoutMs);
      this.pending.set(id, (message) => {
        clearTimeout(timer);
        if (message.error) {
          reject(new Error(`CDP ${method} failed: ${JSON.stringify(message.error)}`));
        } else {
          resolve(message.result);
        }
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(fn, arg) {
    const expression = `(${fn.toString()})(${JSON.stringify(arg)})`;
    const result = await this.call("Runtime.evaluate", {
      expression,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`Page evaluation failed: ${JSON.stringify(result.exceptionDetails)}`);
    }
    return result.result.value;
  }
}

function urlHasTargetFilters(url) {
  const filters = readUrlFilters(url);
  return (
    filters.jobArea === "010000" &&
    filters.industry === "" &&
    filters.landmark === "" &&
    TARGET_FUNCTION_CODES.every((code) => filters.functionCodes.includes(code))
  );
}

function readUrlFilters(url) {
  try {
    const params = new URL(url).searchParams;
    const codes = (params.get("function") || "").split(",").filter(Boolean);
    return {
      jobArea: params.get("jobArea") || "",
      industry: params.get("industry") || "",
      landmark: params.get("landmark") || "",
      functionCodes: codes,
    };
  } catch {
    return {
      jobArea: "",
      industry: "",
      landmark: "",
      functionCodes: [],
    };
  }
}

async function launchChrome(port) {
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  for (const lockName of ["SingletonCookie", "SingletonLock", "SingletonSocket", "DevToolsActivePort"]) {
    fs.rmSync(path.join(PROFILE_DIR, lockName), { force: true });
  }

  const args = [
    `--user-data-dir=${PROFILE_DIR}`,
    `--remote-debugging-port=${port}`,
    "--remote-allow-origins=*",
    "--no-first-run",
    "--new-window",
    "--window-size=1440,1000",
    SEARCH_URL,
  ];
  const child = spawn(chromePath(), args, {
    detached: true,
    stdio: "ignore",
    windowsHide: false,
  });
  child.unref();
  await waitForCdp(port);
}

async function connect(port) {
  const target = await pageTarget(port);
  if (!target?.webSocketDebuggerUrl) {
    throw new Error(`No usable 51job page target on port ${port}`);
  }
  const client = new CdpClient(target.webSocketDebuggerUrl);
  await client.open();
  await client.call("Page.enable");
  await client.call("Runtime.enable");
  await client.call("Network.enable", { maxTotalBufferSize: 100000000, maxResourceBufferSize: 50000000 });
  return client;
}

async function waitForPageReady(client, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await client.evaluate(() => document.readyState === "complete" || document.readyState === "interactive");
    if (ready) return;
    await sleep(500);
  }
  throw new Error(`51job search page did not become ready within ${timeoutMs}ms`);
}

async function waitForFilteredSearch(client) {
  const deadline = Date.now() + 45000;
  while (Date.now() < deadline) {
    const page = await client.evaluate(() => {
      const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
      return {
        href: location.href,
        title: document.title,
        readyState: document.readyState,
        jobCount: document.querySelectorAll(".joblist-item").length,
        body: clean(document.body?.innerText || "").slice(0, 300),
      };
    });
    const lastSearch = [...client.requests].reverse().find((row) => row.url.includes("/api/job/search-pc"));
    if (urlHasTargetFilters(page.href) && lastSearch && urlHasTargetFilters(lastSearch.url)) {
      return { page, lastSearch };
    }
    await sleep(500);
  }
  const lastSearch = [...client.requests].reverse().find((row) => row.url.includes("/api/job/search-pc"));
  throw new Error(
    `filtered search did not load: page=${JSON.stringify(await client.evaluate(() => ({ href: location.href, title: document.title })))} lastSearch=${
      lastSearch?.url || ""
    }`,
  );
}

async function navigateToFilteredSearch(client) {
  await client.call("Page.navigate", { url: SEARCH_URL }, 15000);
  await waitForPageReady(client);
  return waitForFilteredSearch(client);
}

async function setCityAndArea(client) {
  const cityDeadline = Date.now() + 20000;
  let city = { ok: false, reason: "北京 option not found" };
  while (Date.now() < cityDeadline) {
    city = await client.evaluate(() => {
      const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
      const isOn = (node) => /\bon\b/.test(String(node.className));
      const fire = (element) => {
        element.scrollIntoView({ block: "center", inline: "center" });
        const rect = element.getBoundingClientRect();
        const options = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          button: 0,
          buttons: 1,
        };
        for (const type of ["pointerover", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          element.dispatchEvent(new MouseEvent(type, options));
        }
        element.click?.();
      };
      const cityNodes = [...document.querySelectorAll(".cont.c_area a.ch")];
      const cityNode = cityNodes.find((node) => clean(node.innerText) === "北京");
      if (!cityNode) {
        return {
          ok: false,
          reason: "北京 option not found",
          available: cityNodes.map((node) => clean(node.innerText)),
        };
      }
      const selectedOthers = cityNodes.filter((node) => isOn(node) && clean(node.innerText) !== "北京");
      if (selectedOthers.length > 0) {
        const node = selectedOthers[0];
        fire(node.querySelector("i") || node.querySelector("span") || node);
        return {
          ok: false,
          action: "remove-other-city",
          selectedBefore: cityNodes.filter(isOn).map((item) => clean(item.innerText)),
          removed: clean(node.innerText),
        };
      }
      if (!isOn(cityNode)) {
        fire(cityNode);
        return {
          ok: false,
          action: "select-beijing",
          selectedBefore: cityNodes.filter(isOn).map((node) => clean(node.innerText)),
        };
      }
      return {
        ok: true,
        selected: cityNodes.filter(isOn).map((node) => clean(node.innerText)),
      };
    });
    if (city.ok) break;
    await sleep(1200);
  }
  if (!city.ok) throw new Error(`${city.reason}: ${(city.available || []).join(",")}`);

  await sleep(2500);
  const area = await client.evaluate(() => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const areaNode = [...document.querySelectorAll(".areabox .region a.ch")].find((node) => clean(node.innerText) === "全部");
    if (!areaNode) return { ok: false, reason: "地区地标全部 option not found" };
    if (!/\bon\b/.test(areaNode.className)) {
      areaNode.scrollIntoView({ block: "center", inline: "center" });
      areaNode.click();
    }
    return { ok: true, selected: /\bon\b/.test(areaNode.className) };
  });
  if (!area.ok) throw new Error(area.reason);
}

async function clearOtherFilters(client) {
  await client.evaluate(() => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const clearNode = [...document.querySelectorAll(".launchbox *")].find((node) => visible(node) && clean(node.innerText) === "清空");
    if (!clearNode) return { ok: true, skipped: "clear button missing" };
    clearNode.scrollIntoView({ block: "center", inline: "center" });
    clearNode.click();
    return { ok: true };
  });
  await sleep(2500);
}

async function openFunctionDialog(client) {
  const opened = await client.evaluate(() => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    if ([...document.querySelectorAll(".el-dialog__wrapper")].some((node) => visible(node) && /选择职能/.test(node.innerText))) {
      return { ok: true, alreadyOpen: true };
    }
    const op = [...document.querySelectorAll(".launchbox .op")].find((node) => clean(node.innerText).startsWith("工作职能"));
    if (!op) return { ok: false, reason: "工作职能入口未找到" };
    const targets = [op, ...op.querySelectorAll("*")];
    for (const element of targets) {
      element.scrollIntoView({ block: "center", inline: "center" });
      const rect = element.getBoundingClientRect();
      const options = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        button: 0,
        buttons: 1,
      };
      for (const type of ["pointerover", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
        element.dispatchEvent(new MouseEvent(type, options));
      }
    }
    return { ok: true };
  });
  if (!opened.ok) throw new Error(opened.reason);

  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const visible = await client.evaluate(() => {
      const isVisible = (element) => !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
      return [...document.querySelectorAll(".el-dialog__wrapper")].some((node) => isVisible(node) && /选择职能/.test(node.innerText));
    });
    if (visible) return;
    await sleep(300);
  }
  throw new Error("职能弹层未打开");
}

async function chooseFunctions(client) {
  const result = await client.evaluate(async (paths) => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const dialog = [...document.querySelectorAll(".el-dialog__wrapper")].find((node) => visible(node) && /选择职能/.test(node.innerText));
    if (!dialog) return { ok: false, reason: "职能弹层未找到" };

    const logs = [];
    const selectedLabels = () =>
      [...dialog.querySelectorAll(".selected_list_wrapper_tag *")]
        .map((node) => clean(node.innerText))
        .filter(Boolean);
    const fire = (element) => {
      element.scrollIntoView({ block: "center", inline: "center" });
      const rect = element.getBoundingClientRect();
      const options = {
        bubbles: true,
        cancelable: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        button: 0,
        buttons: 1,
      };
      for (const type of ["pointerover", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
        element.dispatchEvent(new MouseEvent(type, options));
      }
      element.click?.();
    };

    const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const waitForMenu = async (menuIndex, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const menu = [...dialog.querySelectorAll("ul.cascader_panel_menu")][menuIndex];
        const items = menu ? [...menu.querySelectorAll("li.cascader_panel_item")] : [];
        if (items.length > 0) return { menu, items };
        await wait(200);
      }
      const menu = [...dialog.querySelectorAll("ul.cascader_panel_menu")][menuIndex];
      return { menu, items: menu ? [...menu.querySelectorAll("li.cascader_panel_item")] : [] };
    };
    const waitForMenuItem = async (menuIndex, label, timeoutMs = 5000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const { menu, items } = await waitForMenu(menuIndex, 500);
        const item = items.find((node) => clean(node.innerText) === label);
        if (item) {
          return { menu, items, item };
        }
        await wait(200);
      }
      const { menu, items } = await waitForMenu(menuIndex, 500);
      return { menu, items, item: items.find((node) => clean(node.innerText) === label) };
    };
    const clickMenuItem = async (menuIndex, label) => {
      const { menu, items, item } = await waitForMenuItem(menuIndex, label);
      if (!menu) return { ok: false, reason: `menu ${menuIndex} missing`, label };
      if (!item) {
        return {
          ok: false,
          reason: "item missing",
          label,
          menuIndex,
          available: items.map((node) => clean(node.innerText)),
        };
      }
      fire(item);
      await wait(250);
      return { ok: true, label, cls: item.className };
    };
    const waitForSelected = async (label, timeoutMs = 2500) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (selectedLabels().includes(label)) {
          return true;
        }
        await wait(200);
      }
      return false;
    };

    for (const pathParts of paths) {
      const label = pathParts[pathParts.length - 1];
      if (selectedLabels().includes(label)) {
        logs.push({ label, ok: true, skipped: "already selected" });
        continue;
      }
      const first = await clickMenuItem(0, pathParts[0]);
      if (!first.ok) {
        logs.push(first);
        continue;
      }
      const secondReady = await waitForMenuItem(1, pathParts[1]);
      if (!secondReady.item) {
        logs.push({
          ok: false,
          reason: "second menu did not refresh",
          label: pathParts[1],
          available: secondReady.items.map((node) => clean(node.innerText)),
        });
        continue;
      }
      const second = await clickMenuItem(1, pathParts[1]);
      if (!second.ok) {
        logs.push(second);
        continue;
      }
      const thirdReady = await waitForMenuItem(2, pathParts[2]);
      if (!thirdReady.item) {
        logs.push({
          ok: false,
          reason: "third menu did not refresh",
          label: pathParts[2],
          available: thirdReady.items.map((node) => clean(node.innerText)),
        });
        continue;
      }
      const third = await clickMenuItem(2, pathParts[2]);
      if (!third.ok) {
        logs.push(third);
        continue;
      }
      let selected = await waitForSelected(label);
      if (!selected) {
        const { items } = await waitForMenu(2);
        const item = items.find((node) => clean(node.innerText) === label);
        const clickTargets = item ? [item, ...item.querySelectorAll("*")] : [];
        for (const target of clickTargets) {
          fire(target);
          selected = await waitForSelected(label, 800);
          if (selected) break;
        }
      }
      logs.push({
        label,
        ok: selected,
        reason: selected ? undefined : "clicked but not selected",
        selectedAfterClick: selectedLabels(),
      });
    }
    const selected = selectedLabels();
    const expected = paths.map((pathParts) => pathParts[pathParts.length - 1]);
    const missing = expected.filter((label) => !selected.includes(label));
    return { ok: logs.every((row) => row.ok) && missing.length === 0, logs, selected, missing };
  }, TARGET_FUNCTIONS);
  if (!result.ok) throw new Error(`职能选择失败: ${JSON.stringify(result)}`);

  await sleep(1000);
  const confirmed = await client.evaluate(() => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const dialog = [...document.querySelectorAll(".el-dialog__wrapper")].find((node) => visible(node) && /选择职能/.test(node.innerText));
    if (!dialog) return { ok: false, reason: "职能弹层确认前已消失" };
    const button = [...dialog.querySelectorAll("button")].find((node) => /确\s*定/.test(clean(node.innerText)));
    if (!button) return { ok: false, reason: "确定按钮未找到" };
    button.scrollIntoView({ block: "center", inline: "center" });
    const rect = button.getBoundingClientRect();
    const options = {
      bubbles: true,
      cancelable: true,
      view: window,
      clientX: rect.left + rect.width / 2,
      clientY: rect.top + rect.height / 2,
      button: 0,
      buttons: 1,
    };
    for (const type of ["pointerover", "mouseover", "pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
      button.dispatchEvent(new MouseEvent(type, options));
    }
    return { ok: true };
  });
  if (!confirmed.ok) throw new Error(confirmed.reason);
}

async function verify(client) {
  await sleep(2000);
  const pageState = await client.evaluate((labels, targetFunctionCodes) => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const city = [...document.querySelectorAll(".cont.c_area a.ch.on")].map((node) => clean(node.innerText));
    const area = [...document.querySelectorAll(".areabox .region a.ch.on")].map((node) => clean(node.innerText));
    const functionOp = [...document.querySelectorAll(".launchbox .op")]
      .map((node) => clean(node.innerText))
      .find((text) => text.startsWith("工作职能"));
    const industryOp = [...document.querySelectorAll(".launchbox .op")]
      .map((node) => clean(node.innerText))
      .find((text) => text.startsWith("行业领域"));
    const firstJobs = [...document.querySelectorAll(".joblist-item")]
      .slice(0, 20)
      .map((node) => clean(node.innerText).slice(0, 240));
    return {
      href: location.href,
      title: document.title,
      city,
      area,
      functionOp,
      industryOp,
      titleHasAllFunctions: labels.every((label) => document.title.includes(label)),
      firstJobs,
    };
  }, TARGET_FUNCTION_LABELS, TARGET_FUNCTION_CODES);
  const locationFilters = readUrlFilters(pageState.href);
  const locationHasTargetFunctionCodes = TARGET_FUNCTION_CODES.every((code) => locationFilters.functionCodes.includes(code));
  const lastSearch = [...client.requests].reverse().find((row) => row.url.includes("/api/job/search-pc"));
  const lastSearchFunctionCodes = (() => {
    if (!lastSearch?.url) return [];
    try {
      return (new URL(lastSearch.url).searchParams.get("function") || "").split(",").filter(Boolean);
    } catch {
      return [];
    }
  })();
  return {
    ...pageState,
    locationFilters,
    locationHasTargetFunctionCodes,
    searchRequestHasTargetFilters: Boolean(
      lastSearch?.url.includes("jobArea=010000") &&
        /(?:[?&])industry=&/.test(lastSearch.url) &&
        TARGET_FUNCTION_CODES.every((code) => lastSearchFunctionCodes.includes(code)) &&
        /(?:[?&])landmark=&/.test(lastSearch.url),
    ),
    lastSearchFunctionCodes,
    lastSearchUrl: lastSearch?.url || "",
  };
}

async function main() {
  const port = Number(process.argv.find((arg) => arg.startsWith("--port="))?.split("=")[1] || DEFAULT_PORT);
  await launchChrome(port);
  const client = await connect(port);
  try {
    await navigateToFilteredSearch(client);
    const report = await verify(client);
    const ok =
      report.locationFilters.jobArea === "010000" &&
      report.locationFilters.industry === "" &&
      report.locationFilters.landmark === "" &&
      report.locationHasTargetFunctionCodes &&
      report.searchRequestHasTargetFilters;
    console.log(JSON.stringify({ ok, profile: PROFILE_DIR, port, report, recentSearchRequests: client.requests.slice(-8) }, null, 2));
    process.exitCode = ok ? 0 : 2;
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
