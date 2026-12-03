// 在项目根目录运行：node --test tests/login-routing.test.js
const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.resolve(process.cwd(), "miniprogram");
const read = file => fs.readFileSync(path.join(root, file), "utf8");

function boundResult() {
  return {
    user: { id: "test-id", openid: "test-user", kitchenId: "kitchen-a" },
    kitchen: { id: "kitchen-a", name: "测试厨房" },
    kitchenStatus: "BOUND"
  };
}

function unboundResult(isNewUser = true) {
  return {
    isNewUser,
    user: isNewUser ? null : { id: "test-id", openid: "test-user", kitchenId: null },
    kitchen: null,
    kitchenStatus: "UNBOUND"
  };
}

function setup() {
  let app;
  const routes = [];
  const storage = new Map();
  let pages = [];
  const wx = {
    cloud: { init() {}, async callFunction() { return { result: boundResult() }; } },
    navigateTo(options) { routes.push(options); if (options.success) options.success(); },
    redirectTo(options) { routes.push(options); if (options.success) options.success(); },
    reLaunch(options) { routes.push(options); if (options.success) options.success(); },
    showModal() {},
    showToast() {},
    setNavigationBarTitle() {},
    getWindowInfo() { return { windowHeight: 800, windowWidth: 375 }; },
    navigateBack() {},
    getStorageSync(key) { return storage.get(key); },
    setStorageSync(key, value) { storage.set(key, JSON.parse(JSON.stringify(value))); }
  };
  const context = vm.createContext({
    wx,
    console: { error() {}, warn() {} },
    getCurrentPages: () => pages,
    getApp: () => app,
    setTimeout(callback) { callback(); return 1; },
    App: definition => { app = definition; },
    // 业务页被拦截后不应调用工具方法；空对象可帮助捕捉漏拦截。
    require: () => ({})
  });
  vm.runInContext(read("app.js"), context);
  app.onLaunch();
  // 本文件测试页面路由与操作；实际同步调度、网络竞争由 kitchen-sync.test.js 验证。
  app.startKitchenSync = () => {};
  app.markKitchenDirty = () => {};
  const modules = new Map();
  function loadUtility(file) {
    const absolute = path.resolve(root, file);
    if (modules.has(absolute)) return modules.get(absolute).exports;
    const module = { exports: {} };
    modules.set(absolute, module);
    vm.runInNewContext(fs.readFileSync(absolute, "utf8"), {
      ...context,
      module,
      require: request => loadUtility(path.resolve(path.dirname(absolute), request))
    }, { filename: absolute });
    return module.exports;
  }
  function loadPage(file) {
    let definition;
    const pageContext = vm.createContext({
      ...context,
      require: request => loadUtility(path.resolve(root, path.dirname(file), request)),
      Page: value => { definition = value; }
    });
    vm.runInContext(read(file), pageContext, { filename: file });
    return {
      ...definition,
      data: JSON.parse(JSON.stringify(definition.data)),
      updates: 0,
      setData(update, callback) {
        Object.assign(this.data, update);
        this.updates++;
        if (callback) callback();
      }
    };
  }
  return { app, wx, routes, storage, loadUtility, loadPage, setPages(value) { pages = value; } };
}

test("厨房邀请码失败后可单独重试，并按实际图片格式展示旧云函数返回的 JPEG", async () => {
  const { app, wx, loadPage } = setup();
  const token = "a".repeat(32);
  const kitchen = { ...boundResult().kitchen, members: [] };
  app.requireLogin = () => true;
  app.globalData.kitchen = kitchen;
  wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: "develop" } });
  wx.env = { USER_DATA_PATH: "wxfile://usr" };
  const files = new Map();
  wx.getFileSystemManager = () => ({
    writeFileSync(path, data, encoding) { files.set(path, Buffer.from(data, encoding)); },
    unlink({ filePath }) { files.delete(filePath); }
  });
  const calls = [];
  wx.cloud.callFunction = async ({ data }) => {
    calls.push(data.action);
    if (data.action === "details") return { result: { ok: true, kitchen, token, expires: Date.now() + 60000 } };
    if (calls.length === 2) return { result: { ok: false, code: "-604101", message: "请检查权限" } };
    return { result: { ok: true, token, image: "data:image/png;base64,/9j/4A==" } };
  };
  const page = loadPage("pages/kitchenDetail/kitchenDetail.js");
  await page.onShow();
  assert.match(page.data.codeError, /-604101/);
  assert.ok(page.onShareAppMessage().path.endsWith(token));
  await page.loadCode();
  assert.deepEqual(calls, ["details", "inviteCode", "inviteCode"]);
  assert.match(page.data.code, /\.jpg$/);
  assert.equal(files.get(page.data.code).toString("hex"), "ffd8ffe0");
  page.onCodeImageError({ currentTarget: { dataset: { path: page.data.code } }, detail: { errMsg: "decode failed" } });
  assert.match(page.data.codeError, /显示/);
  assert.equal(files.size, 0);
});

test("小程序主体未验证时保留分享入口，再次进入后重新取码", async () => {
  const { app, wx, loadPage } = setup();
  const kitchen = { ...boundResult().kitchen, members: [] };
  const token = "b".repeat(32);
  app.requireLogin = () => true;
  app.globalData.kitchen = kitchen;
  wx.getAccountInfoSync = () => ({ miniProgram: { envVersion: "develop" } });
  let attempt = 0;
  wx.cloud.callFunction = async ({ data }) => {
    if (data.action === "details") return { result: { ok: true, kitchen, token, expires: Date.now() + 60000 } };
    attempt++;
    if (attempt === 1) throw { errCode: -1, errMsg: "errCode: -504002 | errMsg: errCode: 85412 | errMsg: personal entity not verified" };
    return { result: { ok: false, code: attempt === 2 ? "85412" : "41030", message: "取码失败" } };
  };
  const page = loadPage("pages/kitchenDetail/kitchenDetail.js");
  for (let i = 0; i < 2; i++) {
    await page.onShow();
    assert.equal(page.data.needsVerification, true);
    assert.ok(page.onShareAppMessage().path.endsWith(token));
    wx.setClipboardData = ({ data }) => assert.equal(data, token);
    page.copyInvite();
  }
  await page.onShow();
  assert.equal(page.data.needsVerification, false);
  assert.match(page.data.codeError, /41030/);
});

function setupLeave() {
  const env = setup();
  Object.assign(env.app.globalData, boundResult(), { loginStatus: "loggedIn", kitchenDataReady: true, dishes: [{ id: "old" }] });
  env.mine = env.loadPage("pages/mine/mine.js");
  env.mine.onLoad();
  env.mine.onShow();
  env.wx.showModal = options => options.success({ confirm: true });
  env.wx.cloud.callFunction = async () => ({ result: { ok: true, ...unboundResult(false) } });
  return env;
}

test("确认退出厨房成功后清空内存数据，进入厨房选择页", async () => {
  const { app, wx, mine, routes } = setupLeave();
  let request;
  wx.cloud.callFunction = async options => {
    request = options;
    return { result: { ok: true, ...unboundResult(false) } };
  };
  await mine.onLeaveKitchen();
  assert.equal(request.name, "kitchens");
  assert.equal(request.data.action, "leave");
  assert.equal(request.data.kitchenId, "kitchen-a");
  assert.equal(app.globalData.user, null);
  assert.equal(app.globalData.kitchen, null);
  assert.equal(app.globalData.dishes.length, 0);
  assert.equal(app.globalData.kitchenDataReady, false);
  assert.equal(app.globalData.pendingKitchenChoice.isNewUser, false);
  assert.equal(routes.at(-1).url, "/pages/kitchenEntry/kitchenEntry");
  assert.equal(mine.data.leavingKitchen, false);
});

test("厨房相关页面不再显示负责人或创建者身份", () => {
  for (const file of ["pages/mine/mine.wxml", "pages/kitchenEntry/kitchenEntry.wxml"]) {
    assert.doesNotMatch(read(file), /isOwner|ownerId|负责人|创建者/);
  }
});

test("取消退出确认不调用云函数，不改动现有会话", async () => {
  const { app, wx, mine } = setupLeave();
  wx.showModal = options => {
    assert.match(options.content, /最后一名成员.*删除/);
    assert.match(options.content, /否则保留厨房数据/);
    assert.doesNotMatch(options.content, /负责人|接任|交接/);
    options.success({ cancel: true });
  };
  wx.cloud.callFunction = () => { throw new Error("不应调用"); };
  await mine.onLeaveKitchen();
  assert.equal(app.globalData.user.id, "test-id");
  assert.equal(app.globalData.dishes.length, 1);
  assert.equal(mine.data.leaveUnknown, false);
});

test("确认和请求期间防止重复点击及退出登录", async () => {
  const { app, wx, mine } = setupLeave();
  let confirm;
  let finish;
  let calls = 0;
  wx.showModal = options => { confirm = options.success; };
  wx.cloud.callFunction = () => { calls++; return new Promise(resolve => { finish = resolve; }); };
  const request = mine.onLeaveKitchen();
  await mine.onLeaveKitchen();
  mine.logout();
  assert.equal(app.globalData.user.id, "test-id");
  confirm({ confirm: true });
  await Promise.resolve();
  await mine.onLeaveKitchen();
  assert.equal(calls, 1);
  finish({ result: { ok: true, ...unboundResult(false) } });
  await request;
});

test("云端业务拒绝保留厨房并显示原因", async () => {
  const { app, wx, mine, routes } = setupLeave();
  wx.cloud.callFunction = async () => ({ result: { ok: false, code: "INVALID_BINDING", message: "厨房成员关系异常" } });
  await mine.onLeaveKitchen();
  assert.equal(mine.data.leaveError, "厨房成员关系异常");
  assert.equal(mine.data.leaveUnknown, false);
  assert.equal(app.globalData.kitchenDataReady, true);
  assert.equal(routes.length, 0);
});

test("网络或响应结构异常不能假报退出成功，允许安全重试", async () => {
  for (const result of [null, { openid: "old-template" }, { ok: true, ...boundResult() }, "reject"]) {
    const { app, wx, mine, routes } = setupLeave();
    wx.cloud.callFunction = async () => {
      if (result === "reject") throw new Error("timeout");
      return { result };
    };
    await mine.onLeaveKitchen();
    assert.equal(mine.data.leaveUnknown, true);
    assert.equal(app.globalData.kitchenDataReady, false);
    assert.equal(app.globalData.kitchen.id, "kitchen-a");
    assert.equal(routes.length, 0);
    wx.showModal = () => { throw new Error("重试不应再次确认"); };
    wx.cloud.callFunction = async () => ({ result: { ok: true, ...unboundResult(false) } });
    await mine.onLeaveKitchen();
    assert.equal(mine.data.leaveUnknown, false);
    assert.equal(app.globalData.kitchen, null);
  }
});

test("退出成功但跳转失败保留未绑定身份，提供入口重试", async () => {
  const { app, wx, mine } = setupLeave();
  wx.navigateTo = options => options.fail(new Error("navigation failed"));
  await mine.onLeaveKitchen();
  assert.equal(app.globalData.kitchen, null);
  assert.equal(app.globalData.loginStatus, "loggedIn");
  assert.ok(app.globalData.pendingKitchenChoice);
  assert.match(mine.data.routeMessage, /页面打开失败/);
});

test("退出响应在页面销毁或会话变化后返回，不覆盖新状态", async () => {
  for (const dispose of [true, false]) {
    const { app, wx, mine, routes } = setupLeave();
    let finish;
    wx.cloud.callFunction = () => new Promise(resolve => { finish = resolve; });
    const request = mine.onLeaveKitchen();
    await Promise.resolve();
    if (dispose) mine.onUnload();
    else app.globalData.user = { id: "new-user" };
    finish({ result: { ok: true, ...unboundResult(false) } });
    await request;
    assert.equal(routes.length, 0);
    assert.equal(app.globalData.kitchen.id, "kitchen-a");
  }
});

test("独立登录页是默认入口，只用 loginStatus 显示登录状态", () => {
  assert.equal(JSON.parse(read("app.json")).pages[0], "pages/login/login");
  assert.match(read("pages/login/login.wxml"), /loginStatus === 'checking'/);
  assert.doesNotMatch(read("pages/login/login.wxml"), /loggingIn|!user/);
  assert.doesNotMatch(read("pages/mine/mine.wxml"), /onWechatLogin|微信快捷登录/);
  assert.match(read("pages/mine/mine.wxml"), /<tabBar wx:if="\{\{user&&/);
});

test("冷启动未登录，无示例数据，不重复跳转默认登录页", () => {
  const { app, routes } = setup();
  assert.equal(app.globalData.loginStatus, "loggedOut");
  assert.equal(app.globalData.user, null);
  assert.equal(app.globalData.pendingKitchenChoice, null);
  assert.equal(app.globalData.dishes.length, 0);
  assert.equal(app.globalData.ingredients.length, 0);
  assert.equal(routes.length, 0);
});

test("未登录守卫只发起一次跳转，失败后允许重试", async () => {
  const { app, wx, routes } = setup();
  wx.reLaunch = options => routes.push(options);
  assert.equal(app.requireLogin(), false);
  assert.equal(app.requireLogin(), false);
  assert.equal(routes.length, 1);
  assert.equal(routes[0].url, "/pages/login/login");
  routes[0].fail(new Error("navigation failed"));
  assert.equal(app._routingEntry, false);
  assert.equal(app.requireLogin(), false);
  assert.equal(routes.length, 2);
  routes[1].success();
});

test("已位于目标登录页或正在检查身份时不重复跳转", () => {
  const { app, routes, setPages } = setup();
  setPages([{ route: "pages/login/login" }]);
  assert.equal(app.requireLogin(), false);
  app.globalData.loginStatus = "checking";
  setPages([{ route: "pages/menu/menu" }]);
  assert.equal(app.requireLogin(), false);
  assert.equal(routes.length, 0);
});

test("登录成功保存状态并进入我的；同步状态不限制功能", async () => {
  const { app, routes, loadPage, setPages } = setup();
  const login = loadPage("pages/login/login.js");
  await login.onWechatLogin();
  assert.equal(app.globalData.user.openid, "test-user");
  assert.equal(app.globalData.loginStatus, "loggedIn");
  assert.equal(login.data.loginStatus, "loggedIn");
  assert.equal(app.globalData.kitchenDataReady, false);
  assert.equal(routes[0].url, "/pages/mine/mine");
  setPages([{ route: "pages/mine/mine" }]);
  assert.equal(app.requireLogin(), true);
  app.globalData.kitchenDataReady = true;
  assert.equal(app.requireLogin(), true);
  const mine = loadPage("pages/mine/mine.js");
  mine.onShow();
  assert.equal(mine.data.user.openid, "test-user");
});

test("云端失败或返回旧版、无效身份不会放行", async () => {
  for (const result of [null, {}, { openid: "old-template" }, { ...boundResult(), user: {} }, "reject"]) {
    const { app, wx, loadPage, routes } = setup();
    wx.cloud.callFunction = async () => {
      if (result === "reject") throw new Error("network error");
      return { result };
    };
    const login = loadPage("pages/login/login.js");
    await login.onWechatLogin();
    assert.equal(app.globalData.user, null);
    assert.equal(app.globalData.loginStatus, "loggedOut");
    assert.equal(login.data.loginStatus, "loggedOut");
    assert.match(login.data.loginMessage, /失败/);
    assert.equal(routes.length, 0);
  }
});

test("checking 状态阻止重复请求，完成后保持 loggedIn", async () => {
  const { app, wx, loadPage } = setup();
  let resolve;
  let calls = 0;
  wx.cloud.callFunction = () => {
    calls++;
    return new Promise(done => { resolve = done; });
  };
  const login = loadPage("pages/login/login.js");
  const request = login.onWechatLogin();
  await login.onWechatLogin();
  assert.equal(calls, 1);
  assert.equal(app.globalData.loginStatus, "checking");
  assert.equal(login.data.loginStatus, "checking");
  resolve({ result: boundResult() });
  await request;
  assert.equal(login.data.loginStatus, "loggedIn");
  assert.equal(app._loginAttempt, null);
});

test("退出登录清空会话并返回独立登录页", async () => {
  const { app, routes, mine } = setupLeave();
  await mine.logout();
  assert.equal(app.globalData.loginStatus, "loggedOut");
  assert.equal(app.globalData.user, null);
  assert.equal(mine.data.user, null);
  assert.equal(app.globalData.dishes.length, 0);
  assert.equal(app.globalData.pendingKitchenChoice, null);
  assert.equal(routes.at(-1).url, "/pages/login/login");
});

for (const isNewUser of [true, false]) {
  test(`${isNewUser ? "新用户" : "已有未绑定用户"}身份确认后进入选择页，取消后回登录页`, async () => {
    const { app, wx, routes, loadPage } = setup();
    wx.cloud.callFunction = async () => ({ result: unboundResult(isNewUser) });
    const login = loadPage("pages/login/login.js");
    await login.onWechatLogin();
    assert.equal(app.globalData.user, null);
    assert.equal(app.globalData.loginStatus, "loggedIn");
    assert.equal(login.data.loginStatus, "loggedIn");
    assert.equal(app.globalData.pendingKitchenChoice.isNewUser, isNewUser);
    assert.equal(routes[0].url, "/pages/kitchenEntry/kitchenEntry");
    const entry = loadPage("pages/kitchenEntry/kitchenEntry.js");
    entry.onLoad();
    assert.equal(entry.data.ready, true);
    entry.onCancel();
    assert.equal(app.globalData.pendingKitchenChoice, null);
    assert.equal(app.globalData.loginStatus, "loggedOut");
    assert.equal(routes[1].url, "/pages/login/login");
  });
}

test("厨房选择页原生返回后，登录页同步状态，可重新登录", async () => {
  const { app, wx, loadPage, routes } = setup();
  wx.cloud.callFunction = async () => ({ result: unboundResult() });
  const login = loadPage("pages/login/login.js");
  await login.onWechatLogin();
  const entry = loadPage("pages/kitchenEntry/kitchenEntry.js");
  entry.onLoad();
  entry.onUnload();
  login.onShow();
  assert.equal(app.globalData.pendingKitchenChoice, null);
  assert.equal(login.data.loginStatus, "loggedOut");
  await login.onWechatLogin();
  assert.equal(routes.length, 2);
});

test("直接进入选择页会回登录页，不能执行创建或加入", () => {
  const { wx, routes, loadPage } = setup();
  wx.showModal = () => assert.fail("未验证身份不应打开操作");
  const entry = loadPage("pages/kitchenEntry/kitchenEntry.js");
  entry.onLoad();
  assert.equal(entry.data.ready, false);
  entry.onCreateKitchen();
  entry.onJoinKitchen();
  assert.equal(routes[0].url, "/pages/login/login");
});

test("身份确认成功但跳转失败，只重试导航，不重新调用登录云函数", async () => {
  for (const result of [boundResult(), unboundResult()]) {
    const { app, wx, loadPage, routes } = setup();
    let calls = 0;
    wx.cloud.callFunction = async () => { calls++; return { result }; };
    wx.navigateTo = wx.reLaunch = options => options.fail(new Error("navigation failed"));
    const login = loadPage("pages/login/login.js");
    await login.onWechatLogin();
    assert.equal(app.globalData.loginStatus, "loggedIn");
    assert.equal(login.data.loginStatus, "loggedIn");
    assert.match(login.data.loginMessage, /页面打开失败/);
    wx.navigateTo = wx.reLaunch = options => { routes.push(options); options.success(); };
    await login.onWechatLogin();
    assert.equal(calls, 1);
    assert.equal(login.data.loginMessage, "");
    assert.equal(routes.length, 1);
  }
});

test("绑定异常进入我的显示异常信息，不能误入厨房选择页", async () => {
  const { app, wx, routes, loadPage } = setup();
  wx.cloud.callFunction = async () => ({ result: {
    ...boundResult(), kitchen: null, kitchenStatus: "INVALID"
  } });
  await loadPage("pages/login/login.js").onWechatLogin();
  assert.equal(app.globalData.loginStatus, "loggedIn");
  assert.equal(app.globalData.kitchenStatus, "INVALID");
  assert.equal(app.globalData.pendingKitchenChoice, null);
  assert.equal(routes[0].url, "/pages/mine/mine");
});

test("拒绝矛盾的新用户、未绑定及已绑定响应", async () => {
  for (const result of [
    { ...unboundResult(), user: boundResult().user },
    { ...unboundResult(), kitchenStatus: "BOUND" },
    { ...unboundResult(false), user: boundResult().user },
    { ...unboundResult(), kitchen: { id: "unexpected" } },
    { ...boundResult(), kitchen: { id: "wrong-id" } },
    { ...boundResult(), kitchenStatus: "INVALID" }
  ]) {
    const { app, wx, routes, loadPage } = setup();
    wx.cloud.callFunction = async () => ({ result });
    await loadPage("pages/login/login.js").onWechatLogin();
    assert.equal(app.globalData.loginStatus, "loggedOut");
    assert.equal(app.globalData.user, null);
    assert.equal(app.globalData.pendingKitchenChoice, null);
    assert.equal(routes.length, 0);
  }
});

test("卸载取消当前请求，迟到的响应不能恢复会话或跳转", async () => {
  const { app, wx, loadPage, routes } = setup();
  let resolve;
  wx.cloud.callFunction = () => new Promise(done => { resolve = done; });
  const login = loadPage("pages/login/login.js");
  const request = login.onWechatLogin();
  login.onUnload();
  const updates = login.updates;
  assert.equal(app.globalData.loginStatus, "loggedOut");
  resolve({ result: unboundResult() });
  await request;
  assert.equal(app.globalData.pendingKitchenChoice, null);
  assert.equal(login.updates, updates);
  assert.equal(routes.length, 0);
});

test("旧登录请求不能覆盖或清理新的登录会话", async () => {
  const { app, wx, loadPage } = setup();
  let resolveOld;
  wx.cloud.callFunction = () => new Promise(done => { resolveOld = done; });
  const oldLogin = loadPage("pages/login/login.js");
  const oldRequest = oldLogin.onWechatLogin();
  app.clearSession();
  wx.cloud.callFunction = async () => ({ result: boundResult() });
  const newLogin = loadPage("pages/login/login.js");
  await newLogin.onWechatLogin();
  oldLogin.onUnload();
  resolveOld({ result: unboundResult() });
  await oldRequest;
  assert.equal(app.globalData.loginStatus, "loggedIn");
  assert.equal(app.globalData.user.id, "test-id");
});

test("登录请求失败后可重试；不存在云能力时也能退出 checking", async () => {
  const { app, wx, loadPage } = setup();
  const login = loadPage("pages/login/login.js");
  const savedCloud = wx.cloud;
  wx.cloud = undefined;
  await login.onWechatLogin();
  assert.equal(login.data.loginStatus, "loggedOut");
  wx.cloud = savedCloud;
  await login.onWechatLogin();
  assert.equal(app.globalData.loginStatus, "loggedIn");
});

test("直接进入我的时未登录会回登录页；导航失败可重试", async () => {
  const { app, wx, loadPage, routes } = setup();
  wx.reLaunch = options => options.fail(new Error("navigation failed"));
  const mine = loadPage("pages/mine/mine.js");
  await mine.returnToEntry();
  assert.match(mine.data.routeMessage, /失败/);
  wx.reLaunch = options => { routes.push(options); options.success(); };
  await mine.returnToEntry();
  assert.equal(app.globalData.loginStatus, "loggedOut");
  assert.equal(routes[0].url, "/pages/login/login");
});

test("取消跳转失败仍已退出，不能再选择，但可以重试返回", () => {
  const { app, wx, loadPage } = setup();
  app.globalData.pendingKitchenChoice = { isNewUser: true };
  app.globalData.loginStatus = "loggedIn";
  app.globalData.kitchenStatus = "UNBOUND";
  const entry = loadPage("pages/kitchenEntry/kitchenEntry.js");
  entry.onLoad();
  wx.reLaunch = options => options.fail(new Error("navigation failed"));
  entry.onCancel();
  assert.equal(app.globalData.pendingKitchenChoice, null);
  assert.equal(entry.canChoose(), false);
  assert.equal(entry.data.canceling, false);
});

test("后续提交完成并清空待选择标记后，离开不会清理正式用户", () => {
  const { app, loadPage } = setup();
  app.globalData.user = boundResult().user;
  app.globalData.pendingKitchenChoice = null;
  loadPage("pages/kitchenEntry/kitchenEntry.js").onUnload();
  assert.equal(app.globalData.user.openid, "test-user");
});

test("创建与加入入口打开对应表单，尚未确认时不提交请求", () => {
  const { app, wx, loadPage } = setup();
  app.globalData.pendingKitchenChoice = { isNewUser: true };
  app.globalData.loginStatus = "loggedIn";
  app.globalData.kitchenStatus = "UNBOUND";
  let dialogs = 0;
  wx.showModal = () => { dialogs++; };
  wx.cloud.callFunction = () => assert.fail("本轮不应提交创建或加入");
  const entry = loadPage("pages/kitchenEntry/kitchenEntry.js");
  entry.onLoad();
  entry.onCreateKitchen();
  assert.equal(entry.data.mode, "create");
  entry.backToChoices();
  assert.equal(entry.data.mode, "choose");
  entry.onJoinKitchen();
  assert.equal(entry.data.mode, "join");
  assert.equal(dialogs, 0);
});

test("扫码和分享卡片进入登录后保留邀请，取消确认不加入，接受后启动同步", async () => {
  for (const param of ["scene", "invite"]) {
    const env = setup();
    const token = "a".repeat(32);
    const actions = [];
    env.wx.cloud.callFunction = async ({name, data}) => {
      if (name === "login") return {result: unboundResult(true)};
      actions.push(data.action);
      assert.equal(data.token, token);
      return {result: data.action === "previewInvite" ? {ok:true, name:"家"} : {...boundResult(), ok:true}};
    };
    const login = env.loadPage("pages/login/login.js");
    login.onLoad({[param]:token});
    await login.onWechatLogin();
    const entry = env.loadPage("pages/kitchenEntry/kitchenEntry.js");
    entry.onLoad();
    assert.equal(entry.data.mode, "join");
    env.wx.showModal = options => options.success({confirm:false});
    await entry.confirmJoin();
    assert.deepEqual(actions, ["previewInvite"]);
    let started = false;
    env.app.startKitchenSync = () => { started = true; };
    env.wx.showModal = options => options.success({confirm:true});
    await entry.confirmJoin();
    assert.equal(env.app.globalData.kitchenStatus, "BOUND");
    assert.equal(started, true);
    assert.equal(actions.at(-1), "join");
  }
});

function createEntry(env) {
  env.app.globalData.pendingKitchenChoice = { isNewUser: true };
  env.app.globalData.loginStatus = "loggedIn";
  env.app.globalData.kitchenStatus = "UNBOUND";
  const entry = env.loadPage("pages/kitchenEntry/kitchenEntry.js");
  entry.onLoad();
  entry.onCreateKitchen();
  entry.onNameInput({ detail: { value: "  我们的厨房  " } });
  return entry;
}

test("确认创建只提交名称与操作，成功后保存身份和厨房再返回我的", async () => {
  const env = setup();
  const entry = createEntry(env);
  let sent;
  env.wx.cloud.callFunction = async args => {
    sent = args;
    return { result: { ...boundResult(), ok: true, created: true } };
  };
  await entry.submitCreate();
  assert.equal(sent.name, "kitchens");
  assert.equal(JSON.stringify(sent.data), JSON.stringify({ action: "create", name: "我们的厨房" }));
  assert.equal(env.app.globalData.user.openid, "test-user");
  assert.equal(env.app.globalData.kitchen.id, "kitchen-a");
  assert.equal(env.app.globalData.pendingKitchenChoice, null);
  assert.equal(env.app.globalData.kitchenDataReady, true);
  assert.equal(env.app.requireLogin(), true);
  assert.equal(entry.data.created, true);
  assert.equal(entry.data.creating, false);
  assert.equal(env.routes[0].url, "/pages/mine/mine");
  entry.onUnload();
  assert.equal(env.app.globalData.user.openid, "test-user");
});

test("新厨房显示导航，可切换到只有全部分类的空点菜和冰箱页面", async () => {
  const env = setup();
  env.storage.set("miniprogram_dish_categories", ["旧热菜"]);
  env.storage.set("miniprogram_ingredient_categories", ["旧蔬菜"]);
  for (const key of ["dishes", "ingredients", "consumeList", "shortageList", "orderList"]) {
    env.app.globalData[key] = [{ id: "old" }];
  }
  const entry = createEntry(env);
  env.wx.cloud.callFunction = async () => ({ result: { ...boundResult(), ok: true, created: true } });
  await entry.submitCreate();
  const mine = env.loadPage("pages/mine/mine.js");
  mine.onShow();
  assert.ok(mine.data.user && mine.data.kitchenStatus === "BOUND" && mine.data.kitchenDataReady);
  assert.match(read("pages/mine/mine.wxml"), /<tabBar /);

  let tabs;
  vm.runInNewContext(read("components/tabBar/tabBar.js"), {
    Component: definition => { tabs = definition; }, wx: env.wx
  });
  tabs.methods.goMenu();
  assert.equal(env.routes.at(-1).url, "/pages/menu/menu");
  const menu = env.loadPage("pages/menu/menu.js");
  menu.onLoad();
  menu.onShow();
  assert.equal(menu.data.dishes.length, 0);
  assert.equal(menu.data.showDishes.length, 0);
  assert.equal(menu.data.totalCount, 0);
  assert.equal(JSON.stringify(menu.data.dishCategories), '["全部"]');

  tabs.methods.goFridge();
  assert.equal(env.routes.at(-1).url, "/pages/fridge/fridge");
  const fridge = env.loadPage("pages/fridge/fridge.js");
  fridge.onLoad({});
  fridge.onShow();
  for (const key of ["ingredients", "showIngredients", "orderList", "consumeList", "shortageList"]) {
    assert.equal(fridge.data[key].length, 0);
  }
  assert.equal(JSON.stringify(fridge.data.ingredientCategories), '["全部"]');
  tabs.methods.goMine();
  assert.equal(env.routes.at(-1).url, "/pages/mine/mine");
  mine.onShow();
  assert.equal(mine.data.kitchenDataReady, true);
});

test("空列表和有数据使用相同功能，不受 kitchenDataReady 标志影响", () => {
  for (const ready of [false, true]) {
    for (const populated of [false, true]) {
      const env = setup();
      Object.assign(env.app.globalData, boundResult(), { loginStatus: "loggedIn", kitchenDataReady: ready });
      if (populated) {
        env.app.globalData.dishes = [{ dishId: 1, dishName: "测试菜", dishCount: 1, likeCount: 0, dislikeCount: 0 }];
        env.app.globalData.ingredients = [{ ingredientId: 1, ingredientName: "木耳", ingredientCount: 10, ingredientExpireDate: "2099-01-01" }];
      }
      const menu = env.loadPage("pages/menu/menu.js");
      const fridge = env.loadPage("pages/fridge/fridge.js");
      menu.onLoad(); menu.onShow(); fridge.onLoad({}); fridge.onShow();
      assert.equal(menu.data.showDishes.length, populated ? 1 : 0);
      assert.equal(fridge.data.showIngredients.length, populated ? 1 : 0);
      assert.equal(env.routes.length, 0);
      menu.searchDish({ detail: { value: "测试" } });
      fridge.searchIngredient({ detail: { value: "木耳" } });
      assert.equal(menu.data.searchText, "测试");
      assert.equal(fridge.data.searchText, "木耳");
      menu.addDish();
      assert.match(env.routes.at(-1).url, /pages\/editDish\/editDish/);
      fridge.addIngredient();
      assert.match(env.routes.at(-1).url, /pages\/editIngredient\/editIngredient/);
      menu.categoriesManagement();
      assert.match(env.routes.at(-1).url, /categoriesManagement.*type=dish/);
      fridge.categoriesManagement();
      assert.match(env.routes.at(-1).url, /categoriesManagement.*type=ingredient/);
      menu.clearCart();
      assert.equal(menu.data.totalCount, 0);
      if (populated) {
        menu.confirmRandomDishes({ detail: { dishIds: [1] } });
        assert.equal(menu.data.totalCount, 1);
      }
    }
  }
  for (const file of ["pages/menu/menu.wxml", "pages/fridge/fridge.wxml"]) {
    assert.doesNotMatch(read(file), /kitchenDataReady|暂未获取厨房数据/);
    assert.match(read(file), /<view class="list-top-bar">/);
    assert.match(read(file), /<tabBar current=/);
  }
  assert.match(read("pages/menu/menu.wxml"), /<cart dishes=/);
  assert.match(read("pages/menu/menu.wxml"), /<random-dish-picker dishes=/);
  assert.match(read("pages/fridge/fridge.wxml"), /<shoppingCart dishCount=/);
});

test("同步状态变化不会隐藏已有列表或重置搜索", () => {
  const env = setup();
  Object.assign(env.app.globalData, boundResult(), { loginStatus: "loggedIn" });
  env.app.globalData.dishes = [{ dishId: 1, dishName: "鱼香肉丝", dishCount: 1, likeCount: 0, dislikeCount: 0 }];
  env.app.globalData.ingredients = [{ ingredientId: 1, ingredientName: "木耳", ingredientCount: 10, ingredientExpireDate: "2099-01-01" }];
  const menu = env.loadPage("pages/menu/menu.js");
  const fridge = env.loadPage("pages/fridge/fridge.js");
  menu.onLoad(); fridge.onLoad({});
  menu.searchDish({ detail: { value: "肉丝" } });
  fridge.searchIngredient({ detail: { value: "木耳" } });
  for (const ready of [true, false]) {
    env.app.globalData.kitchenDataReady = ready;
    menu.onShow(); fridge.onShow();
    assert.equal(menu.data.showDishes.length, 1);
    assert.equal(fridge.data.showIngredients.length, 1);
    assert.equal(menu.data.searchText, "肉丝");
    assert.equal(fridge.data.searchText, "木耳");
  }
  assert.equal(env.routes.length, 0);
});

test("同步标志为 false 的空厨房可以创建分类、保存第一道菜和食材并查看详情", () => {
  const env = setup();
  Object.assign(env.app.globalData, boundResult(), { loginStatus: "loggedIn", kitchenDataReady: false });
  env.loadUtility("utils/category.js").useKitchen("kitchen-a", { empty: true });
  for (const [type, name] of [["dish", "热菜"], ["ingredient", "蔬菜"]]) {
    const page = env.loadPage("pages/categoriesManagement/categoriesManagement.js");
    page.updateMaxScrollTop = () => {};
    page.onLoad({ type });
    env.wx.showModal = options => options.success({ confirm: true, content: name });
    page.addCategory();
    page.saveCategories();
    assert.equal(page.data.categories[0], name);
  }
  const editDish = env.loadPage("pages/editDish/editDish.js");
  editDish.onLoad({ dishCategory: "热菜" });
  editDish.data.dish.dishName = "测试菜";
  editDish.saveDish();
  assert.equal(env.app.globalData.dishes.length, 1);
  // 新增记录使用字符串编号，数量组件必须原样传给点菜页。
  let counter;
  vm.runInNewContext(read("components/counter/counter.js"), { Component: value => { counter = value; } });
  assert.equal(counter.properties.dishId.type, null);
  const menu = env.loadPage("pages/menu/menu.js");
  menu.onLoad();
  counter.methods.plus.call({ properties: { dishId: env.app.globalData.dishes[0].dishId },
    triggerEvent: (name, detail) => menu.selectDish({ detail })
  });
  assert.equal(env.app.globalData.dishes[0].dishCount, 1);
  const dishDetail = env.loadPage("pages/detailDish/detailDish.js");
  dishDetail.onLoad({ dishId: env.app.globalData.dishes[0].dishId });
  assert.equal(dishDetail.data.dish.dishName, "测试菜");

  const editIngredient = env.loadPage("pages/editIngredient/editIngredient.js");
  editIngredient.onLoad({ ingredientCategory: "蔬菜" });
  editIngredient.setData({ ingredientName: "木耳", ingredientCount: 10, ingredientUnit: "g" });
  editIngredient.saveIngredient();
  assert.equal(env.app.globalData.ingredients.length, 1);
  const ingredientDetail = env.loadPage("pages/detailIngredient/detailIngredient.js");
  ingredientDetail.onLoad({ ingredientId: env.app.globalData.ingredients[0].ingredientId });
  assert.equal(ingredientDetail.data.ingredient.ingredientName, "木耳");
  assert.equal(env.app.globalData.kitchenDataReady, false);
  assert.equal(env.routes.length, 0);
});

test("空厨房重新登录后显示正常操作界面，搜索及新增入口可用", async () => {
  const env = setup();
  const dataUtil = env.loadUtility("utils/kitchenData.js");
  const response = { ...boundResult(), kitchenData: dataUtil.emptyKitchenData("kitchen-a") };
  env.wx.cloud.callFunction = async () => ({ result: response });
  // 两次登录都应从返回的空列表进入可操作状态，不能只依赖 created 标志。
  for (let attempt = 0; attempt < 2; attempt++) {
    env.app.clearSession();
    const login = env.loadPage("pages/login/login.js");
    await login.onWechatLogin();
    assert.equal(env.app.globalData.kitchenDataReady, true);
    const menu = env.loadPage("pages/menu/menu.js");
    const fridge = env.loadPage("pages/fridge/fridge.js");
    menu.onLoad();
    menu.onShow();
    fridge.onLoad({});
    fridge.onShow();
    assert.equal(menu.data.dishes.length, 0);
    assert.equal(fridge.data.ingredients.length, 0);
    menu.searchDish({ detail: { value: "测试" } });
    fridge.searchIngredient({ detail: { value: "测试" } });
    assert.equal(menu.data.searchText, "测试");
    assert.equal(fridge.data.searchText, "测试");
    menu.addDish();
    assert.match(env.routes.at(-1).url, /^\/pages\/editDish\/editDish\?/);
    fridge.addIngredient();
    assert.match(env.routes.at(-1).url, /^\/pages\/editIngredient\/editIngredient\?/);
  }
});

test("创建重试恢复到空厨房时也就绪，不能因 created 为 false 隐藏新增按钮", async () => {
  const env = setup();
  const entry = createEntry(env);
  const dataUtil = env.loadUtility("utils/kitchenData.js");
  env.wx.cloud.callFunction = async () => ({ result: {
    ...boundResult(), ok: true, created: false, kitchenData: dataUtil.emptyKitchenData("kitchen-a")
  } });
  await entry.submitCreate();
  assert.equal(env.app.globalData.kitchenDataReady, true);
  assert.equal(env.app.requireLogin(), true);
  assert.equal(env.app.globalData.dishes.length, 0);
});

test("登录接收已有菜品和库存并隔离厨房分类，不清空真实返回值", async () => {
  const env = setup();
  env.storage.set("miniprogram_dish_categories", ["旧厨房分类"]);
  env.storage.set("miniprogram_dish_categories:kitchen:kitchen-a", ["热菜"]);
  const dataUtil = env.loadUtility("utils/kitchenData.js");
  const kitchenData = dataUtil.emptyKitchenData("kitchen-a");
  kitchenData.dishes = [{ dishId: "d1", dishCount: 1 }];
  kitchenData.ingredients = [{ ingredientId: "i1", ingredientCount: 10 }];
  env.wx.cloud.callFunction = async () => ({ result: { ...boundResult(), kitchenData } });
  await env.loadPage("pages/login/login.js").onWechatLogin();
  assert.equal(env.app.globalData.kitchenDataReady, true);
  assert.equal(env.app.globalData.dishes[0].dishId, "d1");
  assert.equal(env.app.globalData.ingredients[0].ingredientCount, 10);
  assert.equal(JSON.stringify(env.loadUtility("utils/category.js").dishCategories), '["热菜"]');
  assert.deepEqual(env.storage.get("miniprogram_dish_categories"), ["旧厨房分类"]);
});

test("不完整、损坏或其他厨房的列表不能被当作成功加载", async () => {
  for (const change of [{ kitchenId: "other" }, { dishes: null }, { dishes: [null] }, { ingredients: undefined }]) {
    const env = setup();
    const dataUtil = env.loadUtility("utils/kitchenData.js");
    const kitchenData = { ...dataUtil.emptyKitchenData("kitchen-a"), ...change };
    env.wx.cloud.callFunction = async () => ({ result: { ...boundResult(), kitchenData } });
    await env.loadPage("pages/login/login.js").onWechatLogin();
    assert.equal(env.app.globalData.loginStatus, "loggedOut");
    assert.equal(env.app.globalData.kitchenDataReady, false);
    assert.equal(env.app.globalData.dishes.length, 0);
  }
});

test("新厨房分类为空且按厨房保存，不覆盖旧缓存或丢失本次新增分类", async () => {
  const env = setup();
  env.storage.set("miniprogram_dish_categories", ["旧热菜"]);
  env.storage.set("miniprogram_ingredient_categories", ["旧蔬菜"]);
  const entry = createEntry(env);
  env.wx.cloud.callFunction = async () => ({ result: { ...boundResult(), ok: true, created: true } });
  await entry.submitCreate();
  const category = env.loadUtility("utils/category.js");
  assert.equal(category.dishCategories.length, 0);
  category.saveCategories("dish", ["新分类"]);
  assert.deepEqual(env.storage.get("miniprogram_dish_categories"), ["旧热菜"]);
  assert.deepEqual(env.storage.get("miniprogram_dish_categories:kitchen:kitchen-a"), ["新分类"]);
  category.useKitchen("kitchen-b", { empty: true });
  assert.equal(category.dishCategories.length, 0);
  category.useKitchen("kitchen-a");
  assert.equal(JSON.stringify(category.dishCategories), '["新分类"]');
});

test("恢复已有厨房或缺少 created 标记时，不影响功能且不清空本地列表", async () => {
  for (const created of [false, undefined]) {
    const env = setup();
    const entry = createEntry(env);
    env.app.globalData.dishes = [{ dishId: "preserve" }];
    env.wx.cloud.callFunction = async () => ({ result: { ...boundResult(), ok: true, created } });
    await entry.submitCreate();
    assert.equal(env.app.globalData.kitchenDataReady, false);
    assert.equal(env.app.requireLogin(), true);
    assert.equal(env.app.globalData.dishes[0].dishId, "preserve");
    const mine = env.loadPage("pages/mine/mine.js");
    mine.onShow();
    assert.equal(mine.data.kitchenDataReady, false);
  }
});

test("新厨房骰子设置不继承旧缓存，位置偏好保留，写入不跨厨房", () => {
  const env = setup();
  const key = "miniprogram_random_dish_settings_v1";
  const positionKey = "miniprogram_random_dish_position_v1";
  env.storage.set(key, { version: 1, configured: true, seasonalOnly: true, rules: [] });
  env.storage.set(positionKey, { version: 1, x: 0.25, y: 0.5 });
  env.app.globalData.kitchen = { id: "kitchen-a" };
  let definition;
  vm.runInNewContext(read("components/randomDishPicker/randomDishPicker.js"), {
    Component: value => { definition = value; },
    getApp: () => env.app,
    wx: env.wx,
    require: request => env.loadUtility(path.resolve(root, "components/randomDishPicker", request))
  });
  const picker = { ...definition.methods, updateBounds() {} };
  definition.lifetimes.attached.call(picker);
  assert.equal(picker._settings.configured, false);
  assert.equal(picker._settings.seasonalOnly, false);
  assert.equal(picker._position.x, 0.25);
  env.app.globalData.kitchen = { id: "kitchen-b" };
  picker.writeLocal(key, { version: 1, configured: false });
  assert.equal(env.storage.has(key + ":kitchen:kitchen-b"), false);
  assert.equal(env.storage.has(key + ":kitchen:kitchen-a"), true);
  assert.equal(env.storage.get(key).seasonalOnly, true);
});

test("非法名称不发请求，填写表单后取消也不发请求", async () => {
  const env = setup();
  const entry = createEntry(env);
  env.wx.cloud.callFunction = () => assert.fail("不应发送创建请求");
  for (const name of ["", "  ", "a".repeat(21), "厨房\n名称"]) {
    entry.onNameInput({ detail: { value: name } });
    await entry.submitCreate();
    assert.match(entry.data.createError, /名称/);
  }
  entry.onCancel();
  assert.equal(env.app.globalData.user, null);
  assert.equal(env.app.globalData.pendingKitchenChoice, null);
});

test("提交中阻止重复请求、修改名称、返回选择和取消", async () => {
  const env = setup();
  const entry = createEntry(env);
  let resolve;
  let calls = 0;
  env.wx.cloud.callFunction = () => {
    calls++;
    return new Promise(done => { resolve = done; });
  };
  const request = entry.submitCreate();
  await entry.submitCreate();
  entry.onNameInput({ detail: { value: "改名" } });
  entry.backToChoices();
  entry.onCancel();
  assert.equal(calls, 1);
  assert.equal(entry.data.kitchenName, "我们的厨房");
  assert.equal(entry.data.mode, "create");
  assert.ok(env.app.globalData.pendingKitchenChoice);
  resolve({ result: { ...boundResult(), ok: true } });
  await request;
});

test("超时后保留名称并锁定取消，重试恢复原厨房", async () => {
  const env = setup();
  const entry = createEntry(env);
  env.wx.cloud.callFunction = async () => { throw new Error("timeout"); };
  await entry.submitCreate();
  assert.equal(entry.data.resultUnknown, true);
  assert.equal(entry.data.creating, false);
  entry.onCancel();
  entry.backToChoices();
  entry.onNameInput({ detail: { value: "new-name" } });
  assert.equal(entry.data.kitchenName, "我们的厨房");
  assert.ok(env.app.globalData.pendingKitchenChoice);
  env.wx.cloud.callFunction = async () => ({ result: { ...boundResult(), ok: true, created: false } });
  await entry.submitCreate();
  assert.equal(entry.data.created, true);
  assert.equal(entry.data.resultUnknown, false);
  assert.equal(env.app.globalData.kitchen.id, "kitchen-a");
});

test("明确校验失败可修改输入，原有未确认请求的状态不能被新错误覆盖", async () => {
  const env = setup();
  const entry = createEntry(env);
  env.wx.cloud.callFunction = async () => ({ result: { ok: false, message: "名称不合法" } });
  await entry.submitCreate();
  assert.equal(entry.data.resultUnknown, false);
  assert.equal(env.app.globalData.user, null);
  assert.equal(entry.data.createError, "名称不合法");
  entry.data.resultUnknown = true;
  await entry.submitCreate();
  assert.equal(entry.data.resultUnknown, true);
});

test("旧版或残缺创建响应不能被当作成功", async () => {
  for (const result of [{ openid: "test" }, { ok: true }, { ...boundResult(), ok: true, user: {} }]) {
    const env = setup();
    const entry = createEntry(env);
    env.wx.cloud.callFunction = async () => ({ result });
    await entry.submitCreate();
    assert.equal(entry.data.resultUnknown, true);
    assert.equal(env.app.globalData.user, null);
    assert.equal(env.routes.length, 0);
  }
});

test("成功后返回失败可以重试导航，不重新创建厨房", async () => {
  const env = setup();
  const entry = createEntry(env);
  let calls = 0;
  env.wx.cloud.callFunction = async () => {
    calls++;
    return { result: { ...boundResult(), ok: true } };
  };
  env.wx.reLaunch = args => args.fail(new Error("navigation failed"));
  await entry.submitCreate();
  assert.equal(entry.data.created, true);
  assert.equal(entry.data.returning, false);
  assert.match(entry.data.createError, /已保存/);
  await entry.submitCreate();
  entry.returnToMine();
  assert.equal(calls, 1);
  assert.equal(env.app.globalData.user.openid, "test-user");
});

test("创建请求期间离开页面，迟到的成功响应不恢复身份", async () => {
  const env = setup();
  const entry = createEntry(env);
  let resolve;
  env.wx.cloud.callFunction = () => new Promise(done => { resolve = done; });
  const request = entry.submitCreate();
  entry.onUnload();
  const newPending = { isNewUser: false };
  env.app.globalData.pendingKitchenChoice = newPending;
  resolve({ result: { ...boundResult(), ok: true } });
  await request;
  assert.equal(env.app.globalData.user, null);
  assert.equal(env.app.globalData.pendingKitchenChoice, newPending);
  assert.equal(env.routes.length, 0);
});

for (const name of ["menu", "fridge", "detailDish", "detailIngredient", "editDish", "editIngredient", "categoriesManagement"]) {
  test(`未登录直接进入 ${name} 时不加载业务数据`, () => {
    const { wx, routes, loadPage } = setup();
    // 模拟跳转仍在进行中，原页面的多个生命周期不应重复发起跳转。
    wx.reLaunch = options => routes.push(options);
    const page = loadPage(`pages/${name}/${name}.js`);
    page.onLoad({});
    page.onShow();
    if (page.onReady) page.onReady();
    assert.equal(page.updates, 0);
    assert.equal(routes.length, 1);
    assert.equal(routes[0].url, "/pages/login/login");
    routes[0].success();
  });
}
