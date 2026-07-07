const DEFAULT_PORT = 9231;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

class CdpClient {
  constructor(url) {
    this.seq = 0;
    this.pending = new Map();
    this.events = [];
    this.ws = new WebSocket(url);
    this.ws.onmessage = (event) => {
      const message = JSON.parse(event.data);
      if (message.method) {
        this.events.push(message);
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
    try {
      this.ws.close();
    } catch {
      // Ignore close races; this script is often used for short CDP probes.
    }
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
    const result = await this.call("Runtime.evaluate", {
      expression: `(${fn.toString()})(${JSON.stringify(arg)})`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (result.exceptionDetails) {
      throw new Error(`Page evaluation failed: ${JSON.stringify(result.exceptionDetails)}`);
    }
    return result.result.value;
  }
}

async function connect(port) {
  const tabs = await fetch(`http://127.0.0.1:${port}/json`).then((response) => response.json());
  const page = tabs.find((tab) => tab.type === "page" && tab.url.includes("we.51job.com"));
  if (!page?.webSocketDebuggerUrl) {
    throw new Error("51job page target not found. Run 51job_silent_open_filtered.mjs first.");
  }
  const client = new CdpClient(page.webSocketDebuggerUrl);
  await client.open();
  await client.call("Runtime.enable");
  await client.call("Page.enable");
  await client.call("Network.enable", { maxTotalBufferSize: 100000000, maxResourceBufferSize: 50000000 });
  return client;
}

async function connectTarget(webSocketDebuggerUrl) {
  const client = new CdpClient(webSocketDebuggerUrl);
  await client.open();
  await client.call("Runtime.enable");
  await client.call("Page.enable");
  await client.call("Network.enable", { maxTotalBufferSize: 100000000, maxResourceBufferSize: 50000000 });
  return client;
}

async function openTempTab(port, url) {
  const response = await fetch(`http://127.0.0.1:${port}/json/new?${encodeURIComponent(url)}`, { method: "PUT" });
  if (!response.ok) {
    throw new Error(`Failed to create detail tab: HTTP ${response.status}`);
  }
  const target = await response.json();
  if (!target.webSocketDebuggerUrl) {
    throw new Error("Detail tab missing webSocketDebuggerUrl");
  }
  const client = await connectTarget(target.webSocketDebuggerUrl);
  return { id: target.id, client };
}

async function closeTempTab(port, targetId) {
  if (!targetId) return;
  try {
    await fetch(`http://127.0.0.1:${port}/json/close/${encodeURIComponent(targetId)}`, { method: "PUT" });
  } catch {
    // The target may already be closed by the page; keep the workflow moving.
  }
}

function interestingNetworkEvents(events) {
  return events
    .filter((event) => event.method === "Network.requestWillBeSent" || event.method === "Network.responseReceived")
    .map((event) => {
      if (event.method === "Network.responseReceived") {
        const response = event.params?.response || {};
        return { event: "response", status: response.status, url: response.url, type: event.params?.type };
      }
      const request = event.params?.request || {};
      return { event: "request", method: request.method, url: request.url, type: event.params?.type };
    })
    .filter((row) => /apply|delivery|resume|job|jobapply|candidate|recommend|interview|cv/i.test(row.url || ""))
    .slice(-30);
}

async function inspect(client) {
  return client.evaluate(() => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const parseSensors = (node) => {
      const raw = node?.getAttribute("sensorsdata") || "";
      if (!raw) return null;
      try {
        return JSON.parse(raw.replace(/&quot;/g, "\""));
      } catch {
        return { raw: raw.slice(0, 500) };
      }
    };
    const jobs = [...document.querySelectorAll(".joblist-item")].slice(0, 20).map((item, index) => {
      const jobNode = item.querySelector('[sensorsname="JobShortExposure"], .joblist-item-job');
      const applyButtons = [...item.querySelectorAll("button,.btn,a,div")]
        .filter((node) => /投递|已投递|去聊聊/.test(clean(node.innerText)))
        .map((node) => ({
          tag: node.tagName.toLowerCase(),
          text: clean(node.innerText),
          cls: String(node.className),
          disabled: Boolean(node.disabled),
          outer: node.outerHTML.slice(0, 300),
        }));
      return {
        index,
        title: clean(item.querySelector(".jname")?.innerText || ""),
        company: clean(item.querySelector(".cname")?.innerText || item.querySelector(".comp")?.innerText || ""),
        area: clean(item.querySelector(".area")?.innerText || ""),
        sensors: parseSensors(jobNode),
        applyButtons,
      };
    });
    const dialogs = [...document.querySelectorAll(".el-dialog__wrapper")].map((dialog) => ({
      visible: Boolean(dialog.offsetWidth || dialog.offsetHeight || dialog.getClientRects().length),
      text: clean(dialog.innerText).slice(0, 500),
      cls: String(dialog.className),
      style: dialog.getAttribute("style") || "",
    }));
    return { href: location.href, title: document.title, jobs, dialogs };
  });
}

async function clickFirstApply(client) {
  const before = await inspect(client);
  const target = before.jobs.find((job) => job.applyButtons.some((button) => button.tag === "button" && button.text === "投递"));
  if (!target) {
    return { ok: false, reason: "No 投递 button found", before };
  }

  const clickResult = await client.evaluate((jobIndex) => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const item = [...document.querySelectorAll(".joblist-item")][jobIndex];
    if (!item) return { ok: false, reason: `job index ${jobIndex} missing` };
    const button = [...item.querySelectorAll("button")].find((node) => clean(node.innerText) === "投递");
    if (!button) return { ok: false, reason: "投递 button missing" };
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
    return { ok: true, text: clean(button.innerText), cls: String(button.className) };
  }, target.index);

  await new Promise((resolve) => setTimeout(resolve, 8000));
  const after = await inspect(client);
  return { ok: clickResult.ok, target, clickResult, after };
}

async function closeSuccessPopup(client) {
  await sleep(3000);
  const result = await client.evaluate(() => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => Boolean(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const popup = [...document.querySelectorAll(".el-dialog__wrapper")].find(
      (dialog) => visible(dialog) && /投递成功/.test(clean(dialog.innerText)),
    );
    if (!popup) return { ok: true, skipped: "success popup not visible" };

    const candidates = [
      ...popup.querySelectorAll(".el-dialog__headerbtn,.el-dialog__close,[aria-label='Close'],[class*='close'],img[src*='close']"),
      ...document.querySelectorAll(".el-dialog__headerbtn,.el-dialog__close,[aria-label='Close'],[class*='close'],img[src*='close']"),
      document.elementFromPoint(window.innerWidth - 24, 42),
      document.elementFromPoint(window.innerWidth - 34, 42),
      popup.querySelector("button"),
    ].filter(Boolean);

    const close = candidates.find((node) => visible(node) || node.tagName === "IMG") || candidates[0];
    if (!close) return { ok: false, reason: "success popup close button missing", text: clean(popup.innerText) };
    const rect = close.getBoundingClientRect?.() || { left: window.innerWidth - 34, top: 34, width: 20, height: 20 };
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
      close.dispatchEvent(new MouseEvent(type, options));
    }
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true, cancelable: true }));
    return { ok: true, text: clean(popup.innerText).slice(0, 120), closeTag: close.tagName, closeClass: String(close.className) };
  });
  await sleep(1000);
  return result;
}

async function waitForPageReady(client, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ready = await client.evaluate(() => document.readyState === "complete" || document.readyState === "interactive");
    if (ready) return;
    await sleep(300);
  }
  throw new Error(`Page did not become ready within ${timeoutMs}ms`);
}

async function navigateTo(client, url) {
  await client.call("Page.navigate", { url }, 15000);
  await waitForPageReady(client);
}

async function snapshotVisibleJobs(client, limit) {
  return client.evaluate((maxJobs) => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const parseSensors = (node) => {
      const raw = node?.getAttribute("sensorsdata") || "";
      if (!raw) return null;
      try {
        return JSON.parse(raw.replace(/&quot;/g, "\""));
      } catch {
        return { raw: raw.slice(0, 500) };
      }
    };
    const jobIdFromUrl = (url) => String(url || "").match(/\/(\d+)\.html/)?.[1] || "";
    const areaSlugFromText = (areaText) => {
      const district = String(areaText || "").split("·")[1] || "";
      const districtSlugs = {
        东城区: "dcq",
        西城区: "xcq",
        朝阳区: "cyq",
        丰台区: "ftq",
        石景山区: "sjsq",
        海淀区: "hdq",
        门头沟区: "mtgq",
        房山区: "fsq",
        通州区: "tzq",
        顺义区: "syq",
        昌平区: "cpq",
        大兴区: "dxq",
        怀柔区: "hrq",
        平谷区: "pgq",
        密云区: "myq",
        延庆区: "yqq",
      };
      return districtSlugs[district] ? `beijing-${districtSlugs[district]}` : "beijing";
    };
    const jobs = [...document.querySelectorAll(".joblist-item")]
      .map((item, index) => {
        const jobNode = item.querySelector('[sensorsname="JobShortExposure"], .joblist-item-job, [sensorsdata]');
        const sensors = parseSensors(jobNode);
        const jobId = sensors?.jobId || "";
        const area = clean(item.querySelector(".area")?.innerText || sensors?.jobArea || "");
        const detailLink = [...item.querySelectorAll("a[href]")]
          .map((node) => node.href)
          .find((href) => /jobs\.51job\.com\/.+\/\d+\.html/i.test(href));
        const applyText = [...item.querySelectorAll("button,.btn,a,div")]
          .map((node) => clean(node.innerText))
          .find((text) => /投递|已投递/.test(text));
        return {
          index,
          jobId: jobId || jobIdFromUrl(detailLink),
          title: clean(item.querySelector(".jname")?.innerText || ""),
          company: clean(item.querySelector(".cname")?.innerText || item.querySelector(".comp")?.innerText || ""),
          area,
          detailUrl: detailLink || (jobId ? `https://jobs.51job.com/${areaSlugFromText(area)}/${jobId}.html?s=sou_sou_soulb&t=0_0` : ""),
          applyText: applyText || "",
        };
      })
      .filter((job) => job.detailUrl && job.jobId);
    return maxJobs > 0 ? jobs.slice(0, maxJobs) : jobs;
  }, limit || 0);
}

async function inspectDetailPage(client) {
  return client.evaluate(() => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => Boolean(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const candidates = [...document.querySelectorAll("button,a,div,span")]
      .filter((node) => visible(node) && /立即投递|已投递|投递/.test(clean(node.innerText)))
      .map((node) => ({
        tag: node.tagName.toLowerCase(),
        text: clean(node.innerText),
        cls: String(node.className),
        disabled: Boolean(node.disabled) || node.getAttribute("aria-disabled") === "true" || /disabled|disable|unable|forbid/i.test(String(node.className)),
        outer: node.outerHTML.slice(0, 300),
      }));
    const dialogs = [...document.querySelectorAll(".el-dialog__wrapper,.el-dialog,[role=dialog]")]
      .filter(visible)
      .map((dialog) => ({
        text: clean(dialog.innerText).slice(0, 500),
        cls: String(dialog.className),
      }));
    return {
      href: location.href,
      title: document.title,
      body: clean(document.body?.innerText || "").slice(0, 800),
      candidates,
      dialogs,
    };
  });
}

async function clickDetailApply(client) {
  return client.evaluate(() => {
    const clean = (value) => (value || "").replace(/\s+/g, " ").trim();
    const visible = (element) => Boolean(element.offsetWidth || element.offsetHeight || element.getClientRects().length);
    const disabled = (node) =>
      Boolean(node.disabled) ||
      node.getAttribute("aria-disabled") === "true" ||
      /disabled|disable|unable|forbid/i.test(String(node.className)) ||
      /not-allowed/i.test(getComputedStyle(node).cursor);
    const candidates = [...document.querySelectorAll("button,a,div,span")].filter(
      (node) => visible(node) && clean(node.innerText) === "立即投递",
    );
    if (candidates.length === 0) {
      const applied = [...document.querySelectorAll("button,a,div,span")].find((node) => visible(node) && /已投递/.test(clean(node.innerText)));
      return applied
        ? { ok: false, reason: "already_applied", text: clean(applied.innerText), cls: String(applied.className) }
        : { ok: false, reason: "detail_apply_button_missing" };
    }
    const button = candidates.find((node) => !disabled(node)) || candidates[0];
    if (disabled(button)) {
      return { ok: false, reason: "detail_apply_button_disabled", text: clean(button.innerText), cls: String(button.className) };
    }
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
    return { ok: true, text: clean(button.innerText), cls: String(button.className) };
  });
}

async function applyVisibleJobs(client, limit, port) {
  const report = [];
  const queue = await snapshotVisibleJobs(client, limit);
  if (queue.length === 0) {
    return [{ ok: false, reason: "no detail jobs found on current page" }];
  }

  for (const target of queue) {
    console.log(
      `[job-start] index=${target.index} jobId=${target.jobId} title="${target.title}" company="${target.company}" area="${target.area}"`,
    );
    let tab;
    let before = { href: "", title: "", dialogs: [] };
    let after = before;
    let clicked = { ok: false, reason: "detail_tab_not_started" };
    let status = "detail_tab_not_started";
    let successDialog = "";

    try {
      tab = await openTempTab(port, target.detailUrl);
      await waitForPageReady(tab.client);
      await sleep(10000);
      before = await inspectDetailPage(tab.client);
      after = before;
      clicked = await clickDetailApply(tab.client);

      if (!clicked.ok) {
        status = clicked.reason;
      } else {
        await sleep(2000);
        after = await inspectDetailPage(tab.client);
        successDialog = after.dialogs.find((dialog) => /投递成功/.test(dialog.text))?.text || "";
        if (successDialog || /^https:\/\/jobs\.51job\.com\/applysuccess\.php/i.test(after.href)) {
          status = "applied";
          await closeSuccessPopup(tab.client);
        } else if (/^https:\/\/vip\.51job\.com\//i.test(after.href)) {
          status = "skipped_special_flow";
        } else if (/loginverify/i.test(after.href)) {
          status = "loginverify";
        } else {
          status = "apply_not_confirmed";
        }
      }
    } catch (error) {
      status = "detail_tab_error";
      clicked = { ok: false, reason: error.message };
    } finally {
      if (tab?.client) {
        tab.client.close();
      }
      if (tab?.id) {
        await closeTempTab(port, tab.id);
        await sleep(500);
      }
    }

    const item = {
      ok: status === "applied",
      status,
      job: {
        index: target.index,
        jobId: target.jobId,
        title: target.title,
        company: target.company,
        area: target.area,
        detailUrl: target.detailUrl,
      },
      clicked,
      beforeHref: before.href,
      afterHref: after.href,
      successDialog,
    };
    report.push(item);

    console.log(
      `[job-result] index=${target.index} status=${status} ok=${item.ok} jobId=${target.jobId} title="${target.title}" company="${target.company}" area="${target.area}"`,
    );
  }
  return report;
}

async function main() {
  const port = Number(process.argv.find((arg) => arg.startsWith("--port="))?.split("=")[1] || DEFAULT_PORT);
  const shouldClickFirst = process.argv.includes("--click-first");
  const shouldCloseSuccess = process.argv.includes("--close-success");
  const shouldInspect = process.argv.includes("--inspect");
  const applyLimitArg = process.argv.find((arg) => arg.startsWith("--apply-limit="));
  const applyLimit = applyLimitArg ? Number(applyLimitArg.split("=")[1]) : 0;
  const client = await connect(port);
  try {
    const report = shouldCloseSuccess
      ? await closeSuccessPopup(client)
      : shouldInspect
        ? await inspect(client)
        : shouldClickFirst
          ? await clickFirstApply(client)
          : await applyVisibleJobs(client, applyLimit, port);
    console.log(JSON.stringify({ ok: true, report, network: interestingNetworkEvents(client.events) }, null, 2));
  } finally {
    client.close();
    setTimeout(() => process.exit(process.exitCode || 0), 100);
  }
}

main().catch((error) => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
