const kitchenDataUtil = require("../../utils/kitchenData.js");

Page({
  data: {
    ready: false,
    canceling: false,
    mode: "choose",
    token: "",
    kitchenName: "",
    creating: false,
    resultUnknown: false,
    createError: "",
    created: false,
    returning: false
  },

  onLoad() {
    this._disposed = false;
    const app = getApp();
    const pending = app.globalData.pendingKitchenChoice;
    if (!pending || app.globalData.loginStatus !== "loggedIn") {
      app.routeByLoginStatus();
      return;
    }
    this._pending = pending;
    this.setData({ ready: true, mode: pending.invite ? "join" : "choose", token: pending.invite || "" });
  },

  onCreateKitchen() {
    if (!this.canChoose()) return;
    this.setData({ mode: "create", createError: "" });
  },

  onNameInput(event) {
    if (this.data.creating || this.data.resultUnknown || this.data.created) return;
    this.setData({ kitchenName: event.detail.value, createError: "" });
  },

  backToChoices() {
    if (!this.canChoose()) return;
    this.setData({ mode: "choose", createError: "" });
  },

  async submitCreate() {
    return this.submitMembership("create");
  },

  async submitMembership(action) {
    const joining = action === "join";
    if (!this.data.ready || this.data.mode !== action || this.data.creating ||
      this.data.canceling || this.data.created ||
      getApp().globalData.pendingKitchenChoice !== this._pending) return;

    const name = this.data.kitchenName.trim();
    if (!joining && (!name || Array.from(name).length > 20 || /[\u0000-\u001f\u007f]/.test(name))) {
      this.setData({ createError: "请输入 1～20 个字符的厨房名称，不能包含换行或控制字符" });
      return;
    }

    const wasUnknown = this.data.resultUnknown;
    this.setData({ creating: true, createError: "", kitchenName: name });
    try {
      const res = await wx.cloud.callFunction({
        name: "kitchens",
        data: joining ? { action, token: this.data.token } : { action, name }
      });
      // 原生返回、关闭页面或另一会话开始后，旧响应不能恢复登录状态。
      if (this._disposed || getApp().globalData.pendingKitchenChoice !== this._pending) return;
      const result = res.result;
      if (result && result.ok === false && typeof result.message === "string") {
        this.setData({
          createError: result.message,
          resultUnknown: wasUnknown
        });
        return;
      }
      if (!result || result.ok !== true || result.kitchenStatus !== "BOUND" ||
        !result.user || typeof result.user.id !== "string" || !result.user.id ||
        typeof result.user.openid !== "string" || !result.user.openid ||
        !result.kitchen || typeof result.kitchen.id !== "string" || !result.kitchen.id ||
        result.user.kitchenId !== result.kitchen.id) {
        throw new Error("创建接口返回结果不完整");
      }

      // 创建成功、重试恢复和重新登录使用同一份厨房数据约定。
      const isNewKitchen = result.created === true;
      const state = getApp().globalData;
      const kitchenDataReady = kitchenDataUtil.applyKitchenData(state, result.kitchen,
        result.kitchenData === undefined && isNewKitchen
          ? kitchenDataUtil.emptyKitchenData(result.kitchen.id) : result.kitchenData,
        { newKitchen: isNewKitchen });
      Object.assign(state, {
        loginStatus: "loggedIn",
        user: result.user,
        kitchen: result.kitchen,
        pendingKitchenChoice: null,
        kitchenStatus: "BOUND",
        kitchenMessage: kitchenDataReady ? "厨房已就绪" : (result.message || "厨房关系已确认"),
        kitchenDataReady
      });
      getApp().startKitchenSync(result.kitchenData);
      this.setData({ created: true, creating: false, resultUnknown: false });
      this.returnToMine();
    } catch (error) {
      if (this._disposed || getApp().globalData.pendingKitchenChoice !== this._pending) return;
      console.error("创建厨房结果未确认：", error);
      this.setData({
        resultUnknown: true,
        createError: joining ? "暂未确认加入结果，请重试。" : "暂未确认创建结果，请点击重试。重试会返回已创建的厨房，不会重复创建。"
      });
    } finally {
      if (!this._disposed) this.setData({ creating: false });
    }
  },

  returnToMine() {
    if (!this.data.created || this.data.returning) return;
    this.setData({ returning: true });
    wx.reLaunch({
      url: "/pages/mine/mine",
      fail: (error) => {
        if (this._disposed) return;
        console.error("返回我的页失败：", error);
        this.setData({ returning: false, createError: "厨房已保存，返回页面失败，请点击下方按钮重试。" });
      }
    });
  },

  onJoinKitchen() {
    if (!this.canChoose()) return;
    this.setData({ mode: "join", createError: "" });
  },

  onTokenInput(e) {
    if (!this.data.creating && !this._previewing && !this.data.resultUnknown) this.setData({ token: e.detail.value.trim() });
  },

  async confirmJoin() {
    if (this._previewing || this.data.creating || this.data.created) return;
    if (this.data.resultUnknown) return this.submitMembership("join");
    const token = this.data.token;
    if (!/^[a-f0-9]{32}$/.test(token)) return this.setData({ createError: "请输入成员分享的32位邀请码" });
    this._previewing = true;
    try {
      const { result } = await wx.cloud.callFunction({ name: "kitchens", data: { action: "previewInvite", token } });
      if (this._disposed || this.data.mode !== "join") return;
      if (!result || !result.ok) throw new Error(result && result.message || "无法读取邀请");
      const answer = await new Promise((resolve, reject) => wx.showModal({ title: "加入「" + result.name + "」？",
        content: "加入后即可与厨房成员共享菜谱、库存和订单。", confirmText: "加入厨房", success: resolve, fail: reject }));
      if (answer.confirm && !this._disposed && this.data.token === token) await this.submitMembership("join");
    } catch (error) {
      if (!this._disposed) this.setData({ createError: error.message || "邀请读取失败，请重试" });
    } finally { this._previewing = false; }
  },

  canChoose() {
    return this.data.ready && !this.data.canceling && !this.data.creating &&
      !this.data.resultUnknown && !this.data.created &&
      getApp().globalData.loginStatus === "loggedIn" &&
      Boolean(this._pending) && getApp().globalData.pendingKitchenChoice === this._pending;
  },

  onCancel() {
    if (this.data.canceling || this.data.creating || this.data.resultUnknown || this.data.created) return;
    this.setData({ canceling: true });
    // 只清理内存，不删除已有用户，也不创建新用户。
    getApp().clearSession();
    wx.reLaunch({
      url: "/pages/login/login",
      fail: (error) => {
        if (this._disposed) return;
        console.error("返回登录页失败：", error);
        this.setData({ canceling: false });
        wx.showToast({ title: "返回失败，请重试", icon: "none" });
      }
    });
  },

  onUnload() {
    this._disposed = true;
    const app = getApp();
    // 离开只清理本次客户端身份；已提交的云请求不能通过页面返回撤销。
    if (this._pending && app.globalData.pendingKitchenChoice === this._pending) app.clearSession();
  }
});
