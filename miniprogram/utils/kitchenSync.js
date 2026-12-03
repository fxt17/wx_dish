const model = require("./syncSnapshot.js");
const categories = require("./category.js");
const randomDish = require("./randomDish.js");
const SETTINGS_KEY = "miniprogram_random_dish_settings_v1:kitchen:";

function createKitchenSync({ app, wx, notify = () => {}, canSync = () => true, later = setTimeout, cancel = clearTimeout }) {
  let session = null;
  let foreground = true;
  function capture() {
    const state = app.globalData;
    return model.normalize({ ...state,
      dishCategories: categories.dishCategories,
      ingredientCategories: categories.ingredientCategories
    });
  }
  function current(s) {
    const state = app.globalData;
    return session === s && state.loginStatus === "loggedIn" && state.user && state.user.id === s.userId &&
      state.kitchen && state.kitchen.id === s.kitchenId && state.kitchenStatus === "BOUND";
  }
  function status(s, value, message = "") {
    if (!current(s)) return;
    app.globalData.syncStatus = value;
    app.globalData.syncMessage = message;
    notify();
  }
  function persist(s) {
    if (!current(s)) return false;
    try {
      wx.setStorageSync(s.key, { version: 1, base: s.base, revision: s.revision, local: capture() });
      return true;
    } catch (error) {
      status(s, "error", "本机保存失败，请检查存储空间并立即同步");
      return false;
    }
  }
  function apply(s, data, urls = s.urls) {
    if (!current(s)) return;
    const snapshot = model.clone(data);
    model.visitImages(snapshot, (row, key) => { if (urls[row[key]]) row[key + "Url"] = urls[row[key]]; });
    for (const key of model.LISTS.slice(0, 5)) app.globalData[key] = snapshot[key];
    app.globalData.randomDishSettings = randomDish.normalizeSettings(snapshot.randomDishSettings);
    categories.applySharedCategories(s.kitchenId, snapshot.dishCategories, snapshot.ingredientCategories);
    try { wx.setStorageSync(SETTINGS_KEY + s.kitchenId, app.globalData.randomDishSettings); }
    catch (error) { console.warn("保存骰子设置缓存失败", error); }
    app.globalData.kitchenDataReady = true;
    s.observed = capture();
    notify();
  }
  function schedule(s, delay = 700) {
    if (!current(s)) return;
    if (s.timer) cancel(s.timer);
    s.timer = later(() => { s.timer = null; run(); }, delay);
  }
  function mark() {
    const s = session;
    if (!s || !current(s) || model.equal(s.observed, capture())) return;
    s.observed = capture();
    const saved = persist(s);
    if (saved && app.globalData.syncStatus !== "conflict") status(s, "pending", "修改已保存在本机，等待同步");
    schedule(s);
  }
  function stop() {
    const s = session;
    if (s) { persist(s); if (s.timer) cancel(s.timer); }
    session = null;
  }
  function start(initial) {
    stop();
    const state = app.globalData;
    if (state.loginStatus !== "loggedIn" || !state.user || !state.kitchen || state.kitchenStatus !== "BOUND") return;
    const s = {
      userId: state.user.id, kitchenId: state.kitchen.id,
      key: `kitchen_sync_v1:${state.user.id}:${state.kitchen.id}`,
      base: initial ? model.normalize(initial) : model.normalize(), revision: null,
      urls: {}, uploads: new Map(), timer: null, running: null, conflict: null
    };
    session = s;
    // 旧版本的骰子设置只从当前厨房缓存迁移，不继承其他厨房或设备通用键。
    if (!state.randomDishSettings) {
      try { state.randomDishSettings = randomDish.normalizeSettings(wx.getStorageSync(SETTINGS_KEY + s.kitchenId)); }
      catch (_) { state.randomDishSettings = randomDish.normalizeSettings(null); }
    }
    let cached;
    try { cached = wx.getStorageSync(s.key); } catch (_) {}
    if (cached && cached.version === 1 && cached.base && cached.local) {
      // 即使上次退出前上传失败，也保留原基线与本机修改供三方合并。
      s.base = model.normalize(cached.base);
      s.revision = Number.isSafeInteger(cached.revision) ? cached.revision : null;
      apply(s, model.normalize(cached.local));
    }
    s.observed = capture();
    if (persist(s)) status(s, "pending", "正在连接厨房");
    schedule(s, 0);
  }
  async function request(s, action, extra = {}) {
    const res = await wx.cloud.callFunction({ name: "kitchens", data: { action, kitchenId: s.kitchenId, ...extra } });
    if (!current(s)) return null;
    const result = res && res.result;
    if (!result || (!result.ok && result.code !== "CONFLICT")) throw new Error(result && result.message || "云端同步接口尚未就绪，请检查部署");
    if (result.kitchenId !== s.kitchenId || !Number.isSafeInteger(result.revision) || result.revision < 0 ||
      !result.data || !model.LISTS.every(key => Array.isArray(result.data[key]))) throw new Error("同步响应不完整");
    s.urls = { ...s.urls, ...(result.fileURLs || {}) };
    return { ...result, data: model.normalize(result.data) };
  }
  function reconcile(s, remote) {
    const local = capture();
    const merged = model.merge(s.base, local, remote.data);
    if (merged.conflicts.length) {
      s.conflict = { remote, fields: merged.conflicts };
      persist(s);
      status(s, "conflict", "其他成员修改了相同内容，请在“我的 → 数据同步”选择保留版本");
      return false;
    }
    s.base = remote.data;
    s.revision = remote.revision;
    s.conflict = null;
    apply(s, merged.data);
    s.observed = capture();
    persist(s);
    return true;
  }
  async function uploadImages(s) {
    const original = capture();
    const paths = new Set();
    model.visitImages(original, (row, key) => {
      const value = row[key];
      if (!value.startsWith("cloud://") && !value.startsWith("/images/") &&
        (!/^https?:\/\//.test(value) || /^https?:\/\/(tmp|usr)\//.test(value))) paths.add(value);
    });
    for (const filePath of paths) {
      if (!current(s)) return;
      if (!s.uploads.has(filePath)) {
        const extension = /\.(png|jpe?g|webp|gif)$/i.exec(filePath);
        const name = `${Date.now()}-${Math.random().toString(36).slice(2)}.${extension ? extension[1] : "jpg"}`;
        const result = await wx.cloud.uploadFile({ cloudPath: `kitchens/${encodeURIComponent(s.kitchenId)}/${name}`, filePath });
        if (!current(s)) return;
        if (!result.fileID) throw new Error("图片上传未完成");
        s.uploads.set(filePath, result.fileID);
      }
      // 上传期间可能继续编辑：只替换仍引用同一路径的图片，不回写整份旧数据。
      const live = capture();
      model.visitImages(live, (row, key) => { if (row[key] === filePath) row[key] = s.uploads.get(filePath); });
      apply(s, live);
      s.observed = capture();
      persist(s);
    }
  }
  function run() {
    const s = session;
    if (!s || !current(s)) return Promise.resolve(false);
    if (s.running) return s.running;
    if (!canSync()) { if (foreground) schedule(s, 2000); return Promise.resolve(false); }
    if (s.timer) { cancel(s.timer); s.timer = null; }
    s.running = (async () => {
      status(s, "syncing", "正在同步");
      try {
        const remote = await request(s, "getData");
        if (!canSync()) return false;
        if (!remote || !reconcile(s, remote)) return false;
        // 一轮最多处理四次连续编辑/并发冲突，余下内容由下一轮继续，避免无限重试。
        for (let pass = 0; pass < 4 && current(s); pass++) {
          if (model.equal(capture(), s.base)) {
            status(s, "synced", "已同步");
            return true;
          }
          await uploadImages(s);
          if (!current(s)) return false;
          const sent = capture();
          const result = await request(s, "saveData", { revision: s.revision, data: sent });
          if (!result) return false;
          if (!result.ok) {
            if (!canSync()) return false;
            if (!reconcile(s, result)) return false;
            continue;
          }
          // 已提交的是 sent；请求期间产生的更新仍保留在当前内存中并继续上传。
          s.base = result.data;
          s.revision = result.revision;
          apply(s, capture());
          s.observed = capture();
          persist(s);
        }
        status(s, "pending", "修改已保存，等待继续同步");
        return false;
      } catch (error) {
        if (current(s)) {
          const saved = persist(s);
          status(s, "error", `${saved ? "本机数据已保留" : "本机缓存与云端同步均失败，请勿关闭程序"}：${error.message}`);
        }
        return false;
      } finally {
        s.running = null;
        if (current(s) && foreground) schedule(s, app.globalData.syncStatus === "pending" ? 1000 : 15000);
      }
    })();
    return s.running;
  }
  async function resolveConflict(choice) {
    const s = session;
    if (!s || !current(s) || !s.conflict) return false;
    if (!["local", "cloud"].includes(choice)) return false;
    const local = capture();
    // 用户明确选择后才替换；另存本机副本，避免选择云端后无法找回旧内容。
    try { wx.setStorageSync(s.key + ":conflict-backup", { local, base: s.base, savedAt: Date.now() }); }
    catch (_) { status(s, "error", "冲突副本保存失败，请检查本机存储"); return false; }
    const remote = s.conflict.remote;
    s.base = remote.data;
    s.revision = remote.revision;
    s.conflict = null;
    apply(s, choice === "cloud" ? remote.data : local);
    s.observed = capture();
    persist(s);
    return run(); // 再读最新版本，若期间再次变更仍执行冲突检查。
  }
  function hide() { foreground = false; mark(); run(); }
  function show() { foreground = true; if (session) run(); }
  return { start, stop, mark, run, resolveConflict, hide, show, capture };
}
module.exports = { createKitchenSync };
