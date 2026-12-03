// pages/mine/mine.js
Page({

  /**
   * 页面的初始数据
   */
  data: {
    leavingKitchen: false,
    leaveError: "",
    leaveUnknown: false,
    routeMessage: "",
    user: null,// 云函数确认的用户身份，与全局登录状态保持一致
    kitchen: null,
    kitchenStatus: "UNKNOWN",
    kitchenMessage: "",
    kitchenDataReady: false,

    status: "尚未同步"
  },

  refreshSessionView() {
    const state = getApp().globalData;
    this.setData({
      user: state.user,
      kitchen: state.kitchen,
      kitchenStatus: state.kitchenStatus,
      kitchenMessage: state.kitchenMessage,
      kitchenDataReady: state.kitchenDataReady,
      status: ({ idle: "尚未同步", pending: "待同步", syncing: "正在同步", synced: "已同步", error: "同步失败，点击重试", conflict: "有冲突，点击处理" })[state.syncStatus] || "尚未同步",
      syncMessage: state.syncMessage || ""
    });
  },

  onKitchenSync() { if (!this._disposed) this.refreshSessionView(); },

  async openSync() {
    const app = getApp();
    if (!app.requireLogin()) return;
    if (app.globalData.syncStatus === "conflict") {
      wx.showActionSheet({
        itemList: ["保留云端版本", "保留本机版本"],
        success: result => {
          const choice = result.tapIndex === 0 ? "cloud" : "local";
          wx.showModal({
            title: "确认同步版本",
            content: choice === "cloud" ? "使用云端最新数据。本机原数据会保留为恢复副本。" : "以本机内容更新厨房，其他成员将看到此版本。",
            success: async answer => {
              if (answer.confirm) {
                await app.getKitchenSync().resolveConflict(choice);
                this.refreshSessionView();
              }
            }
          });
        }
      });
      return;
    }
    const success = await app.syncKitchenData();
    if (!this._disposed) this.refreshSessionView();
    wx.showToast({ title: success ? "同步完成" : "尚未同步完成，请查看提示", icon: "none" });
  },

  openKitchen() {
    if (this.data.kitchenStatus === "BOUND" && !this.data.leavingKitchen && getApp().requireLogin()) {
      wx.navigateTo({ url: "/pages/kitchenDetail/kitchenDetail" });
    }
  },

  async returnToEntry() {
    const navigated = await getApp().routeByLoginStatus();
    if (!this._disposed) {
      this.refreshSessionView();
      this.setData({ routeMessage: navigated ? "" : "页面打开失败，请点击继续重试。" });
    }
  },

  async onLeaveKitchen() {
    if (this.data.leavingKitchen || this.data.kitchenStatus !== "BOUND" ||
      getApp().globalData.loginStatus !== "loggedIn") return;
    const app = getApp();
    const sessionUser = app.globalData.user;
    const kitchen = app.globalData.kitchen;
    if (!sessionUser || !kitchen || sessionUser.kitchenId !== kitchen.id) return;
    const isCurrent = () => !this._disposed && app.globalData.user === sessionUser && app.globalData.kitchen === kitchen;
    const wasUnknown = this.data.leaveUnknown;
    const wasDataReady = app.globalData.kitchenDataReady;
    this.setData({ leavingKitchen: true, leaveError: "" });
    let submitted = false;
    try {
      if (!wasUnknown) {
        const choice = await new Promise((resolve, reject) => wx.showModal({
          title: "退出厨房？",
          content: "退出后将解除与厨房的绑定。若你是最后一名成员，厨房将被删除且无法在小程序内恢复；否则保留厨房数据，其他成员继续共享使用。",
          confirmText: "确认退出",
          confirmColor: "#d85c50",
          success: resolve,
          fail: reject
        }));
        if (!choice.confirm || !isCurrent()) return;
      }
      submitted = true;
      // 提交后重置同步状态；厨房绑定关系在云端确认退出后清理。
      app.globalData.kitchenDataReady = false;
      this.refreshSessionView();
      const res = await wx.cloud.callFunction({ name: "kitchens", data: { action: "leave", kitchenId: kitchen.id } });
      if (!isCurrent()) return;
      const result = res.result;
      if (result && result.ok === false && typeof result.message === "string") {
        if (!wasUnknown) app.globalData.kitchenDataReady = wasDataReady;
        this.refreshSessionView();
        this.setData({ leaveError: result.message });
        return;
      }
      if (!result || result.ok !== true || result.kitchenStatus !== "UNBOUND" || result.kitchen !== null ||
        !result.user || result.user.id !== sessionUser.id || result.user.openid !== sessionUser.openid || result.user.kitchenId !== null) {
        throw new Error("退出厨房接口返回结果不完整");
      }
      app.clearSession();
      const pending = { isNewUser: false };
      Object.assign(app.globalData, {
        loginStatus: "loggedIn",
        pendingKitchenChoice: pending,
        kitchenStatus: "UNBOUND",
        kitchenMessage: result.message || "已退出厨房"
      });
      this.refreshSessionView();
      this.setData({ leaveUnknown: false });
      // 跳转失败不撤销云端退出，也不重新提交退出请求。
      await this.returnToEntry();
    } catch (error) {
      if (!isCurrent()) return;
      console.error("退出厨房结果未确认：", error);
      if (submitted) {
        // 云端可能已提交，保留未确认状态供用户重试查询。
        app.globalData.kitchenDataReady = false;
        this.refreshSessionView();
      }
      this.setData({
        leaveUnknown: submitted || wasUnknown,
        leaveError: submitted ? "退出结果暂未确认，请重试确认，或退出登录后重新查询。" : "无法打开确认窗口，请重试。"
      });
    } finally {
      if (!this._disposed) this.setData({ leavingKitchen: false });
    }
  },

  logout() {
    if (this.data.leavingKitchen) return;
    getApp().clearSession();
    this.refreshSessionView();
    this.setData({routeMessage:"", leaveError: "", leaveUnknown: false});
    return this.returnToEntry();
  },

  /**
   * 生命周期函数--监听页面加载
   */
  onLoad(options) {
    this._disposed = false;
  },

  /**
   * 生命周期函数--监听页面初次渲染完成
   */
  onReady() {

  },

  /**
   * 生命周期函数--监听页面显示
   */
  onShow() {
    this.refreshSessionView();
    const state = getApp().globalData;
    if (state.loginStatus !== "loggedIn" || state.kitchenStatus === "UNBOUND") {
      this.returnToEntry();
    }
  },

  /**
   * 生命周期函数--监听页面隐藏
   */
  onHide() {

  },

  /**
   * 生命周期函数--监听页面卸载
   */
  onUnload() {
    // 页面离开后，忽略尚未返回的登录请求，避免恢复旧登录状态。
    this._disposed = true;
  },

  /**
   * 页面相关事件处理函数--监听用户下拉动作
   */
  onPullDownRefresh() {

  },

  /**
   * 页面上拉触底事件的处理函数
   */
  onReachBottom() {

  },

  /**
   * 用户点击右上角分享
   */
  onShareAppMessage() {

  }
})
