// 独立登录页：loginStatus 是全局状态，页面中的同名字段仅用于显示。
const kitchenDataUtil = require("../../utils/kitchenData.js");
Page({
  data: {
    loginStatus: "loggedOut",
    loginMessage: ""
  },

  onLoad(options = {}) {
    this._disposed = false;
    const token = options.invite || options.scene;
    this._invite = /^[a-f0-9]{32}$/.test(token || "") ? token : "";
  },

  onShow() {
    const app = getApp();
    this.setData({
      loginStatus: app.globalData.loginStatus,
      loginMessage: ""
    });
    if (app.globalData.loginStatus === "loggedIn") this.continueToApp();
  },

  onUnload() {
    this._disposed = true;
    const app = getApp();
    // 只取消属于本页面的登录请求，不能清掉后来建立的新会话。
    if (this._loginAttempt && app._loginAttempt === this._loginAttempt) {
      app.clearSession();
    }
  },

  setLoginStatus(status) {
    getApp().globalData.loginStatus = status;
    if (!this._disposed) this.setData({ loginStatus: status });
  },

  async continueToApp() {
    const state = getApp().globalData;
    if (this._invite && state.pendingKitchenChoice) state.pendingKitchenChoice.invite = this._invite;
    if (this._invite && state.kitchenStatus === "BOUND") wx.showToast({ title: "你已加入厨房", icon: "none" });
    const navigated = await getApp().routeByLoginStatus();
    if (!this._disposed && getApp().globalData.loginStatus === "loggedIn") {
      this.setData({
        loginStatus: "loggedIn",
        loginMessage: navigated ? "" : "身份已确认，页面打开失败，请点击“继续进入”重试。"
      });
    }
  },

  async onWechatLogin() {
    if (this._disposed) return;
    const app = getApp();
    if (app.globalData.loginStatus === "checking") return;
    if (app.globalData.loginStatus === "loggedIn") {
      await this.continueToApp();
      return;
    }

    app.clearSession();
    const attempt = {};
    this._loginAttempt = attempt;
    app._loginAttempt = attempt;
    const isCurrent = () => !this._disposed && app._loginAttempt === attempt;

    this.setLoginStatus("checking");
    this.setData({ loginMessage: "" });

    try {
      const res = await wx.cloud.callFunction({ name: "login" });
      if (!isCurrent()) return;
      const result = res && res.result;
      if (!result || !["UNBOUND", "BOUND", "INVALID"].includes(result.kitchenStatus)) {
        throw new Error("云端返回的厨房状态无效");
      }

      const user = result.user;
      const isNewUser = result.isNewUser === true;
      if (isNewUser) {
        if (user !== null || result.kitchen !== null || result.kitchenStatus !== "UNBOUND") {
          throw new Error("云端返回的新用户状态异常");
        }
      } else if (!user || typeof user.id !== "string" || !user.id.trim() ||
        typeof user.openid !== "string" || !user.openid.trim()) {
        throw new Error("云端未返回有效用户信息");
      }

      if (result.kitchenStatus === "UNBOUND") {
        if (result.kitchen !== null || (!isNewUser && user.kitchenId !== null)) {
          throw new Error("云端返回的未绑定状态异常");
        }
        Object.assign(app.globalData, {
          user: null,
          kitchen: null,
          pendingKitchenChoice: { isNewUser },
          kitchenStatus: "UNBOUND",
          kitchenMessage: result.message || "",
          kitchenDataReady: false
        });
      } else {
        if (result.kitchenStatus === "BOUND" &&
          (!result.kitchen || typeof result.kitchen.id !== "string" ||
            !result.kitchen.id.trim() || result.kitchen.id !== user.kitchenId)) {
          throw new Error("云端返回的厨房信息不完整");
        }
        if (result.kitchenStatus === "INVALID" && result.kitchen !== null) {
          throw new Error("云端返回的异常绑定状态不一致");
        }
        Object.assign(app.globalData, {
          user,
          kitchen: result.kitchenStatus === "BOUND" ? result.kitchen : null,
          pendingKitchenChoice: null,
          kitchenStatus: result.kitchenStatus,
          kitchenMessage: result.message || "",
          kitchenDataReady: false
        });
      }
      if (result.kitchenStatus === "BOUND") {
        kitchenDataUtil.applyKitchenData(app.globalData, result.kitchen, result.kitchenData);
      }
      this.setLoginStatus("loggedIn");
      if (result.kitchenStatus === "BOUND") app.startKitchenSync(result.kitchenData);
      // 身份确认完成；后续跳转失败只重试导航，不重新登录。
      app._loginAttempt = null;
    } catch (error) {
      if (!isCurrent()) return;
      console.error("登录或查询厨房失败：", error);
      app.clearSession();
      this.setLoginStatus("loggedOut");
      this.setData({ loginMessage: "登录或查询厨房失败，请重试" });
      return;
    } finally {
      if (app._loginAttempt === attempt) app._loginAttempt = null;
      if (this._loginAttempt === attempt) this._loginAttempt = null;
    }

    if (!this._disposed) await this.continueToApp();
  }
});
