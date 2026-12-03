const assert = require("node:assert/strict");
const { test } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const model = require("../miniprogram/utils/syncSnapshot.js");
const clone = model.clone;
const root = path.resolve("miniprogram/utils");
const dish = (id, name = "菜") => ({ dishId: id, dishName: name, dishCount: 0, dishImage: "/images/default.png" });

function server(initial = {}) {
  return { revision: 0, data: model.normalize(initial), writes: 0, fail: false,
    async call({ data: event }) {
      if (this.fail) throw new Error("network unavailable");
      if (event.action === "saveData") {
        if (event.revision !== this.revision) return { result: { ok: false, code: "CONFLICT", kitchenId: event.kitchenId, revision: this.revision, data: clone(this.data) } };
        this.data = clone(event.data); this.revision++; this.writes++;
      }
      return { result: { ok: true, kitchenId: event.kitchenId, revision: this.revision, data: clone(this.data), fileURLs: {} } };
    }
  };
}
function client(remote, { storage = new Map(), initial = remote.data } = {}) {
  const state = { ...clone(initial), loginStatus: "loggedIn", user: { id: "u1", kitchenId: "k1" }, kitchen: { id: "k1" }, kitchenStatus: "BOUND" };
  const app = { globalData: state, markKitchenDirty() { sync.mark(); } };
  const timers = new Map(); let id = 0;
  const wx = {
    getStorageSync: key => clone(storage.get(key)),
    setStorageSync: (key, value) => storage.set(key, clone(value)),
    cloud: { callFunction: args => remote.call(args), uploadFile: async options => ({ fileID: "cloud://env.bucket/" + options.cloudPath }) }
  };
  const modules = new Map();
  function load(file) {
    const filename = path.resolve(root, file);
    if (modules.has(filename)) return modules.get(filename).exports;
    const module = { exports: {} }; modules.set(filename, module);
    vm.runInNewContext(fs.readFileSync(filename, "utf8"), {
      module, wx, getApp: () => app, console,
      require: request => load(path.resolve(path.dirname(filename), request)),
      setTimeout, clearTimeout
    }, { filename });
    return module.exports;
  }
  const category = load("category.js");
  category.applySharedCategories("k1", initial.dishCategories, initial.ingredientCategories);
  let editing = false;
  const sync = load("kitchenSync.js").createKitchenSync({ app, wx,
    later: fn => { timers.set(++id, fn); return id; }, cancel: key => timers.delete(key),
    canSync: () => !editing
  });
  sync.start(initial);
  return { sync, state, wx, storage, category, timers, edit(value) { editing = value; } };
}

test("空厨房可同步；新增、购物车、分类、骰子设置以及删除至空均上传", async () => {
  const remote = server(); const c = client(remote);
  assert.equal(await c.sync.run(), true);
  assert.equal(remote.writes, 0);
  c.state.dishes.push({ ...dish(1), dishCount: 1 });
  c.state.ingredients.push({ ingredientId: 2, ingredientName: "木耳", ingredientCount: 10 });
  c.category.saveCategories("dish", ["热菜"]);
  c.state.randomDishSettings = { version: 1, configured: true, seasonalOnly: true, rules: [{ category: "热菜", enabled: true, count: 1 }] };
  c.sync.mark();
  assert.equal(await c.sync.run(), true);
  assert.equal(remote.data.dishes[0].dishCount, 1);
  assert.equal(remote.data.randomDishSettings.seasonalOnly, true);
  assert.equal(remote.data.dishCategories[0], "热菜");
  c.state.dishes = []; c.state.ingredients = [];
  c.category.saveCategories("dish", []);
  c.sync.mark(); await c.sync.run();
  assert.equal(remote.data.dishes.length, 0);
  assert.equal(remote.data.ingredients.length, 0);
  assert.equal(remote.data.dishCategories.length, 0);
});

test("同厨房另一设备能拉取菜品、购物车、食材及骰子设置", async () => {
  const remote = server(); const a = client(remote), b = client(remote);
  a.state.dishes = [{ ...dish(1), dishCount: 1 }];
  a.state.ingredients = [{ ingredientId: 2, ingredientCount: 10 }];
  a.state.randomDishSettings = { version: 1, configured: true, seasonalOnly: true, rules: [] };
  a.sync.mark(); await a.sync.run(); await b.sync.run();
  assert.equal(b.state.dishes[0].dishCount, 1);
  assert.equal(b.state.ingredients[0].ingredientCount, 10);
  assert.equal(b.state.randomDishSettings.seasonalOnly, true);
});

test("断网先本地保存，退出并重新登录后可继续上传", async () => {
  const remote = server(); const storage = new Map(); const a = client(remote, { storage });
  a.state.dishes.push(dish(1)); a.sync.mark(); remote.fail = true;
  assert.equal(await a.sync.run(), false);
  assert.equal(a.state.syncStatus, "error");
  a.sync.stop();
  remote.fail = false;
  const b = client(remote, { storage });
  assert.equal(b.state.dishes.length, 1);
  await b.sync.run();
  assert.equal(remote.data.dishes.length, 1);
  assert.equal(b.state.syncStatus, "synced");
});

test("两台设备修改不同菜品自动合并；同一字段冲突不静默覆盖", async () => {
  const remote = server({ dishes: [dish(1), dish(2)] });
  const a = client(remote), b = client(remote);
  a.state.dishes[0].dishName = "甲"; a.sync.mark(); await a.sync.run();
  b.state.dishes[1].dishName = "乙"; b.sync.mark(); await b.sync.run();
  assert.equal(remote.data.dishes[0].dishName, "甲");
  assert.equal(remote.data.dishes[1].dishName, "乙");
  await a.sync.run();
  a.state.dishes[0].dishName = "云端"; a.sync.mark(); await a.sync.run();
  b.state.dishes[0].dishName = "本机"; b.sync.mark();
  assert.equal(await b.sync.run(), false);
  assert.equal(b.state.syncStatus, "conflict");
  assert.equal(b.state.dishes[0].dishName, "本机");
  assert.equal(remote.data.dishes[0].dishName, "云端");
  assert.equal(await b.sync.resolveConflict("cloud"), true);
  assert.equal(b.state.dishes[0].dishName, "云端");
  assert.ok(b.storage.has("kitchen_sync_v1:u1:k1:conflict-backup"));
});

test("上传中继续修改不会被旧确认响应覆盖，下一次提交包含新修改", async () => {
  const remote = server(); const c = client(remote);
  c.state.dishes = [dish(1)]; c.sync.mark();
  const original = remote.call.bind(remote); let unblock, started;
  const pending = new Promise(resolve => { started = resolve; }); let held = false;
  remote.call = async request => {
    if (request.data.action === "saveData" && !held) {
      held = true; started(); await new Promise(resolve => { unblock = resolve; });
    }
    return original(request);
  };
  const run = c.sync.run(); await pending;
  c.state.dishes.push(dish(2)); c.sync.mark(); unblock();
  assert.equal(await run, true);
  assert.equal(remote.data.dishes.length, 2);
  assert.equal(c.state.dishes.length, 2);
});

test("云端已提交但响应丢失，重试不会重复增加数据", async () => {
  const remote = server(); const c = client(remote);
  c.state.dishes = [dish(1)]; c.sync.mark();
  const original = remote.call.bind(remote); let lost = false;
  remote.call = async request => {
    const result = await original(request);
    if (request.data.action === "saveData" && !lost) { lost = true; throw new Error("response lost"); }
    return result;
  };
  await c.sync.run(); await c.sync.run();
  assert.equal(remote.data.dishes.length, 1);
  assert.equal(remote.writes, 1);
  assert.equal(c.state.syncStatus, "synced");
});

test("会话结束后迟到响应不能覆盖新的会话", async () => {
  const remote = server({ dishes: [dish(1)] }); const c = client(remote);
  let unblock; remote.call = () => new Promise(resolve => { unblock = resolve; });
  const run = c.sync.run();
  c.sync.stop(); c.state.kitchen = { id: "k2" }; c.state.dishes = [dish(2)];
  unblock({ result: { ok: true, kitchenId: "k1", revision: 0, data: remote.data } });
  await run;
  assert.equal(c.state.dishes[0].dishId, 2);
});

test("编辑期间不拉取覆盖草稿；保存后合并其他成员的独立字段", async () => {
  const remote = server({ dishes: [dish(1)] }); const c = client(remote);
  c.edit(true); remote.data.dishes[0].dishCount = 1; remote.revision++;
  assert.equal(await c.sync.run(), false);
  assert.equal(c.state.dishes[0].dishCount, 0);
  c.state.dishes[0].dishName = "新名称"; c.sync.mark(); c.edit(false);
  await c.sync.run();
  assert.equal(remote.data.dishes[0].dishName, "新名称");
  assert.equal(remote.data.dishes[0].dishCount, 1);
});

test("图片上传后保存云文件编号，不把本机路径、临时链接或显示派生字段写入云端", async () => {
  const remote = server(); const c = client(remote);
  c.state.dishes = [{ ...dish(1), dishImage: "wxfile://usr/photo.jpg", dishImageUrl: "old-url", isInSeason: true }];
  c.sync.mark(); await c.sync.run();
  assert.match(remote.data.dishes[0].dishImage, /^cloud:\/\/env.bucket\/kitchens\/k1\//);
  assert.equal(remote.data.dishes[0].dishImageUrl, undefined);
  assert.equal(remote.data.dishes[0].isInSeason, undefined);
});

test("库存和订单作为整体处理冲突，不合成部分扣库存或部分订单", () => {
  const base = model.normalize({ ingredients: [{ ingredientId: 1, ingredientCount: 10 }] });
  const a = clone(base), b = clone(base);
  a.ingredients[0].ingredientCount = 5;
  b.orderList = [{ dish: dish(1) }];
  const merged = model.merge(base, a, b);
  assert.ok(merged.conflicts.includes("库存与订单"));
});

test("本机存储和网络同时失败时不误报本机已保存", async () => {
  const remote = server(); const c = client(remote);
  c.wx.setStorageSync = () => { throw new Error("storage full"); };
  remote.fail = true;
  c.state.dishes.push(dish(1));
  c.sync.mark();
  assert.equal(c.state.syncStatus, "error");
  await c.sync.run();
  assert.match(c.state.syncMessage, /本机缓存与云端同步均失败/);
  assert.equal(c.state.dishes.length, 1);
});

test("其他账号或其他厨房的待同步缓存不会迁移到当前厨房", async () => {
  const remote = server(); const storage = new Map();
  const pending = { version: 1, base: model.normalize(), local: model.normalize({ dishes: [dish(99)] }), revision: 0 };
  storage.set("kitchen_sync_v1:other-user:k1", pending);
  storage.set("kitchen_sync_v1:u1:other-kitchen", pending);
  const c = client(remote, { storage });
  await c.sync.run();
  assert.equal(c.state.dishes.length, 0);
  assert.equal(remote.writes, 0);
  assert.equal(storage.get("kitchen_sync_v1:other-user:k1").local.dishes.length, 1);
});
